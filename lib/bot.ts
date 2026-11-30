/**
 * Telegram webhook — POST /api/telegram
 * Webhook ONLY (no polling). Returns 200 immediately and processes the update
 * in the background to avoid Vercel function timeouts.
 */

import {
  answerCallbackQuery,
  downloadFile,
  editMessageText,
  fileTypeFromTelegram,
  getFile,
  inlineKeyboard,
  isTelegramFileSupported,
  sendDocument,
  sendMessage,
  TelegramUpdate,
} from "@/lib/telegram";
import {
  ChapterRow,
  JobRow,
  SummaryRow,
  chapterFilename,
  deleteFromStorage,
  jobStoragePrefix,
  sanitizeFilename,
  supabaseAdmin,
  uploadToStorage,
  UserFileRow,
} from "@/lib/supabase";
import {
  ChapterRange,
  SplitMode,
  detectPdfChapters,
  getPdfPageCount,
  mergePdfs,
  splitPdf,
} from "@/lib/splitter";
import {
  ParsedEpub,
  buildChapterEpub,
  chapterXhtmlToPdf,
  detectEpubChapters,
  getChapterText,
  getChapterXhtml,
  parseEpub,
} from "@/lib/epub";
import { createZip, ZipEntry } from "@/lib/zip";
import { buildAllSummaries, getOrCreateSummary } from "@/lib/summary";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_TELEGRAM_FILE_MB = 20;
const MAX_ZIP_MB = 20;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function safeSend(chatId: number | string, text: string, replyMarkup?: unknown) {
  try {
    return await sendMessage(chatId, text, replyMarkup);
  } catch (err) {
    console.error("[telegram] sendMessage failed:", err);
    return null;
  }
}

async function safeEdit(chatId: number | string, messageId: number, text: string, replyMarkup?: unknown) {
  try {
    return await editMessageText(chatId, messageId, text, replyMarkup);
  } catch (err) {
    console.error("[telegram] editMessageText failed:", err);
    return null;
  }
}

async function fetchBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function getJob(jobId: string): Promise<JobRow | null> {
  const { data, error } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("id", jobId)
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return data[0] as JobRow;
}

async function latestJobForUser(telegramUserId: string): Promise<JobRow | null> {
  const { data, error } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("telegram_user_id", telegramUserId)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return data[0] as JobRow;
}

async function getChapters(jobId: string): Promise<ChapterRow[]> {
  const { data, error } = await supabaseAdmin
    .from("chapters")
    .select("*")
    .eq("job_id", jobId)
    .order("chapter_number", { ascending: true });
  if (error) return [];
  return (data ?? []) as ChapterRow[];
}

async function updateJob(jobId: string, patch: Partial<JobRow>) {
  const { error } = await supabaseAdmin.from("jobs").update(patch).eq("id", jobId);
  if (error) console.error("[telegram] updateJob failed:", error.message);
}

