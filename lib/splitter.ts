/**
 * PDF splitting logic.
 * - pdf-lib: page count + physical splitting (keeps original quality, no compression).
 * - pdfjs-dist: text extraction (first 400 chars per page) for AI detection.
 * - Groq llama-3.3-70b-versatile for chapter detection, with regex and
 *   50-page fallbacks.
 */

import { PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { groqChat, extractJson, hasGroqKey } from "@/lib/groq";

export interface ChapterRange {
  title: string;
  start_page: number;
  end_page: number;
}

export type SplitMode = "chapter" | "lesson" | "pages_50" | "auto";

export const SNIPPET_LENGTH = 400;

// pdfjs runs without a Web Worker in Node (fake worker on the main thread).
pdfjsLib.GlobalWorkerOptions.workerSrc = "pdfjs-dist/legacy/build/pdf.worker.min.mjs";

/** Get total page count via pdf-lib. */
export async function getPdfPageCount(buffer: Buffer): Promise<number> {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  return doc.getPageCount();
}

/**
 * Extract the first 400 characters of text from each page.
 * Calls onProgress every 200 pages (used for "Analyzing... 30% (300/1000 pages)").
 */
export async function extractPageSnippets(
  buffer: Buffer,
  totalPages: number,
  onProgress?: (processedPages: number) => void
): Promise<string[]> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const pdf = await loadingTask.promise;
  const snippets: string[] = [];
  const pageCount = Math.min(pdf.numPages, totalPages);
  for (let i = 1; i <= pageCount; i++) {
    try {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const text = (content.items ?? [])
        .map((item) => (item as { str?: string }).str ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      snippets.push(text.slice(0, SNIPPET_LENGTH));
    } catch {
      snippets.push("");
    }
    if (onProgress && i % 200 === 0) onProgress(i);
  }
  try {
    await pdf.destroy();
  } catch {
    // ignore
  }
  return snippets;
}

/** Fallback #1: regex-based chapter detection on page snippets. */
export function detectChaptersRegex(snippets: string[]): ChapterRange[] | null {
  const pattern = /(chapter|lesson|unit|module|part)\s+([0-9]+|[ivxlcdm]+|[a-z]|\w{1,3})/i;
  const starts: { page: number; title: string }[] = [];
  for (let i = 0; i < snippets.length; i++) {
    const head = snippets[i].slice(0, 100).toLowerCase();
    const m = head.match(pattern);
    if (m) {
      starts.push({ page: i + 1, title: m[0] });
    }
  }
  if (starts.length === 0) return null;

  const ranges: ChapterRange[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].page;
    const end = i + 1 < starts.length ? starts[i + 1].page - 1 : snippets.length;
    if (start <= end) {
      ranges.push({ title: starts[i].title, start_page: start, end_page: end });
    }
  }
  return ranges.length > 0 ? ranges : null;
}

/** Fallback #2: fixed 50-page split, no AI. */
export function pages50Chapters(totalPages: number): ChapterRange[] {
  const ranges: ChapterRange[] = [];
  let current = 1;
  while (current <= totalPages) {
    const end = Math.min(current + 49, totalPages);
    ranges.push({
      title: `Pages ${current}-${end}`,
      start_page: current,
      end_page: end,
    });
    current = end + 1;
  }
  return ranges;
}

/** Normalize / validate raw model chapters into a clean, gapless coverage. */
function normalizeChapters(raw: unknown, totalPages: number): ChapterRange[] | null {
  if (!Array.isArray(raw)) return null;
  const cleaned: ChapterRange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const start = Number(r.start_page);
    const end = Number(r.end_page);
    const title = String(r.title ?? "").trim();
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start < 1 || end > totalPages || start > end) continue;
    cleaned.push({ title: title || `Chapter ${cleaned.length + 1}`, start_page: start, end_page: end });
  }
  if (cleaned.length === 0) return null;

  cleaned.sort((a, b) => a.start_page - b.start_page);
  // Force full coverage: first starts at 1, last ends at totalPages, no overlap.
  cleaned[0].start_page = 1;
  cleaned[cleaned.length - 1].end_page = totalPages;
  const fixed: ChapterRange[] = [];
  for (const c of cleaned) {
    const prev = fixed[fixed.length - 1];
    const start = prev ? Math.max(c.start_page, prev.end_page + 1) : c.start_page;
    if (start > c.end_page) continue;
    fixed.push({ ...c, start_page: start, end_page: c.end_page });
  }
  return fixed;
}

const DETECTION_PROMPT = (unitWord: string, startPage: number, totalPages: number) => `You are a book-splitting engine. Below are page snippets (first characters) of a ${unitWord} document. The snippets start at page ${startPage} of a ${totalPages}-page document.

Identify the natural ${unitWord} boundaries. Rules:
- NEVER cut a ${unitWord} in the middle.
- Chapters/${unitWord} must cover the ENTIRE document from page ${startPage} to page ${totalPages} with NO gaps and NO overlaps.
- Use the document's own ${unitWord} titles when visible; otherwise invent a short descriptive title.

Respond with JSON ONLY, no prose, no markdown:
[{"title": "...", "start_page": 1, "end_page": 40}]`;

