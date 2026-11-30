/**
 * Minimal Telegram Bot API client using raw fetch.
 * No polling — webhook only.
 */

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const BASE = `https://api.telegram.org/bot${TOKEN}`;

export interface TelegramFile {
  file_id: string;
  file_unique_id: string;
  file_size: number;
  file_path: string;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type?: string };
  from?: { id: number; is_bot?: boolean; first_name?: string; username?: string };
  text?: string;
  document?: {
    file_id: string;
    file_unique_id: string;
    file_size: number;
    file_name?: string;
    mime_type?: string;
  };
  reply_to_message?: TelegramMessage;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: {
    id: string;
    from: { id: number; is_bot?: boolean; first_name?: string };
    message?: { message_id: number; chat: { id: number } };
    data: string;
  };
}

async function callApi<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${BASE}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) {
    throw new Error(`Telegram API error on ${method}: ${json.description ?? JSON.stringify(json)}`);
  }
  return json.result as T;
}

export function sendMessage(
  chatId: number | string,
  text: string,
  replyMarkup?: unknown
): Promise<TelegramMessage> {
  return callApi<TelegramMessage>("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export function editMessageText(
  chatId: number | string,
  messageId: number,
  text: string,
  replyMarkup?: unknown
): Promise<TelegramMessage> {
  return callApi<TelegramMessage>("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export function answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
  return callApi<boolean>("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
    show_alert: false,
  });
}

export async function sendDocument(
  chatId: number | string,
  source: Buffer | string,
  filename?: string,
  caption?: string,
  replyMarkup?: unknown
): Promise<TelegramMessage> {
  if (typeof source === "string") {
    // URL-based send (works for public Supabase Storage URLs)
    return callApi<TelegramMessage>("sendDocument", {
      chat_id: chatId,
      document: source,
      ...(caption ? { caption } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append(
    "document",
    new Blob([new Uint8Array(source)], { type: "application/octet-stream" }),
    filename ?? "document.bin"
  );
  if (caption) form.append("caption", caption);
  if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
  const res = await fetch(`${BASE}/sendDocument`, { method: "POST", body: form });
  const json = await res.json();
  if (!json.ok) throw new Error(`Telegram sendDocument failed: ${json.description ?? "unknown"}`);
  return json.result as TelegramMessage;
}

export function sendChatAction(chatId: number | string, action = "upload_document"): Promise<boolean> {
  return callApi<boolean>("sendChatAction", { chat_id: chatId, action });
}

export function getFile(fileId: string): Promise<TelegramFile> {
  return callApi<TelegramFile>("getFile", { file_id: fileId });
}

export async function downloadFile(filePath: string): Promise<Buffer> {
  const url = `${BASE}/file/${filePath}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Telegram file download failed: ${res.status}`);
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

export function setWebhook(url: string): Promise<boolean> {
  return callApi<boolean>("setWebhook", { url, drop_pending_updates: false });
}

export function getMe(): Promise<{
  id: number;
  is_bot: boolean;
  first_name: string;
  username: string;
}> {
  return callApi("getMe", {});
}

/** Inline keyboard builder. */
export function inlineKeyboard(buttons: { text: string; callback_data: string }[]) {
  return { inline_keyboard: buttons.map((b) => [{ text: b.text, callback_data: b.callback_data }]) };
}

export function isTelegramFileSupported(mimeType: string | undefined, fileName: string | undefined): boolean {
  const name = (fileName ?? "").toLowerCase();
  const mime = (mimeType ?? "").toLowerCase();
  return (
    mime.includes("pdf") ||
    mime.includes("epub") ||
    name.endsWith(".pdf") ||
    name.endsWith(".epub")
  );
}

export function fileTypeFromTelegram(mimeType: string | undefined, fileName: string | undefined): "pdf" | "epub" {
  const name = (fileName ?? "").toLowerCase();
  if (name.endsWith(".epub") || (mimeType ?? "").includes("epub")) return "epub";
  return "pdf";
}

export function hasBotToken(): boolean {
  return Boolean(TOKEN && TOKEN.length > 10);
}