async function getOriginalBuffer(job: JobRow): Promise<Buffer> {
  const ext = job.file_type === "epub" ? "epub" : "pdf";
  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/pdf-chapters/${jobStoragePrefix(job.id)}/original.${ext}`;
  return fetchBuffer(url);
}

function modeKeyboard() {
  return inlineKeyboard([
    { text: "📚 By Chapter", callback_data: "mode:chapter" },
    { text: "📖 By Lesson", callback_data: "mode:lesson" },
    { text: "🔢 Every 50 Pages", callback_data: "mode:pages_50" },
    { text: "🤖 Auto", callback_data: "mode:auto" },
  ]);
}

const MODE_LABEL: Record<string, string> = {
  chapter: "By Chapter",
  lesson: "By Lesson",
  pages_50: "Every 50 Pages",
  auto: "Auto",
};

/* ------------------------------------------------------------------ */
/* Update dispatch                                                     */
/* ------------------------------------------------------------------ */

export async function handleUpdate(update: TelegramUpdate): Promise<void> {
  if (update.callback_query) {
    await handleCallback(update.callback_query.id, update.callback_query.data, update.callback_query.message?.chat.id);
    return;
  }
  const msg = update.message;
  if (!msg) return;
  const chatId = msg.chat.id;
  const userId = msg.from?.id ? String(msg.from.id) : "";

  if (msg.document) {
    await handleFileReceived(msg, chatId, userId);
    return;
  }
  if (!msg.text) return;
  await handleCommand(msg.text, chatId, userId, msg.reply_to_message?.message_id);
}

/* ------------------------------------------------------------------ */
/* File received                                                        */
/* ------------------------------------------------------------------ */

async function handleFileReceived(
  msg: NonNullable<TelegramUpdate["message"]>,
  chatId: number,
  userId: string
) {
  const doc = msg.document!;
  const fileName = doc.file_name ?? "document";
  if (!isTelegramFileSupported(doc.mime_type, fileName)) {
    await safeSend(
      chatId,
      "❌ Please send a <b>PDF</b> or <b>EPUB</b> file only."
    );
    return;
  }
  if (doc.file_size && doc.file_size > MAX_TELEGRAM_FILE_MB * 1024 * 1024) {
    await safeSend(chatId, `❌ Telegram limit is 20MB. This file is too large (${(doc.file_size / 1024 / 1024).toFixed(1)}MB).`);
    return;
  }

  const fileType = fileTypeFromTelegram(doc.mime_type, fileName);
  const ext = fileType;

  const { data: jobData } = await supabaseAdmin
    .from("jobs")
    .insert({
      telegram_user_id: userId,
      chat_id: String(chatId),
      original_filename: fileName,
      file_type: fileType,
      file_size_mb: Math.round((doc.file_size / 1024 / 1024) * 100) / 100,
      split_mode: null,
      status: "waiting_preview",
    })
    .select("*")
    .single();
  if (jobData.error) {
    await safeSend(chatId, "❌ Could not save this job. Please try again.");
    return;
  }
  const job = jobData.data as JobRow;

  // Persist the original file to Supabase Storage so any instance can process it.
  try {
    const fileInfo = await getFile(doc.file_id);
    const buffer = await downloadFile(fileInfo.file_path);
    const url = await uploadToStorage(
      `${jobStoragePrefix(job.id)}/original.${ext}`,
      buffer,
      fileType === "pdf" ? "application/pdf" : "application/epub+zip"
    );
    await updateJob(job.id, { original_filename: fileName });
    void url;
    await safeSend(
      chatId,
      `📄 Got your <b>${fileName}</b> (${fileType.toUpperCase()}). How should I split it?`,
      modeKeyboard()
    );
    // re-read job to capture the message id below via the latest update
  } catch (err) {
    console.error("[telegram] file handling failed:", err);
    await updateJob(job.id, { status: "failed" });
    await safeSend(chatId, "❌ Could not download or store the file. Please try again.");
  }
}

/* ------------------------------------------------------------------ */
/* Split-mode callback                                                  */
/* ------------------------------------------------------------------ */

async function handleModeChosen(chatId: number, mode: SplitMode) {
  // Find the most recent waiting_preview job for this chat.
  const { data } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("chat_id", String(chatId))
    .eq("status", "waiting_preview")
    .order("created_at", { ascending: false })
    .limit(1);
  if (!data || data.length === 0) {
    await safeSend(chatId, "❌ No pending job found. Send a PDF or EPUB first.");
    return;
  }
  const job = data[0] as JobRow;
  await updateJob(job.id, { split_mode: mode, status: "processing" });

  try {
    const buffer = await getOriginalBuffer(job);
    const progressMsg = await safeSend(
      chatId,
      `📄 Got file. Analyzing with <b>${MODE_LABEL[mode] ?? mode}</b>...`
    );
    const progressId = progressMsg?.message_id ?? null;

    if (job.file_type === "pdf") {
      let totalPages = job.total_pages ?? 0;
      if (!totalPages) {
        totalPages = await getPdfPageCount(buffer);
        await updateJob(job.id, { total_pages: totalPages });
      }
      const result = await detectPdfChapters(buffer, mode, totalPages, (p) => {
        if (progressId) void safeEdit(chatId, progressId, p);
      });
      if (result.scanned) {
        await updateJob(job.id, { status: "failed", progress_message_id: progressId });
        if (progressId) await safeEdit(chatId, progressId, "⚠️ Scanned images, send text PDF.");
        else await safeSend(chatId, "⚠️ Scanned images, send text PDF.");
        return;
      }
      await saveChapters(job.id, result.chapters, "pdf", result.strategy);
    } else {
      const epub = await parseEpub(buffer);
      const totalPages = epub.spine.length;
      await updateJob(job.id, { total_pages: totalPages });
      const result = await detectEpubChapters(epub, mode);
      await saveChapters(job.id, result.chapters, "epub", result.strategy);
    }

    await updateJob(job.id, { status: "waiting_preview", progress_message_id: progressId });
    await sendPreview(job.id, chatId);
  } catch (err) {
    console.error("[telegram] analysis failed:", err);
    await updateJob(job.id, { status: "failed" });
    await safeSend(chatId, "❌ Analysis failed. Please try again or send the file again.");
  }
}

async function saveChapters(
  jobId: string,
  chapters: ChapterRange[],
  fileType: "pdf" | "epub",
  strategy: string
) {
  const rows = chapters.map((c, i) => ({
    job_id: jobId,
    chapter_number: i + 1,
    chapter_title: c.title,
    start_page: c.start_page,
    end_page: c.end_page,
    page_count: c.end_page - c.start_page + 1,
    file_type: fileType,
    file_url: null,
  }));
  const { error } = await supabaseAdmin.from("chapters").insert(rows);
  if (error) throw new Error(`saveChapters failed: ${error.message}`);
  void strategy;
}

async function sendPreview(jobId: string, chatId: number) {
  const job = await getJob(jobId);
  if (!job) return;
  const chapters = await getChapters(jobId);
  if (chapters.length === 0) {
    await safeSend(chatId, "❌ No chapters detected. Try a different split mode.");
    return;
  }
  const list = chapters
    .map(
      (c) =>
        `${c.chapter_number}. ${esc(c.chapter_title)} - Pages ${c.start_page}-${c.end_page} (${c.page_count}p)`
    )
    .join("\n");
  const strategyNote =
    job.split_mode && job.split_mode !== "pages_50" && job.status === "waiting_preview"
      ? ""
      : "";
  const text = `✅ Found <b>${chapters.length} Chapters</b>:\n${list}\n\nReady to split?${strategyNote}`;
  const msg = await safeSend(
    chatId,
    text,
    inlineKeyboard([
      { text: "✅ Yes, Split", callback_data: `split:yes` },
      { text: "🔀 Merge", callback_data: "preview:merge" },
      { text: "✏️ Rename", callback_data: "preview:rename" },
      { text: "❌ Cancel", callback_data: "preview:cancel" },
      { text: "🔄 Re-detect with AI", callback_data: "preview:redetect" },
    ])
  );
  if (msg?.message_id) await updateJob(jobId, { preview_message_id: msg.message_id });
}

/* ------------------------------------------------------------------ */
/* Split flow                                                           */
/* ------------------------------------------------------------------ */

async function handleSplitYes(chatId: number) {
  const { data } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("chat_id", String(chatId))
    .eq("status", "waiting_preview")
    .order("created_at", { ascending: false })
    .limit(1);
  if (!data || data.length === 0) {
    await safeSend(chatId, "❌ No pending job found. Send a PDF or EPUB first.");
    return;
  }
  const job = data[0] as JobRow;
  await updateJob(job.id, { status: "processing" });

  try {
    const chapters = await getChapters(job.id);
    const progressMsg = await safeSend(chatId, `🔪 Splitting... 0/${chapters.length} done`);
    const progressId = progressMsg?.message_id ?? null;

    const original = await getOriginalBuffer(job);
    let epub: ParsedEpub | null = null;
    if (job.file_type === "epub") epub = await parseEpub(original);

    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      let buffer: Buffer;
      if (job.file_type === "pdf") {
        const split = await splitPdf(original, [
          { title: ch.chapter_title, start_page: ch.start_page, end_page: ch.end_page },
        ]);
        buffer = split[0].buffer;
      } else {
        if (!epub) throw new Error("EPUB parse failed");
        buffer = await buildChapterEpub(
          epub,
          { title: ch.chapter_title, start_page: ch.start_page, end_page: ch.end_page },
          ch.chapter_title
        );
      }
      const ext = job.file_type === "epub" ? "epub" : "pdf";
      const filename = chapterFilename(ch.chapter_number, ch.chapter_title, ext);
      const path = `${jobStoragePrefix(job.id)}/${filename}`;
      const url = await uploadToStorage(
        path,
        buffer,
        ext === "pdf" ? "application/pdf" : "application/epub+zip"
      );
      await supabaseAdmin
        .from("chapters")
        .update({ file_url: url })
        .eq("id", ch.id);
      await supabaseAdmin.from("user_files").insert({
        telegram_user_id: job.telegram_user_id,
        job_id: job.id,
        filename,
        file_url: url,
        type: "chapter",
      });
      if (progressId) await safeEdit(chatId, progressId, `🔪 Splitting... ${i + 1}/${chapters.length} done`);
    }

    // Index file
    const indexMd = await buildIndex(job, chapters);
    const indexUrl = await uploadToStorage(
      `${jobStoragePrefix(job.id)}/index.md`,
      Buffer.from(indexMd, "utf8"),
      "text/markdown"
    );
    await supabaseAdmin.from("user_files").insert({
      telegram_user_id: job.telegram_user_id,
      job_id: job.id,
      filename: "index.md",
      file_url: indexUrl,
      type: "index",
    });

    // ZIP of all chapters
    const entries: ZipEntry[] = [];
    for (const ch of chapters) {
      if (!ch.file_url) continue;
      entries.push({ name: chapterFilename(ch.chapter_number, ch.chapter_title, ch.file_type), buffer: await fetchBuffer(ch.file_url) });
    }
    entries.push({ name: "index.md", buffer: Buffer.from(indexMd, "utf8") });
    const zipBuffer = await createZip(entries);

    await updateJob(job.id, { status: "done", progress_message_id: progressId });

    const doneButtons: { text: string; callback_data: string }[] = [
      { text: "📦 Download All ZIP", callback_data: `done:zip:${job.id}` },
      { text: "📄 Send One by One", callback_data: `done:onebyone:${job.id}` },
      { text: "🏠 My Books", callback_data: `done:mybooks:${job.id}` },
    ];
    if (job.file_type === "epub") {
      doneButtons.splice(3, 0, { text: "📚 Send as EPUBs", callback_data: `format:epub:${job.id}` });
      doneButtons.splice(4, 0, { text: "📄 Send as PDFs", callback_data: `format:pdf:${job.id}` });
      doneButtons.splice(5, 0, { text: "📦 Both + ZIP", callback_data: `format:both:${job.id}` });
    }

    if (zipBuffer.length <= MAX_ZIP_MB * 1024 * 1024) {
      const zipUrl = await uploadToStorage(
        `${jobStoragePrefix(job.id)}/chapters.zip`,
        zipBuffer,
        "application/zip"
      );
      await supabaseAdmin.from("user_files").insert({
        telegram_user_id: job.telegram_user_id,
        job_id: job.id,
        filename: "chapters.zip",
        file_url: zipUrl,
        type: "zip",
      });
      await safeSend(chatId, `🎉 Done! ${chapters.length} chapters split. Here is the ZIP + index:`, inlineKeyboard(doneButtons));
      await sendDocument(chatId, zipUrl, `chapters_${sanitizeFilename(job.original_filename ?? "book")}.zip`, `Chapter Splitter — ${chapters.length} chapters`);
    } else {
      await safeSend(
        chatId,
        `🎉 Done! ${chapters.length} chapters split. ZIP is larger than 20MB — sending chapters one by one...`,
        inlineKeyboard(doneButtons)
      );
      for (const ch of chapters) {
        if (ch.file_url) {
          await sendDocument(chatId, ch.file_url, chapterFilename(ch.chapter_number, ch.chapter_title, ch.file_type));
          await sleep(400);
        }
      }
    }
    const finalMsg = await safeSend(
      chatId,
      `📚 <b>${esc(job.original_filename ?? "Book")}</b> — ${chapters.length} chapters ready. Use the buttons below.`,
      inlineKeyboard(doneButtons)
    );
    if (finalMsg?.message_id) await updateJob(job.id, { done_message_id: finalMsg.message_id });
  } catch (err) {
    console.error("[telegram] split failed:", err);
    await updateJob(job.id, { status: "failed" });
    await safeSend(chatId, "❌ Splitting failed. Please try again.");
  }
}

async function buildIndex(job: JobRow, chapters: ChapterRow[]): Promise<string> {
  let md = `# ${job.original_filename ?? "Book"}\n\nSplit mode: ${job.split_mode ?? "-"}\nChapters: ${chapters.length}\n\n`;
  for (const c of chapters) {
    md += `## ${c.chapter_number}. ${c.chapter_title}\n- Pages: ${c.start_page}-${c.end_page} (${c.page_count}p)\n- File: ${c.file_url ?? "(not split yet)"}\n\n`;
  }
  return md;
}

