/**
 * EPUB logic: unzip with JSZip, parse META-INF/container.xml -> content.opf,
 * read TOC (EPUB3 nav / EPUB2 NCX) + spine + manifest. Chapters come from the
 * TOC (100% accurate, no Groq). If no TOC, Groq is used on XHTML text.
 * Also rebuilds one EPUB per chapter (same CSS/images) and converts
 * XHTML -> PDF with pdfkit.
 */

import JSZip from "jszip";
import PDFDocument from "pdfkit";
import { groqChat, extractJson, hasGroqKey } from "@/lib/groq";
import { ChapterRange, SplitMode } from "@/lib/splitter";

export interface ManifestItem {
  id: string;
  href: string; // as written in the OPF (relative to OPF dir)
  zipPath: string; // absolute path inside the zip
  mediaType: string;
  properties: string;
  isNav: boolean;
}

export interface TocEntry {
  title: string;
  href: string; // relative href as in the TOC document
  zipPath: string; // resolved absolute zip path
  itemId?: string;
}

export interface ParsedEpub {
  zip: JSZip;
  opfPath: string;
  opfDir: string;
  opfXml: string;
  manifest: ManifestItem[];
  spine: string[]; // manifest ids in reading order
  toc: TocEntry[];
  navPath?: string;
  ncxPath?: string;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&mdash;": "—",
  "&ndash;": "–",
  "&hellip;": "…",
};

export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&[a-z]+;/gi, (m) => ENTITIES[m] ?? m);
}

function resolveZipPath(opfDir: string, href: string): string {
  const cleaned = href.split("#")[0].trim();
  if (cleaned.startsWith("/")) return cleaned.slice(1);
  const parts = (opfDir ? opfDir.split("/").filter(Boolean) : []) ;
  for (const p of cleaned.split("/").filter(Boolean)) {
    if (p === "..") parts.pop();
    else if (p !== ".") parts.push(p);
  }
  return parts.join("/");
}

function getAttr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i"));
  return m ? m[1] : undefined;
}

/** Parse an EPUB buffer into container/OPF/manifest/spine/TOC. */
export async function parseEpub(buffer: Buffer): Promise<ParsedEpub> {
  const zip = await JSZip.loadAsync(buffer);

  const containerFile = zip.file("META-INF/container.xml");
  if (!containerFile) throw new Error("Invalid EPUB: missing META-INF/container.xml");
  const containerXml = await containerFile.async("string");
  const rootfileMatch = containerXml.match(/<rootfile[^>]*full-path="([^"]+)"[^>]*\/?>/i);
  if (!rootfileMatch) throw new Error("Invalid EPUB: no rootfile in container.xml");
  const opfPath = rootfileMatch[1];
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error(`Invalid EPUB: OPF not found at ${opfPath}`);
  const opfXml = await opfFile.async("string");
  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";

  const manifest: ManifestItem[] = [];
  const itemTagRegex = /<item\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemTagRegex.exec(opfXml)) !== null) {
    const tag = m[0];
    const id = getAttr(tag, "id");
    const href = getAttr(tag, "href");
    const mediaType = getAttr(tag, "media-type") ?? "";
    const properties = getAttr(tag, "properties") ?? "";
    if (!id || !href) continue;
    manifest.push({
      id,
      href,
      zipPath: resolveZipPath(opfDir, href),
      mediaType,
      properties,
      isNav: properties.split(/\s+/).includes("nav") || /nav/i.test(properties),
    });
  }

  const spine: string[] = [];
  const itemrefRegex = /<itemref\b[^>]*\/?>/gi;
  while ((m = itemrefRegex.exec(opfXml)) !== null) {
    const idref = getAttr(m[0], "idref");
    if (idref) spine.push(idref);
  }

  const navItem = manifest.find((i) => i.isNav);
  const ncxItem = manifest.find((i) => i.mediaType === "application/x-dtbncx+xml");

  let toc: TocEntry[] = [];
  if (navItem) {
    toc = await parseNavToc(zip, navItem.zipPath, opfDir);
  }
  if (toc.length === 0 && ncxItem) {
    toc = await parseNcxToc(zip, ncxItem.zipPath, opfDir);
  }

  // Attach manifest item ids to TOC entries (match by resolved zip path).
  for (const entry of toc) {
    const item = manifest.find((i) => i.zipPath === entry.zipPath);
    entry.itemId = item?.id;
  }

  return { zip, opfPath, opfDir, opfXml, manifest, spine, toc, navPath: navItem?.zipPath, ncxPath: ncxItem?.zipPath };
}

