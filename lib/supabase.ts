import { createClient, SupabaseClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

/**
 * Server-side client (service role) — bypasses RLS.
 * Use ONLY in API routes / server components.
 */
export const supabaseAdmin: SupabaseClient = createClient(
  supabaseUrl as string,
  supabaseServiceKey as string,
  {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { "User-Agent": "chapter-splitter-bot" } },
  }
);

/** Client-side client (anon key) for the dashboard. */
export const supabasePublic: SupabaseClient = createClient(
  supabaseUrl as string,
  supabaseAnonKey as string,
  {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { "User-Agent": "chapter-splitter-bot" } },
  }
);

export const STORAGE_BUCKET = "pdf-chapters";

export interface JobRow {
  id: string;
  telegram_user_id: string | null;
  chat_id: string | null;
  original_filename: string | null;
  file_type: string | null;
  file_size_mb: number | null;
  total_pages: number | null;
  split_mode: string | null;
  status: string | null;
  created_at: string;
  progress_message_id?: number | null;
  preview_message_id?: number | null;
  done_message_id?: number | null;
  mode_message_id?: number | null;
}

export interface ChapterRow {
  id: string;
  job_id: string;
  chapter_number: number;
  chapter_title: string;
  start_page: number;
  end_page: number;
  page_count: number;
  file_url: string | null;
  file_type: string;
  created_at: string;
}

export interface UserFileRow {
  id: string;
  telegram_user_id: string | null;
  job_id: string;
  filename: string;
  file_url: string;
  type: string;
  created_at: string;
}

export interface SummaryRow {
  id: string;
  chapter_id: string;
  job_id: string;
  summary_text: string;
  keywords: string[] | null;
  created_at: string;
}

/** Upload a file buffer to the public storage bucket and return its public URL. */
export async function uploadToStorage(
  path: string,
  buffer: Buffer,
  contentType = "application/octet-stream"
): Promise<string> {
  const { data, error } = await supabaseAdmin.storage
    .from(STORAGE_BUCKET)
    .upload(path, new Blob([new Uint8Array(buffer)], { type: contentType }), {
      contentType,
      upsert: true,
    });
  if (error) throw new Error(`Storage upload failed: ${error.message}`);
  const { data: publicData } = supabaseAdmin.storage.from(STORAGE_BUCKET).getPublicUrl(data.path);
  return publicData.publicUrl as string;
}

export async function deleteFromStorage(path: string): Promise<void> {
  const { error } = await supabaseAdmin.storage.from(STORAGE_BUCKET).remove([path]);
  if (error) console.error("Storage delete failed:", error.message);
}

export async function listStorageFiles(prefix: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin.storage.from(STORAGE_BUCKET).list(prefix, {
    limit: 1000,
  });
  if (error) return [];
  return (data ?? []).map((f) => `${prefix.replace(/\/$/, "")}/${f.name}`);
}

/** Sanitize a string into a safe file name fragment. */
export function sanitizeFilename(name: string): string {
  return (
    name
      .replace(/[^\w\s\-一-鿿]/g, "")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 60) || "chapter"
  );
}

export function chapterFilename(number: number, title: string, ext: string): string {
  return `${String(number).padStart(2, "0")}_${sanitizeFilename(title)}.${ext}`;
}

export function jobStoragePrefix(jobId: string): string {
  return `jobs/${jobId}`;
}
