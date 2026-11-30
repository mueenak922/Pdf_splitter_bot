/**
 * On-demand chapter summaries via Groq.
 * Never auto-generated: only via the [Get Summary] button or
 * /summary <chapter_number>, /summary all.
 */

import PDFDocument from "pdfkit";
import { groqChat, extractJson, hasGroqKey } from "@/lib/groq";
import { extractPdfText } from "@/lib/splitter";
import {
  supabaseAdmin,
  SummaryRow,
  uploadToStorage,
  jobStoragePrefix,
} from "@/lib/supabase";
import { getChapterText, ParsedEpub } from "@/lib/epub";

export interface ChapterSummaryData {
  summary_text: string;
  keywords: string[];
}

/** Fetch a saved summary from Supabase, or generate + persist a new one. */
export async function getOrCreateSummary(
  jobId: string,
  chapterId: string,
  chapterText: string
): Promise<SummaryRow> {
  const { data: existing } = await supabaseAdmin
    .from("summaries")
    .select("*")
    .eq("chapter_id", chapterId)
    .limit(1);
  if (existing && existing.length > 0) {
    return existing[0] as SummaryRow;
  }

  if (!hasGroqKey()) {
    throw new Error("GROQ_API_KEY is not configured — cannot generate summaries.");
  }

  const prompt = `You are a helpful reading assistant. Here is the text of one chapter (up to 8000 characters):

---
${chapterText}
---

Make a summary: exactly 5 bullet points, in SIMPLE language, in the SAME language as the text. Then extract 10 important keywords.

Respond with JSON ONLY, no prose:
{"summary": "- bullet one\\n- bullet two\\n- bullet three\\n- bullet four\\n- bullet five", "keywords": ["kw1", "kw2", ...]}`;

  const reply = await groqChat(
    [
      { role: "system", content: "You produce concise chapter summaries in JSON only." },
      { role: "user", content: prompt },
    ],
    { temperature: 0.3, maxTokens: 2048, json: true }
  );
  const parsed = extractJson(reply) as { summary?: string; keywords?: unknown[] };
  const summaryText = String(parsed.summary ?? "No summary available.").trim();
  const keywords = Array.isArray(parsed.keywords)
    ? parsed.keywords.map((k) => String(k)).filter(Boolean)
    : [];

  const { data, error } = await supabaseAdmin
    .from("summaries")
    .insert({
      chapter_id: chapterId,
      job_id: jobId,
      summary_text: summaryText,
      keywords,
    })
    .select("*")
    .single();
  if (error) throw new Error(`Failed to save summary: ${error.message}`);
  return data as SummaryRow;
}

/** Get chapter text for summary purposes (PDF via pdfjs, EPUB via XHTML). */
export async function getChapterTextForSummary(
  job: { file_type: string },
  buffer: Buffer | null,
  epub: ParsedEpub | null,
  start: number,
  end: number
): Promise<string> {
  if (job.file_type === "epub" && epub) {
    return getChapterText(epub, start, end, 8000);
  }
  if (buffer) {
    return extractPdfText(buffer, start, end, 8000);
  }
  return "";
}

/** Combine all chapter summaries of a job into summaries.md + summaries.pdf. */
export async function buildAllSummaries(
  job: { id: string; original_filename: string | null },
  chapters: { id: string; chapter_number: number; chapter_title: string }[],
  summaries: SummaryRow[]
): Promise<{ markdown: string; pdf: Buffer; mdUrl: string; pdfUrl: string }> {
  const bookTitle = job.original_filename ?? "Book";
  let markdown = `# Summary — ${bookTitle}\n\n`;
  for (const c of chapters) {
    const summary = summaries.find((x) => x.chapter_id === c.id);
    markdown += `## Chapter ${c.chapter_number}: ${c.chapter_title}\n\n`;
    if (summary) {
      markdown += `${summary.summary_text}\n\n`;
      if (summary.keywords?.length) markdown += `**Keywords:** ${summary.keywords.join(", ")}\n\n`;
    } else {
      markdown += `*(summary not generated)*\n\n`;
    }
  }

  const pdf = await renderSummariesPdf(bookTitle, chapters, summaries);
  const prefix = jobStoragePrefix(job.id);
  const mdUrl = await uploadToStorage(
    `${prefix}/summaries.md`,
    Buffer.from(markdown, "utf8"),
    "text/markdown"
  );
  const pdfUrl = await uploadToStorage(
    `${prefix}/summaries.pdf`,
    pdf,
    "application/pdf"
  );
  return { markdown, pdf, mdUrl, pdfUrl };
}

function renderSummariesPdf(
  bookTitle: string,
  chapters: { chapter_number: number; chapter_title: string }[],
  summaries: SummaryRow[]
): Promise<Buffer> {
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

      doc.font("Helvetica-Bold").fontSize(22).text("Chapter Summaries", { align: "center" });
      doc.font("Helvetica").fontSize(12).text(bookTitle, { align: "center" });
      doc.moveDown(1.2);

      chapters.forEach((c, i) => {
        if (doc.y > doc.page.height - doc.page.margins.bottom - 120) doc.addPage();
        doc.font("Helvetica-Bold").fontSize(15).text(`Chapter ${c.chapter_number}: ${c.chapter_title}`);
        doc.moveDown(0.3);
        doc.font("Helvetica").fontSize(11);
        const s = summaries[i];
        if (s) {
          doc.text(s.summary_text, { lineGap: 2 });
          if (s.keywords?.length) {
            doc.moveDown(0.2);
            doc.font("Helvetica-Oblique").fontSize(10).text(`Keywords: ${s.keywords.join(", ")}`);
          }
        } else {
          doc.text("(summary not generated)", { oblique: true });
        }
        doc.moveDown(0.8);
      });
      doc.end();
    } catch (err) {
      reject(err as Error);
    }
  });
}
