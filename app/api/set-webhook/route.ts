/**
 * Sets the Telegram webhook to https://<vercel-domain>/api/telegram
 * and returns bot info (username for the t.me test link).
 */

import { NextRequest, NextResponse } from "next/server";
import { getMe, hasBotToken, setWebhook } from "@/lib/telegram";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!hasBotToken()) {
    return NextResponse.json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not configured" }, { status: 500 });
  }
  try {
    const host = req.headers.get("host") ?? "";
    const protocol = req.headers.get("x-forwarded-proto") ?? "https";
    const webhookUrl = `${protocol}://${host}/api/telegram`;

    const [webhookOk, me] = await Promise.all([setWebhook(webhookUrl), getMe()]);

    return NextResponse.json({
      ok: webhookOk,
      webhookUrl,
      botUsername: me?.username ?? null,
      tmeLink: me?.username ? `https://t.me/${me.username}` : null,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: String(err) }, { status: 500 });
  }
}

/** GET: return bot info without changing the webhook (used by the Test Bot button). */
export async function GET() {
  if (!hasBotToken()) {
    return NextResponse.json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not configured" }, { status: 500 });
  }
  try {
    const me = await getMe();
    return NextResponse.json({
      ok: true,
      botUsername: me?.username ?? null,
      tmeLink: me?.username ? `https://t.me/${me.username}` : null,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: String(err) }, { status: 500 });
  }
}