async function parseNavToc(zip: JSZip, navPath: string, opfDir: string): Promise<TocEntry[]> {
  const file = zip.file(navPath);
  if (!file) return [];
  const html = await file.async("string");
  const entries: TocEntry[] = [];
  const liRegex = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRegex.exec(html)) !== null) {
    const block = m[1];
    const aMatch = block.match(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (aMatch) {
      const title = decodeEntities(aMatch[2].replace(/<[^>]+>/g, "").trim());
      const href = aMatch[1];
      if (title) entries.push({ title, href, zipPath: resolveZipPath(opfDir, href) });
    } else {
      // <li> without direct <a>: try nested structure, take first text
      const text = decodeEntities(block.replace(/<[^>]+>/g, "").trim());
      if (text) entries.push({ title: text, href: "", zipPath: "" });
    }
  }
  return entries;
}

async function parseNcxToc(zip: JSZip, ncxPath: string, opfDir: string): Promise<TocEntry[]> {
  const file = zip.file(ncxPath);
  if (!file) return [];
  const xml = await file.async("string");
  const entries: TocEntry[] = [];
  const navPointRegex = /<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi;
  let m: RegExpExecArray | null;
  while ((m = navPointRegex.exec(xml)) !== null) {
    const block = m[1];
    const textMatch = block.match(/<text[^>]*>([\s\S]*?)<\/text>/i);
    const srcMatch = block.match(/<content\b[^>]*src="([^"]+)"/i);
    if (textMatch && srcMatch) {
      entries.push({
        title: decodeEntities(textMatch[1].trim()),
        href: srcMatch[1],
        zipPath: resolveZipPath(opfDir, srcMatch[1]),
      });
    }
  }
  return entries;
}

/** Strip XHTML to plain text, keeping first `max` chars. */
export function xhtmlToText(xhtml: string, max = 400): string {
  let text = xhtml
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, " ");
  text = decodeEntities(text).replace(/\s+/g, " ").trim();
  return text.slice(0, max);
}

/**
 * Detect chapters. TOC is authoritative (no Groq). Falls back to Groq on the
 * XHTML text when there is no TOC, then to a single whole-book chapter.
 */