/** Detect chapters with Groq. Chunks very large books to stay within context limits. */
async function detectChaptersGroq(
  snippets: string[],
  unitWord: string,
  onProgress?: (stage: string) => void
): Promise<ChapterRange[] | null> {
  if (!hasGroqKey()) throw new Error("GROQ_API_KEY not configured");
  const MAX_PAGES_PER_CALL = 800;
  const CONTENT_CHARS_PER_PAGE = 180;
  const parts: ChapterRange[][] = [];

  for (let offset = 0; offset < snippets.length; offset += MAX_PAGES_PER_CALL) {
    const partSlice = snippets.slice(offset, offset + MAX_PAGES_PER_CALL);
    const partStartPage = offset + 1;
    const content = partSlice
      .map((s, i) => `Page ${partStartPage + i}: ${(s ?? "").slice(0, CONTENT_CHARS_PER_PAGE)}`)
      .join("\n");
    const systemPrompt = DETECTION_PROMPT(unitWord, partStartPage, snippets.length);
    const content2 = await groqChat(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content },
      ],
      { temperature: 0, maxTokens: 4096, json: true }
    );
    const parsed = extractJson(content2);
    const ranges = normalizeChapters(parsed, snippets.length);
    if (!ranges || ranges.length === 0) {
      throw new Error("Groq returned no valid chapters for part " + (parts.length + 1));
    }
    // For parts after the first, drop leading ranges that start before this part
    // (they are continuations of the previous part's last chapter).
    if (offset > 0) {
      const adjusted = ranges
        .filter((r) => r.start_page >= partStartPage)
        .map((r) => ({ ...r }));
      if (adjusted.length > 0 && parts.length > 0 && parts[parts.length - 1].length > 0) {
        const last = parts[parts.length - 1][parts[parts.length - 1].length - 1];
        last.end_page = adjusted[0].start_page - 1;
        parts[parts.length - 1].push(...adjusted);
        continue;
      }
      parts.push(adjusted);
    } else {
      parts.push(ranges);
    }
    if (onProgress) onProgress(`analyzed ${Math.min(offset + MAX_PAGES_PER_CALL, snippets.length)} pages`);
  }

  const merged = parts.flat();
  return normalizeChapters(merged, snippets.length);
}

/**
 * Chapter detection from already-extracted page snippets:
 * Groq -> regex -> 50-page fallback.
 */
export async function detectChaptersFromSnippets(
  snippets: string[],
  mode: SplitMode,
  totalPages: number,
  onProgress?: (msg: string) => void
): Promise<{ chapters: ChapterRange[]; strategy: string }> {
  if (mode === "pages_50") {
    return { chapters: pages50Chapters(totalPages), strategy: "pages_50" };
  }

  const unitWord = mode === "lesson" ? "lesson" : mode === "auto" ? "chapter/lesson" : "chapter";

  try {
    onProgress?.("Asking AI to detect boundaries...");
    const groqChapters = await detectChaptersGroq(snippets, unitWord, onProgress);
    if (groqChapters && groqChapters.length > 0) {
      return { chapters: groqChapters, strategy: "groq" };
    }
    throw new Error("empty");
  } catch {
    onProgress?.("AI detection unavailable, trying regex...");
    const regexChapters = detectChaptersRegex(snippets);
    if (regexChapters && regexChapters.length > 0) {
      return { chapters: regexChapters, strategy: "regex" };
    }
    onProgress?.("Falling back to every-50-pages split...");
    return { chapters: pages50Chapters(totalPages), strategy: "pages_50" };
  }
}

/** Extract snippets then detect. Returns null chapters if the PDF has no text. */
export async function detectPdfChapters(
  buffer: Buffer,
  mode: SplitMode,
  totalPages: number,
  onProgress?: (msg: string) => void
): Promise<{ chapters: ChapterRange[]; strategy: string; scanned: boolean }> {
  const snippets = await extractPageSnippets(buffer, totalPages, (processed) => {
    onProgress?.(`Analyzing... ${Math.round((processed / totalPages) * 100)}% (${processed}/${totalPages} pages)`);
  });
  const scanned = snippets.every((s) => !s || s.trim().length === 0);
  const result = await detectChaptersFromSnippets(snippets, mode, totalPages, onProgress);
  return { ...result, scanned };
}

/** Split a PDF into chapter buffers with pdf-lib (original quality, no compression). */
export async function splitPdf(
  buffer: Buffer,
  chapters: ChapterRange[]
): Promise<{ title: string; buffer: Buffer }[]> {
  const source = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const results: { title: string; buffer: Buffer }[] = [];
  for (let i = 0; i < chapters.length; i++) {
    const c = chapters[i];
    const out = await PDFDocument.create();
    const indices = Array.from({ length: c.end_page - c.start_page + 1 }, (_, k) => c.start_page - 1 + k);
    const chapterPages = await out.copyPages(source, indices);
    for (const p of chapterPages) out.addPage(p);
    const bytes = await out.save({ useObjectStreams: true });
    results.push({ title: c.title, buffer: Buffer.from(bytes) });
  }
  return results;
}

/** Merge a list of PDF buffers into one (pdf-lib). */
export async function mergePdfs(buffers: Buffer[]): Promise<Buffer> {
  const merged = await PDFDocument.create();
  for (const buf of buffers) {
    const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    for (const p of pages) merged.addPage(p);
  }
  const bytes = await merged.save({ useObjectStreams: true });
  return Buffer.from(bytes);
}

/** Extract up to `maxChars` of text from a range of PDF pages. */
export async function extractPdfText(buffer: Buffer, startPage: number, endPage: number, maxChars = 8000): Promise<string> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const pdf = await loadingTask.promise;
  const parts: string[] = [];
  for (let i = startPage; i <= endPage && parts.join("").length < maxChars; i++) {
    try {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      parts.push(
        (content.items ?? [])
          .map((item) => (item as { str?: string }).str ?? "")
          .join(" ")
          .replace(/\s+/g, " ")
      );
    } catch {
      // skip unreadable page
    }
  }
  try {
    await pdf.destroy();
  } catch {
    // ignore
  }
  return parts.join("\n").slice(0, maxChars);
}
