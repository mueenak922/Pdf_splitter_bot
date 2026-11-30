"use client";

import { useState } from "react";
import { Bot, Check, Loader2, Link2, Webhook } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

interface BotInfo {
  ok: boolean;
  webhookUrl?: string;
  botUsername?: string | null;
  tmeLink?: string | null;
  error?: string;
}

export function DashboardActions() {
  const [loading, setLoading] = useState<null | "webhook" | "test">(null);
  const [webhookResult, setWebhookResult] = useState<BotInfo | null>(null);
  const [botInfo, setBotInfo] = useState<BotInfo | null>(null);

  async function setWebhook() {
    setLoading("webhook");
    try {
      const res = await fetch("/api/set-webhook", { method: "POST" });
      const data: BotInfo = await res.json();
      setWebhookResult(data);
      if (data.botUsername) setBotInfo(data);
    } catch (err) {
      setWebhookResult({ ok: false, error: String(err) });
    } finally {
      setLoading(null);
    }
  }

  async function testBot() {
    setLoading("test");
    try {
      const res = await fetch("/api/set-webhook");
      const data: BotInfo = await res.json();
      setBotInfo(data);
    } catch (err) {
      setBotInfo({ ok: false, error: String(err) });
    } finally {
      setLoading(null);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button onClick={setWebhook} disabled={loading !== null}>
        {loading === "webhook" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Webhook className="h-4 w-4" />}
        Set Webhook
      </Button>
      <Button variant="outline" onClick={testBot} disabled={loading !== null}>
        {loading === "test" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
        Test Bot
      </Button>

      {webhookResult && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {webhookResult.ok ? (
            <Badge className="bg-emerald-100 text-emerald-700 dark:bg-emerald-900 dark:text-emerald-300">
              <Check className="mr-1 h-3 w-3" /> Webhook set
            </Badge>
          ) : (
            <Badge variant="destructive">Failed: {webhookResult.error}</Badge>
          )}
          {webhookResult.webhookUrl && (
            <code className="rounded bg-muted px-2 py-0.5 text-xs">{webhookResult.webhookUrl}</code>
          )}
        </div>
      )}

      {botInfo?.tmeLink && (
        <a href={botInfo.tmeLink} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
          <Bot className="h-4 w-4" /> Open {botInfo.botUsername} on Telegram
        </a>
      )}
    </div>
  );
}