/** Deliver chapter files to the user in a chosen format (EPUB jobs only). */
async function deliverChapters(job: JobRow, chapters: ChapterRow[], format: "epub" | "pdf" | "both", chatId: number) {
  const original = await getOriginalBuffer(job);
  const epub = job.file_type === "epub" ? await parseEpub(original) : null;
  const entries: ZipEntry[] = [];
  const toSend: { url: string; name: string }[] = [];

  for (const ch of chapters) {
    if (format === "epub" || format === "both") {
      if (ch.file_url) {
        entries.push({ name: chapterFilename(ch.chapter_number, ch.chapter_title, "epub"), buffer: await fetchBuffer(ch.file_url) });
        toSend.push({ url: ch.file_url, name: chapterFilename(ch.chapter_number, ch.chapter_title, "epub") });
      }
    }
    if (format === "pdf" || format === "both") {
      let pdfUrl = ch.file_url?.endsWith(".pdf") ? ch.file_url : null;
      if (!pdfUrl && epub) {
        const xhtml = await getChapterXhtml(epub, ch.start_page, ch.end_page);
        const pdfBuffer = await chapterXhtmlToPdf(ch.chapter_title, xhtml);
        const fname = chapterFilename(ch.chapter_number, ch.chapter_title, "pdf");
        pdfUrl = await uploadToStorage(`${jobStoragePrefix(job.id)}/${fname}`, pdfBuffer, "application/pdf");
        await supabaseAdmin.from("user_files").insert({
          telegram_user_id: job.telegram_user_id,
          job_id: job.id,
          filename: fname,
          file_url: pdfUrl,
          type: "chapter",
        });
      }
      if (pdfUrl) {
        if (format === "pdf") {
          entries.push({ name: chapterFilename(ch.chapter_number, ch.chapter_title, "pdf"), buffer: await fetchBuffer(pdfUrl) });
        }
        toSend.push({ url: pdfUrl, name: chapterFilename(ch.chapter_number, ch.chapter_title, "pdf") });
      }
    }
  }

  const zipBuffer = await createZip(entries);
  if (zipBuffer.length <= MAX_ZIP_MB * 1024 * 1024) {
    const zipUrl = await uploadToStorage(
      `${jobStoragePrefix(job.id)}/chapters_${format}.zip`,
      zipBuffer,
      "application/zip"
    );
    await supabaseAdmin.from("user_files").insert({
      telegram_user_id: job.telegram_user_id,
      job_id: job.id,
      filename: `chapters_${format}.zip`,
      file_url: zipUrl,
      type: "zip",
    });
    await sendDocument(chatId, zipUrl, `chapters_${format}.zip`, `${format.toUpperCase()} version — ${chapters.length} chapters`);
  } else {
    for (const f of toSend) {
      await sendDocument(chatId, f.url, f.name);
      await sleep(400);
    }
  }
  await safeSend(chatId, `✅ Sent ${format.toUpperCase()} version (${chapters.length} chapters).`);
}

