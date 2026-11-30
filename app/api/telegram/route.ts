/**
 * Telegram webhook — POST /api/telegram
 * Webhook ONLY (no polling). Returns 200 immediately and processes the update
 * in the background to avoid Vercel function timeouts.
 */

import { NextRequest, NextResponse } from "next/server";
import { hasBotToken, TelegramUpdate } from "@/lib/telegram";
import { handleUpdate } from "@/lib/bot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!hasBotToken()) {
    return NextResponse.json({ ok: true, note: "TELEGRAM_BOT_TOKEN not configured" });
  }
  let update: TelegramUpdate;
  try {
    update = await req.json();
  } catch {
    return NextResponse.json({ ok: true });
  }
  if (!update || typeof update.update_id !== "number") {
    return NextResponse.json({ ok: true });
  }

  // Return 200 immediately; process in the background (avoids Vercel timeout).
  void handleUpdate(update).catch((err) => {
    console.error("[telegram] update handling failed:", err);
  });

  return NextResponse.json({ ok: true });
}
