/**
 * Vercel Cron: runs weekly.
 * Deletes jobs older than 30 days — storage files + DB rows — to keep the
 * Supabase free-tier storage usage in check.
 */

import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_AGE_DAYS = 30;

export async function GET() {
  try {
    const cutoff = new Date(Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // Collect storage paths before deleting DB rows.
    const { data: oldJobs } = await supabaseAdmin
      .from("jobs")
      .select("id")
      .lt("created_at", cutoff);

    const jobIds: string[] = (oldJobs ?? []).map((j) => j.id);
    const removedFiles = 0;

    for (const jobId of jobIds) {
      const prefix = `jobs/${jobId}`;
      const { data: files } = await supabaseAdmin.storage.from("pdf-chapters").list(prefix, { limit: 1000 });
      const paths = (files ?? []).map((f) => `${prefix}/${f.name}`);
      if (paths.length > 0) {
        await supabaseAdmin.storage.from("pdf-chapters").remove(paths);
      }
    }

    if (jobIds.length > 0) {
      await supabaseAdmin.from("chapters").delete().in("job_id", jobIds);
      await supabaseAdmin.from("user_files").delete().in("job_id", jobIds);
      await supabaseAdmin.from("summaries").delete().in("job_id", jobIds);
      await supabaseAdmin.from("jobs").delete().in("id", jobIds);
    }

    return NextResponse.json({ ok: true, removedJobs: jobIds.length, removedFiles });
  } catch (err) {
    return NextResponse.json({ ok: false, error: String(err) }, { status: 500 });
  }
}