/* ------------------------------------------------------------------ */
/* Callback router                                                       */
/* ------------------------------------------------------------------ */

async function handleCallback(callbackId: string, data: string, chatId?: number) {
  try {
    await answerCallbackQuery(callbackId);
  } catch (err) {
    console.error("[telegram] answerCallbackQuery failed:", err);
  }
  const cid = chatId ?? 0;

  if (data.startsWith("mode:")) {
    const mode = data.slice(5) as SplitMode;
    await handleModeChosen(cid, mode);
    return;
  }
  if (data === "split:yes") {
    await handleSplitYes(cid);
    return;
  }
  if (data === "preview:merge") {
    await safeSend(cid, "🔀 Use <code>/merge &lt;num1&gt; &lt;num2&gt;</code> to merge chapters (e.g. <code>/merge 2 3</code>).");
    return;
  }
  if (data === "preview:rename") {
    await safeSend(cid, "✏️ Use <code>/rename &lt;num&gt; &lt;new_name&gt;</code> (e.g. <code>/rename 2 My New Title</code>).");
    return;
  }
  if (data === "preview:cancel") {
    await cancelCurrentJob(cid, "❌ Job cancelled.");
    return;
  }
  if (data === "preview:redetect") {
    await redetect(cid);
    return;
  }
  if (data.startsWith("format:")) {
    const [, format, jobId] = data.split(":");
    const job = await getJob(jobId);
    if (!job) return;
    await deliverChapters(job, await getChapters(job.id), format as "epub" | "pdf" | "both", cid);
    return;
  }
  if (data.startsWith("done:zip:")) {
    const jobId = data.split(":")[2];
    await sendJobZip(jobId, cid);
    return;
  }
  if (data.startsWith("done:onebyone:")) {
    const jobId = data.split(":")[2];
    await sendChaptersOneByOne(jobId, cid);
    return;
  }
  if (data.startsWith("done:mybooks:")) {
    await showMyBooks(cid);
    return;
  }
  if (data.startsWith("view:")) {
    const jobId = data.slice(5);
    await showJobView(jobId, cid);
    return;
  }
  if (data.startsWith("download:")) {
    const chapterId = data.slice(9);
    await sendChapterFile(chapterId, cid);
    return;
  }
  if (data.startsWith("zipjob:")) {
    const jobId = data.slice(7);
    await sendJobZip(jobId, cid);
    return;
  }
  if (data.startsWith("summaries:all:")) {
    const jobId = data.split(":")[2];
    await runAllSummaries(jobId, cid);
    return;
  }
  if (data.startsWith("deletebook:")) {
    const jobId = data.slice(11);
    await deleteJob(jobId, cid);
    return;
  }
  if (data.startsWith("chapter:rename:")) {
    const chapterId = data.slice(16);
    await safeSend(cid, `✏️ Send <code>/rename &lt;num&gt; &lt;new_name&gt;</code> to rename this chapter.`);
    void chapterId;
    return;
  }
  if (data.startsWith("chapter:delete:")) {
    const chapterId = data.slice(16);
    await deleteChapter(chapterId, cid);
    return;
  }
  if (data.startsWith("chapter:merge:")) {
    const chapterId = data.slice(16);
    await mergeChapterWithNext(chapterId, cid);
    return;
  }
  if (data.startsWith("chapter:summary:")) {
    const chapterId = data.slice(17);
    await sendChapterSummary(chapterId, cid);
    return;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ------------------------------------------------------------------ */
/* Commands                                                             */
/* ------------------------------------------------------------------ */

async function handleCommand(text: string, chatId: number, userId: string, replyTo?: number) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  void replyTo;

  switch (cmd) {
    case "/start":
      await safeSend(
        chatId,
        "👋 Send me a PDF or EPUB, I'll split it by Chapter/Lesson.\n\nCommands: <code>/mybooks</code> <code>/help</code>"
      );
      break;
    case "/help":
      await safeSend(
        chatId,
        "📖 <b>Chapter Splitter Bot — Commands</b>\n\n" +
          "/start — start here\n" +
          "/mybooks — view your books & chapters\n" +
          "/rename &lt;num&gt; &lt;new_name&gt; — rename a chapter\n" +
          "/merge &lt;num1&gt; &lt;num2&gt; — merge two chapters\n" +
          "/summary &lt;num&gt; — summary of one chapter\n" +
          "/summary all — all summaries as one file\n" +
          "/delete &lt;job_id&gt; — delete a book\n" +
          "/cancel — cancel the current job"
      );
      break;
    case "/mybooks":
      await showMyBooks(chatId, userId);
      break;
    case "/cancel":
      await cancelCurrentJob(chatId, "❌ Job cancelled.");
      break;
    case "/rename":
      await handleRenameCommand(chatId, userId, parts);
      break;
    case "/merge":
      await handleMergeCommand(chatId, userId, parts);
      break;
    case "/delete":
      if (parts[1]) await deleteJob(parts[1], chatId);
      else await safeSend(chatId, "❌ Usage: <code>/delete &lt;job_id&gt;</code>");
      break;
    case "/summary":
      await handleSummaryCommand(chatId, userId, parts);
      break;
    default:
      await safeSend(chatId, "❓ Use <code>/help</code> to see all commands.");
  }
}

async function showMyBooks(chatId: number, userId?: string) {
  const uid = userId ?? String(chatId);
  const { data, error } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("telegram_user_id", uid)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) {
    await safeSend(chatId, "❌ Could not load your books.");
    return;
  }
  const jobs = (data ?? []) as JobRow[];
  if (jobs.length === 0) {
    await safeSend(chatId, "No books yet. 📄 Send me a PDF or EPUB to get started.");
    return;
  }
  const list = jobs
    .map(
      (j, i) =>
        `${i + 1}. ${esc(j.original_filename ?? "Book")} — ${j.file_type?.toUpperCase() ?? "?"} — ${j.status} — ${j.split_mode ?? "no mode"}`
    )
    .join("\n");
  const buttons = jobs.map((j) => ({ text: `👀 View`, callback_data: `view:${j.id}` }));
  await safeSend(chatId, `📚 <b>My Books</b> (${jobs.length}):\n${list}`, inlineKeyboard(buttons));
}