export async function detectEpubChapters(
  epub: ParsedEpub,
  mode: SplitMode
): Promise<{ chapters: ChapterRange[]; strategy: string }> {
  if (epub.toc.length > 0 && epub.spine.length > 0) {
    // Map TOC entries to spine positions and group consecutive spine items.
    const tocWithPos: { entry: TocEntry; pos: number }[] = [];
    for (const entry of epub.toc) {
      if (!entry.itemId) continue;
      const pos = epub.spine.indexOf(entry.itemId);
      if (pos !== -1) tocWithPos.push({ entry, pos });
    }
    tocWithPos.sort((a, b) => a.pos - b.pos);

    const chapters: ChapterRange[] = [];
    let current: { title: string; start: number; end: number } | null = null;
    let currentEntry: TocEntry | null = null;
    for (let i = 0; i < epub.spine.length; i++) {
      // The TOC entry that owns this spine position = the latest entry at or before i.
      const entry = tocWithPos
        .filter((t) => t.pos <= i)
        .sort((a, b) => b.pos - a.pos)[0]?.entry ?? null;
      if (entry !== currentEntry) {
        if (current) chapters.push({ title: current.title, start_page: current.start, end_page: current.end });
        currentEntry = entry;
        current = { title: entry?.title ?? `Chapter ${chapters.length + 1}`, start: i + 1, end: i + 1 };
      } else if (current) {
        current.end = i + 1;
      }
    }
    if (current) chapters.push({ title: current.title, start_page: current.start, end_page: current.end });

    if (chapters.length > 0) {
      // page_count = number of spine items in the chapter.
      return { chapters, strategy: "toc" };
    }
  }

  // Fallback: Groq over XHTML text of spine items.
  const texts: string[] = [];
  for (const id of epub.spine) {
    const item = epub.manifest.find((i) => i.id === id);
    if (!item) {
      texts.push("");
      continue;
    }
    const f = epub.zip.file(item.zipPath);
    const html = f ? await f.async("string") : "";
    texts.push(xhtmlToText(html, 180));
  }
  const unitWord = mode === "lesson" ? "lesson" : mode === "auto" ? "chapter/lesson" : "chapter";
  if (hasGroqKey()) {
    try {
      const content = texts
        .map((t, i) => `Item ${i + 1}: ${t}`)
        .join("\n");
      const reply = await groqChat(
        [
          {
            role: "system",
            content: `You are a book-splitting engine. The input lists XHTML items of an EPUB in reading order. Identify natural ${unitWord} boundaries. NEVER cut a ${unitWord} in the middle. Cover every item. Respond with JSON ONLY: [{"title":"...","start_item":1,"end_item":10}]`,
          },
          { role: "user", content },
        ],
        { temperature: 0, maxTokens: 4096, json: true }
      );
      const parsed = extractJson(reply);
      const raw = Array.isArray(parsed) ? parsed : [];
      const chapters: ChapterRange[] = [];
      for (const r of raw) {
        const o = r as Record<string, unknown>;
        const start = Number(o.start_item);
        const end = Number(o.end_item);
        const title = String(o.title ?? "").trim();
        if (Number.isFinite(start) && Number.isFinite(end) && start >= 1 && end <= texts.length && start <= end) {
          chapters.push({ title: title || `Chapter ${chapters.length + 1}`, start_page: start, end_page: end });
        }
      }
      chapters.sort((a, b) => a.start_page - b.start_page);
      if (chapters.length > 0) {
        chapters[0].start_page = 1;
        chapters[chapters.length - 1].end_page = texts.length;
        return { chapters, strategy: "groq" };
      }
    } catch {
      // fall through to single-chapter fallback
    }
  }
  return {
    chapters: [{ title: "Full Book", start_page: 1, end_page: epub.spine.length || 1 }],
    strategy: "fallback",
  };
}

/** Get the XHTML content of a chapter's spine items. */
export async function getChapterXhtml(epub: ParsedEpub, start: number, end: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = start; i <= end; i++) {
    const id = epub.spine[i - 1];
    const item = epub.manifest.find((m) => m.id === id);
    if (!item) continue;
    const f = epub.zip.file(item.zipPath);
    if (!f) continue;
    out.push(await f.async("string"));
  }
  return out;
}

/** Get the XHTML text of a chapter (for summaries / Groq fallback). */
export async function getChapterText(epub: ParsedEpub, start: number, end: number, max = 8000): Promise<string> {
  const parts: string[] = [];
  for (let i = start; i <= end && parts.join("").length < max; i++) {
    const id = epub.spine[i - 1];
    const item = epub.manifest.find((m) => m.id === id);
    if (!item) continue;
    const f = epub.zip.file(item.zipPath);
    if (!f) continue;
    const html = await f.async("string");
    parts.push(xhtmlToText(html, max));
  }
  return parts.join("\n").slice(0, max);
}

