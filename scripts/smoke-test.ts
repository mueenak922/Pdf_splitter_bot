/**
 * Local smoke test for the core splitting logic (no Groq / Supabase needed).
 * Run: npx tsx scripts/smoke-test.ts
 */

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import JSZip from "jszip";
import fs from "fs";
import path from "path";
import {
  getPdfPageCount,
  extractPageSnippets,
  detectChaptersRegex,
  pages50Chapters,
  splitPdf,
  detectChaptersFromSnippets,
} from "../lib/splitter";
import {
  parseEpub,
  detectEpubChapters,
  buildChapterEpub,
  chapterXhtmlToPdf,
  getChapterXhtml,
} from "../lib/epub";
import { createZip } from "../lib/zip";

async function buildTestPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const chapterStarts: Record<number, number> = { 1: 1, 61: 2, 101: 3 };
  for (let i = 1; i <= 130; i++) {
    const page = doc.addPage([595, 842]);
    let text = `Page ${i} of the test book. `;
    if (chapterStarts[i]) {
      text = `Chapter ${chapterStarts[i]}. This chapter begins here. `;
    }
    page.drawText(text + "Some filler body text for extraction.", {
      x: 50,
      y: 750,
      size: 12,
      font,
      color: rgb(0, 0, 0),
    });
  }
  return Buffer.from(await doc.save());
}

async function buildTestEpub(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );
  const chapters = [
    { id: "ch1", href: "ch1.xhtml", title: "Chapter 1: Intro" },
    { id: "ch2", href: "ch2.xhtml", title: "Chapter 2: Middle" },
    { id: "ch3", href: "ch3.xhtml", title: "Chapter 3: End" },
  ];
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="bid">test</dc:identifier><dc:title>Test Book</dc:title><dc:language>en</dc:language></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>
    ${chapters.map((c) => `<item id="${c.id}" href="${c.href}" media-type="application/xhtml+xml"/>`).join("")}
  </manifest>
  <spine>
    <itemref idref="${chapters[0].id}"/>
    <itemref idref="${chapters[1].id}"/>
    <itemref idref="${chapters[2].id}"/>
  </spine>
</package>`
  );
  zip.file(
    "OEBPS/nav.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
      ${chapters.map((c) => `<li><a href="${c.href}">${c.title}</a></li>`).join("\n      ")}
    </ol></nav></body></html>`
  );
  zip.file("OEBPS/style.css", "body { font-family: serif; }");
  for (const c of chapters) {
    zip.file(
      `OEBPS/${c.href}`,
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="style.css"/></head><body><h1>${c.title}</h1><p>This is the body of ${c.title}. It has some text content for parsing and conversion.</p></body></html>`
    );
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("  ✓ " + msg);
}

async function main() {
  const outDir = path.join(process.cwd(), "scripts", "out");
  fs.mkdirSync(outDir, { recursive: true });

  console.log("== PDF tests ==");
  const pdf = await buildTestPdf();
  fs.writeFileSync(path.join(outDir, "test.pdf"), pdf);
  const count = await getPdfPageCount(pdf);
  assert(count === 130, `page count is 130 (got ${count})`);

  const snippets = await extractPageSnippets(pdf, 130, (p) => {
    if (p % 200 === 0) console.log(`    progress ${p}/130`);
  });
  assert(snippets.length === 130, "130 snippets extracted");
  assert(snippets[0].includes("Chapter 1"), "snippet page 1 contains 'Chapter 1'");

  const regex = detectChaptersRegex(snippets);
  assert(regex !== null && regex.length === 3, `regex detects 3 chapters (got ${regex?.length})`);
  if (regex) {
    console.log("    regex chapters:", JSON.stringify(regex));
    const split = await splitPdf(pdf, regex);
    assert(split.length === 3, "splitPdf produced 3 files");
    const p1 = await PDFDocument.load(split[0].buffer);
    assert(p1.getPageCount() === 60, `chapter 1 has 60 pages (got ${p1.getPageCount()})`);
    const p3 = await PDFDocument.load(split[2].buffer);
    assert(p3.getPageCount() === 30, `chapter 3 has 30 pages (got ${p3.getPageCount()})`);
  }

  const p50 = pages50Chapters(130);
  assert(p50.length === 3 && p50[0].title === "Pages 1-50", "pages50 split works");

  // detection fallback chain without Groq key
  const fallback = await detectChaptersFromSnippets(snippets, "chapter", 130, () => {});
  assert(fallback.strategy === "regex", `fallback strategy is regex (got ${fallback.strategy})`);

  console.log("== EPUB tests ==");
  const epubBuf = await buildTestEpub();
  fs.writeFileSync(path.join(outDir, "test.epub"), epubBuf);
  const epub = await parseEpub(epubBuf);
  assert(epub.spine.length === 3, "spine has 3 items");
  assert(epub.toc.length === 3, "TOC has 3 entries");
  assert(epub.toc[0].title === "Chapter 1: Intro", "first TOC title parsed");

  const epubChapters = await detectEpubChapters(epub, "chapter");
  assert(epubChapters.strategy === "toc", `EPUB strategy is toc (got ${epubChapters.strategy})`);
  assert(epubChapters.chapters.length === 3, "3 EPUB chapters detected from TOC");
  console.log("    epub chapters:", JSON.stringify(epubChapters.chapters));

  const ch1 = epubChapters.chapters[0];
  const built = await buildChapterEpub(epub, ch1, ch1.title);
  fs.writeFileSync(path.join(outDir, "chapter1.epub"), built);
  const re = await JSZip.loadAsync(built);
  assert(re.file("mimetype") !== null, "chapter EPUB has mimetype");
  const opf = await re.file("OEBPS/content.opf")!.async("string");
  assert(/<itemref idref="ch1"\/>/.test(opf) && !/<itemref idref="ch2"\/>/.test(opf), "chapter EPUB spine trimmed to ch1");
  assert(re.file("OEBPS/style.css") !== null, "chapter EPUB keeps CSS");

  const xhtml = await getChapterXhtml(epub, ch1.start_page, ch1.end_page);
  const pdfFromXhtml = await chapterXhtmlToPdf(ch1.title, xhtml);
  fs.writeFileSync(path.join(outDir, "chapter1.pdf"), pdfFromXhtml);
  const convCount = await getPdfPageCount(pdfFromXhtml);
  assert(convCount >= 1, `EPUB->PDF conversion produced ${convCount} page(s)`);

  console.log("== ZIP test ==");
  const zipBuf = await createZip([
    { name: "a.pdf", buffer: pdf },
    { name: "b.epub", buffer: epubBuf },
  ]);
  const zipCheck = await JSZip.loadAsync(zipBuf);
  assert(zipCheck.file("a.pdf") !== null && zipCheck.file("b.epub") !== null, "ZIP contains both files");

  console.log("\nALL SMOKE TESTS PASSED ✅");
}

main().catch((err) => {
  console.error("\n", err);
  process.exit(1);
});