async function showJobView(jobId: string, chatId: number) {
  const job = await getJob(jobId);
  if (!job) {
    await safeSend(chatId, "❌ Book not found.");
    return;
  }
  const chapters = await getChapters(jobId);
  const list = chapters
    .map(
      (c) =>
        `${c.chapter_number}. ${esc(c.chapter_title)} - Pages ${c.start_page}-${c.end_page} (${c.page_count}p)`
    )
    .join("\n");
  const buttons: { text: string; callback_data: string }[] = [];
  for (const c of chapters) {
    buttons.push({ text: `⬇️ Ch ${c.chapter_number}`, callback_data: `download:${c.id}` });
  }
  buttons.push({ text: "📦 Download ZIP", callback_data: `zipjob:${job.id}` });
  buttons.push({ text: "📝 All Summaries", callback_data: `summaries:all:${job.id}` });
  buttons.push({ text: "🗑️ Delete Book", callback_data: `deletebook:${job.id}` });
  await safeSend(
    chatId,
    `📕 <b>${esc(job.original_filename ?? "Book")}</b> — ${chapters.length} chapters\n${list}`,
    inlineKeyboard(buttons)
  );
}

async function sendChapterFile(chapterId: string, chatId: number) {
  const { data } = await supabaseAdmin.from("chapters").select("*").eq("id", chapterId).limit(1);
  const ch = data?.[0] as ChapterRow | undefined;
  if (!ch?.file_url) {
    await safeSend(chatId, "❌ This chapter has no file yet.");
    return;
  }
  const name = chapterFilename(ch.chapter_number, ch.chapter_title, ch.file_type);
  await sendDocument(chatId, ch.file_url, name);
}