/** Rebuild a single-chapter EPUB from the original, keeping CSS/images. */
export async function buildChapterEpub(
  epub: ParsedEpub,
  chapter: ChapterRange,
  title: string
): Promise<Buffer> {
  const out = new JSZip();

  // mimetype must be the first entry and stored uncompressed (EPUB spec).
  out.file("mimetype", "application/epub+zip", { compression: "STORE" });

  // container.xml pointing to the same OPF path.
  out.file(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n  <rootfiles>\n    <rootfile full-path="${epub.opfPath}" media-type="application/oebps-package+xml"/>\n  </rootfiles>\n</container>`
  );

  const spineIds = epub.spine.slice(chapter.start_page - 1, chapter.end_page);

  // Rebuild OPF: keep the full manifest (CSS/images intact), replace the spine.
  let opf = epub.opfXml;
  const spineBlock = opf.match(/<spine\b[^>]*>[\s\S]*?<\/spine>/i);
  const itemrefs = spineIds.map((id) => `    <itemref idref="${id}"/>`).join("\n");
  const newSpine = spineBlock
    ? spineBlock[0].replace(/<itemref\b[^>]*\/?>/gi, "").replace(/(<spine\b[^>]*>)([\s\S]*?)(<\/spine>)/i, `$1\n${itemrefs}\n$3`)
    : `<spine>\n${itemrefs}\n</spine>`;
  opf = spineBlock ? opf.replace(spineBlock[0], newSpine) : opf.replace(/<\/package>/i, `  ${newSpine}\n</package>`);
  // Update the book title to the chapter title.
  opf = opf.replace(/(<dc:title\b[^>]*>)[\s\S]*?(<\/dc:title>)/i, `$1${escapeXml(title)}$2`);
  out.file(epub.opfPath, opf);

  // Copy every original entry except the ones we regenerated.
  const skip = new Set(["mimetype", "META-INF/container.xml", epub.opfPath]);
  const files = Object.keys(epub.zip.files).filter((p) => !epub.zip.files[p].dir && !skip.has(p));
  for (const p of files) {
    const f = epub.zip.file(p);
    if (!f) continue;
    out.file(p, await f.async("uint8array"));
  }

  // Trim the EPUB3 nav to the chapter's own entries (best effort).
  if (epub.navPath) {
    const navFile = epub.zip.file(epub.navPath);
    if (navFile) {
      await navFile.async("string");
      const tocEntries = epub.toc.filter((t) => spineIds.includes(t.itemId ?? ""));
      if (tocEntries.length > 0) {
        const items = tocEntries
          .map((t) => {
            const rel = t.href || t.zipPath;
            return `      <li><a href="${escapeXml(rel)}">${escapeXml(t.title)}</a></li>`;
          })
          .join("\n");
        const newNav = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">\n<head><title>${escapeXml(title)}</title></head>\n<body>\n<nav epub:type="toc"><h1>Table of Contents</h1>\n<ol>\n${items}\n</ol>\n</nav>\n</body>\n</html>`;
        out.file(epub.navPath, newNav);
      }
    }
  }

  return out.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
    mimeType: "application/epub+zip",
  });
}

/** Render chapter XHTML to a simple PDF using pdfkit. */
export async function chapterXhtmlToPdf(title: string, xhtmlContents: string[]): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margins: { top: 56, bottom: 56, left: 64, right: 64 },
        autoFirstPage: true,
      });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      doc.font("Helvetica-Bold").fontSize(20).text(title, { align: "center" });
      doc.moveDown(0.8);
      doc.font("Helvetica").fontSize(11);

      for (const html of xhtmlContents) {
        const blocks = xhtmlToBlocks(html);
        for (const block of blocks) {
          if (doc.y > doc.page.height - doc.page.margins.bottom - 60) doc.addPage();
          if (block.type === "heading") {
            doc.font("Helvetica-Bold").fontSize(14).text(block.text);
            doc.moveDown(0.3);
            doc.font("Helvetica").fontSize(11);
          } else if (block.type === "bullet") {
            doc.text(`• ${block.text}`, { indent: 14 });
          } else {
            doc.text(block.text, { lineGap: 2 });
          }
          doc.moveDown(0.35);
        }
      }
      doc.end();
    } catch (err) {
      reject(err as Error);
    }
  });
}

function xhtmlToBlocks(html: string): { type: "heading" | "para" | "bullet"; text: string }[] {
  const blocks: { type: "heading" | "para" | "bullet"; text: string }[] = [];
  const blockRegex = /<(h[1-6]|p|div|li|blockquote|section|article|tr)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRegex.exec(html)) !== null) {
    const tag = m[1].toLowerCase();
    let text = m[2]
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ");
    text = decodeEntities(text).replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (tag.startsWith("h")) blocks.push({ type: "heading", text });
    else if (tag === "li") blocks.push({ type: "bullet", text });
    else blocks.push({ type: "para", text });
  }
  return blocks;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