async function sendJobZip(jobId: string, chatId: number) {
  const { data } = await supabaseAdmin
    .from("user_files")
    .select("*")
    .eq("job_id", jobId)
    .eq("type", "zip")
    .order("created_at", { ascending: false })
    .limit(1);
  const zf = data?.[0] as UserFileRow | undefined;
  if (!zf?.file_url) {
    await safeSend(chatId, "❌ No ZIP available for this book.");
    return;
  }
  await sendDocument(chatId, zf.file_url, zf.filename ?? "chapters.zip");
}

async function sendChaptersOneByOne(jobId: string, chatId: number) {
  const chapters = await getChapters(jobId);
  if (chapters.length === 0) {
    await safeSend(chatId, "❌ No chapters found.");
    return;
  }
  await safeSend(chatId, `📄 Sending ${chapters.length} chapters one by one...`);
  for (const ch of chapters) {
    if (ch.file_url) {
      await sendDocument(chatId, ch.file_url, chapterFilename(ch.chapter_number, ch.chapter_title, ch.file_type));
      await sleep(400);
    }
  }
  await safeSend(chatId, "✅ All chapters sent.");
}

async function cancelCurrentJob(chatId: number, confirmText: string) {
  const { data } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("chat_id", String(chatId))
    .in("status", ["waiting_preview", "processing"])
    .order("created_at", { ascending: false })
    .limit(1);
  if (data && data.length > 0) {
    const job = data[0] as JobRow;
    await deleteJob(job.id, chatId, confirmText);
  } else {
    await safeSend(chatId, confirmText);
  }
}

async function deleteJob(jobId: string, chatId: number, confirmText = "🗑️ Book deleted (files + records removed).") {
  const job = await getJob(jobId);
  if (!job) {
    await safeSend(chatId, "❌ Job not found.");
    return;
  }
  // delete storage objects under the job prefix
  const files = await listJobFiles(job.id);
  await Promise.all(files.map((f) => deleteFromStorage(f)));
  await supabaseAdmin.from("chapters").delete().eq("job_id", job.id);
  await supabaseAdmin.from("user_files").delete().eq("job_id", job.id);
  await supabaseAdmin.from("summaries").delete().eq("job_id", job.id);
  await supabaseAdmin.from("jobs").delete().eq("id", job.id);
  await safeSend(chatId, confirmText);
}

async function listJobFiles(jobId: string): Promise<string[]> {
  const prefix = jobStoragePrefix(jobId);
  const { data, error } = await supabaseAdmin.storage.from("pdf-chapters").list(prefix, { limit: 1000 });
  if (error) return [];
  return (data ?? []).map((f) => `${prefix}/${f.name}`);
}

/* ------------------------------------------------------------------ */
/* Rename / merge / delete chapters                                      */
/* ------------------------------------------------------------------ */

async function handleRenameCommand(chatId: number, userId: string, parts: string[]) {
  const num = Number(parts[1]);
  const newName = parts.slice(2).join(" ").trim();
  if (!Number.isFinite(num) || !newName) {
    await safeSend(chatId, "❌ Usage: <code>/rename &lt;num&gt; &lt;new_name&gt;</code>");
    return;
  }
  const job = await latestJobForUser(userId);
  if (!job) {
    await safeSend(chatId, "❌ No books found.");
    return;
  }
  const chapters = await getChapters(job.id);
  const ch = chapters.find((c) => c.chapter_number === num);
  if (!ch) {
    await safeSend(chatId, `❌ No chapter #${num} in <b>${esc(job.original_filename ?? "this book")}</b>.`);
    return;
  }
  const ext = ch.file_type;
  const newFilename = chapterFilename(ch.chapter_number, newName, ext);
  const oldPath = ch.file_url ? ch.file_url.split("/pdf-chapters/")[1] : null;
  if (oldPath) {
    const buf = await fetchBuffer(ch.file_url!);
    const url = await uploadToStorage(
      `${jobStoragePrefix(job.id)}/${newFilename}`,
      buf,
      ext === "pdf" ? "application/pdf" : "application/epub+zip"
    );
    await deleteFromStorage(oldPath);
    await supabaseAdmin.from("chapters").update({ chapter_title: newName, file_url: url }).eq("id", ch.id);
    await supabaseAdmin.from("user_files").update({ filename: newFilename, file_url: url }).eq("job_id", job.id);
  } else {
    await supabaseAdmin.from("chapters").update({ chapter_title: newName }).eq("id", ch.id);
  }
  await safeSend(chatId, `✅ Chapter ${num} renamed to <b>${esc(newName)}</b>.`);
}

async function handleMergeCommand(chatId: number, userId: string, parts: string[]) {
  const n1 = Number(parts[1]);
  const n2 = Number(parts[2]);
  if (!Number.isFinite(n1) || !Number.isFinite(n2)) {
    await safeSend(chatId, "❌ Usage: <code>/merge &lt;num1&gt; &lt;num2&gt;</code>");
    return;
  }
  const job = await latestJobForUser(userId);
  if (!job) {
    await safeSend(chatId, "❌ No books found.");
    return;
  }
  const chapters = await getChapters(job.id);
  const c1 = chapters.find((c) => c.chapter_number === n1);
  const c2 = chapters.find((c) => c.chapter_number === n2);
  if (!c1 || !c2) {
    await safeSend(chatId, "❌ One of those chapter numbers does not exist.");
    return;
  }
  await mergeChapters(job, c1, c2, chatId);
}

async function mergeChapterWithNext(chapterId: string, chatId: number) {
  const { data } = await supabaseAdmin.from("chapters").select("*").eq("id", chapterId).limit(1);
  const c1 = data?.[0] as ChapterRow | undefined;
  if (!c1) return;
  const job = await getJob(c1.job_id);
  if (!job) return;
  const chapters = await getChapters(job.id);
  const c2 = chapters.find((c) => c.chapter_number === c1.chapter_number + 1);
  if (!c2) {
    await safeSend(chatId, "ℹ️ There is no next chapter to merge with.");
    return;
  }
  await mergeChapters(job, c1, c2, chatId);
}

async function mergeChapters(job: JobRow, c1: ChapterRow, c2: ChapterRow, chatId: number) {
  try {
    if (job.file_type === "pdf") {
      const b1 = await fetchBuffer(c1.file_url!);
      const b2 = await fetchBuffer(c2.file_url!);
      const merged = await mergePdfs([b1, b2]);
      const ext = "pdf";
      const newFilename = chapterFilename(c1.chapter_number, `${c1.chapter_title} + ${c2.chapter_title}`, ext);
      const url = await uploadToStorage(`${jobStoragePrefix(job.id)}/${newFilename}`, merged, "application/pdf");
      await supabaseAdmin
        .from("chapters")
        .update({
          chapter_title: `${c1.chapter_title} + ${c2.chapter_title}`,
          end_page: c2.end_page,
          page_count: c1.page_count + c2.page_count,
          file_url: url,
        })
        .eq("id", c1.id);
      await deleteChapterRow(c2.id, job.id, c2.file_url);
      await safeSend(chatId, `✅ Merged chapters ${c1.chapter_number} + ${c2.chapter_number} into one.`);
    } else {
      // EPUB: merge adjacent spine ranges by rebuilding from the original EPUB.
      if (c2.start_page !== c1.end_page + 1) {
        await safeSend(chatId, "❌ EPUB chapters must be adjacent to merge.");
        return;
      }
      const original = await getOriginalBuffer(job);
      const epub = await parseEpub(original);
      const mergedRange: ChapterRange = {
        title: `${c1.chapter_title} + ${c2.chapter_title}`,
        start_page: c1.start_page,
        end_page: c2.end_page,
      };
      const buffer = await buildChapterEpub(epub, mergedRange, mergedRange.title);
      const newFilename = chapterFilename(c1.chapter_number, mergedRange.title, "epub");
      const url = await uploadToStorage(
        `${jobStoragePrefix(job.id)}/${newFilename}`,
        buffer,
        "application/epub+zip"
      );
      await supabaseAdmin
        .from("chapters")
        .update({
          chapter_title: mergedRange.title,
          end_page: c2.end_page,
          page_count: c1.page_count + c2.page_count,
          file_url: url,
        })
        .eq("id", c1.id);
      await deleteChapterRow(c2.id, job.id, c2.file_url);
      await safeSend(chatId, `✅ Merged chapters ${c1.chapter_number} + ${c2.chapter_number} into one.`);
    }
  } catch (err) {
    console.error("[telegram] merge failed:", err);
    await safeSend(chatId, "❌ Merge failed. Please try again.");
  }
}

async function deleteChapterRow(chapterId: string, jobId: string, fileUrl: string | null) {
  if (fileUrl) {
    const path = fileUrl.split("/pdf-chapters/")[1];
    if (path) await deleteFromStorage(path);
  }
  await supabaseAdmin.from("chapters").delete().eq("id", chapterId);
  await supabaseAdmin.from("summaries").delete().eq("chapter_id", chapterId);
  // renumber remaining chapters
  const remaining = await getChapters(jobId);
  for (let i = 0; i < remaining.length; i++) {
    await supabaseAdmin
      .from("chapters")
      .update({ chapter_number: i + 1 })
      .eq("id", remaining[i].id);
  }
}

async function deleteChapter(chapterId: string, chatId: number) {
  const { data } = await supabaseAdmin.from("chapters").select("*").eq("id", chapterId).limit(1);
  const ch = data?.[0] as ChapterRow | undefined;
  if (!ch) return;
  await deleteChapterRow(chapterId, ch.job_id, ch.file_url);
  await safeSend(chatId, `🗑️ Chapter ${ch.chapter_number} deleted.`);
}

/* ------------------------------------------------------------------ */
/* Re-detect with AI                                                    */
/* ------------------------------------------------------------------ */

async function redetect(chatId: number) {
  const { data } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("chat_id", String(chatId))
    .eq("status", "waiting_preview")
    .order("created_at", { ascending: false })
    .limit(1);
  if (!data || data.length === 0) {
    await safeSend(chatId, "❌ No pending job found.");
    return;
  }
  const job = data[0] as JobRow;
  await updateJob(job.id, { status: "processing" });
  try {
    const buffer = await getOriginalBuffer(job);
    const progressMsg = await safeSend(chatId, "🔄 Re-detecting with AI...");
    const progressId = progressMsg?.message_id ?? null;
    if (job.file_type === "pdf") {
      const totalPages = job.total_pages ?? (await getPdfPageCount(buffer));
      await updateJob(job.id, { total_pages: totalPages });
      const result = await detectPdfChapters(buffer, job.split_mode as SplitMode, totalPages, (p) => {
        if (progressId) void safeEdit(chatId, progressId, p);
      });
      await supabaseAdmin.from("chapters").delete().eq("job_id", job.id);
      await saveChapters(job.id, result.chapters, "pdf", result.strategy);
    } else {
      const epub = await parseEpub(buffer);
      const result = await detectEpubChapters(epub, job.split_mode as SplitMode);
      await supabaseAdmin.from("chapters").delete().eq("job_id", job.id);
      await saveChapters(job.id, result.chapters, "epub", result.strategy);
    }
    await updateJob(job.id, { status: "waiting_preview" });
    await sendPreview(job.id, chatId);
  } catch (err) {
    console.error("[telegram] redetect failed:", err);
    await updateJob(job.id, { status: "waiting_preview" });
    await safeSend(chatId, "❌ Re-detection failed.");
  }
}

/* ------------------------------------------------------------------ */
/* Summaries                                                            */
/* ------------------------------------------------------------------ */

async function getChapterTextForJob(job: JobRow, ch: ChapterRow): Promise<string> {
  const original = await getOriginalBuffer(job);
  if (job.file_type === "epub") {
    const epub = await parseEpub(original);
    return getChapterText(epub, ch.start_page, ch.end_page, 8000);
  }
  const { extractPdfText } = await import("@/lib/splitter");
  return extractPdfText(original, ch.start_page, ch.end_page, 8000);
}

async function sendChapterSummary(chapterId: string, chatId: number) {
  try {
    const { data } = await supabaseAdmin.from("chapters").select("*").eq("id", chapterId).limit(1);
    const ch = data?.[0] as ChapterRow | undefined;
    if (!ch) return;
    const job = await getJob(ch.job_id);
    if (!job) return;
    const text = await getChapterTextForJob(job, ch);
    if (!text.trim()) {
      await safeSend(chatId, "⚠️ No extractable text in this chapter (scanned?).");
      return;
    }
    const summary = await getOrCreateSummary(job.id, ch.id, text);
    const kw = summary.keywords?.length ? `\n\n🔖 <b>Keywords:</b> ${summary.keywords.join(", ")}` : "";
    await safeSend(chatId, `📝 <b>Chapter ${ch.chapter_number}: ${esc(ch.chapter_title)}</b>\n${esc(summary.summary_text)}${kw}`);
  } catch (err) {
    console.error("[telegram] summary failed:", err);
    await safeSend(chatId, "❌ Could not generate the summary. Check that GROQ_API_KEY is set.");
  }
}

async function handleSummaryCommand(chatId: number, userId: string, parts: string[]) {
  const arg = (parts[1] ?? "").toLowerCase();
  const job = await latestJobForUser(userId);
  if (!job) {
    await safeSend(chatId, "❌ No books found.");
    return;
  }
  if (arg === "all") {
    await runAllSummaries(job.id, chatId);
    return;
  }
  const num = Number(arg);
  if (!Number.isFinite(num)) {
    await safeSend(chatId, "❌ Usage: <code>/summary &lt;chapter_number&gt;</code> or <code>/summary all</code>");
    return;
  }
  const chapters = await getChapters(job.id);
  const ch = chapters.find((c) => c.chapter_number === num);
  if (!ch) {
    await safeSend(chatId, `❌ No chapter #${num} in this book.`);
    return;
  }
  await sendChapterSummary(ch.id, chatId);
}

async function runAllSummaries(jobId: string, chatId: number) {
  const job = await getJob(jobId);
  if (!job) {
    await safeSend(chatId, "❌ Book not found.");
    return;
  }
  const chapters = await getChapters(job.id);
  if (chapters.length === 0) {
    await safeSend(chatId, "❌ No chapters found.");
    return;
  }
  try {
    const progressMsg = await safeSend(chatId, `📝 Generating summaries... 0/${chapters.length}`);
    const progressId = progressMsg?.message_id ?? null;
    const summaries: SummaryRow[] = [];
    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      const text = await getChapterTextForJob(job, ch);
      const s = await getOrCreateSummary(job.id, ch.id, text);
      summaries.push(s);
      if (progressId) await safeEdit(chatId, progressId, `📝 Generating summaries... ${i + 1}/${chapters.length}`);
    }
    const { mdUrl, pdfUrl } = await buildAllSummaries(job, chapters, summaries);
    await safeSend(chatId, "✅ All summaries ready — sending files...");
    await sendDocument(chatId, mdUrl, `summaries_${sanitizeFilename(job.original_filename ?? "book")}.md`);
    await sendDocument(chatId, pdfUrl, `summaries_${sanitizeFilename(job.original_filename ?? "book")}.pdf`);
  } catch (err) {
    console.error("[telegram] all summaries failed:", err);
    await safeSend(chatId, "❌ Could not generate all summaries. Check that GROQ_API_KEY is set.");
  }
}

