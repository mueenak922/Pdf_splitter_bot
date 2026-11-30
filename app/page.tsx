import { FileText, Library, Layers, Users, BookOpen, ArrowRight, Upload } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { DashboardActions } from "@/components/dashboard-actions";
import { supabaseAdmin, JobRow } from "@/lib/supabase";

export const dynamic = "force-dynamic";

const STATUS_STYLES: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  waiting_preview: { label: "Waiting preview", variant: "secondary" },
  processing: { label: "Processing", variant: "outline" },
  done: { label: "Done", variant: "default" },
  failed: { label: "Failed", variant: "destructive" },
};

async function getStats() {
  const [pdfs, epubs, chapters, jobs] = await Promise.all([
    supabaseAdmin.from("jobs").select("id").eq("file_type", "pdf"),
    supabaseAdmin.from("jobs").select("id").eq("file_type", "epub"),
    supabaseAdmin.from("chapters").select("id"),
    supabaseAdmin.from("jobs").select("telegram_user_id"),
  ]);
  const users = new Set(
    (jobs.data ?? []).map((j) => j.telegram_user_id).filter(Boolean) as string[]
  );
  return {
    pdfs: (pdfs.data ?? []).length,
    epubs: (epubs.data ?? []).length,
    chapters: (chapters.data ?? []).length,
    users: users.size,
  };
}

async function getRecentJobs(): Promise<JobRow[]> {
  const { data } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(10);
  return (data ?? []) as JobRow[];
}

const steps = [
  {
    icon: Upload,
    title: "Send a file",
    description: "Send any PDF or EPUB book to the Telegram bot and pick a split mode: Chapter, Lesson, Every 50 Pages or Auto.",
  },
  {
    icon: BookOpen,
    title: "Preview chapters",
    description: "The bot detects chapter boundaries with AI (Groq) and shows the full chapter list for your approval — nothing is split yet.",
  },
  {
    icon: ArrowRight,
    title: "Split & download",
    description: "Approve the split, then download the whole book as a ZIP, chapter by chapter, or rename / merge / summarize chapters.",
  },
];

export default async function Home() {
  const [stats, jobs] = await Promise.all([getStats(), getRecentJobs()]);

  const statCards = [
    { icon: FileText, label: "Total PDFs", value: stats.pdfs },
    { icon: Library, label: "Total EPUBs", value: stats.epubs },
    { icon: Layers, label: "Chapters split", value: stats.chapters },
    { icon: Users, label: "Telegram users", value: stats.users },
  ];

  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 to-slate-100 dark:from-slate-950 dark:to-slate-900">
      <div className="container py-12 md:py-20">
        {/* Hero */}
        <div className="mx-auto max-w-3xl text-center">
          <Badge variant="secondary" className="mb-4">
            Telegram Bot · Next.js · Supabase · Groq
          </Badge>
          <h1 className="text-4xl font-bold tracking-tight md:text-6xl">
            Chapter Splitter Bot
          </h1>
          <p className="mt-5 text-lg text-muted-foreground">
            Send a PDF or EPUB to your Telegram bot and get it split into clean chapters —
            detected by AI, previewed before splitting, and delivered as ZIP or individual files.
          </p>
          <div className="mt-8">
            <DashboardActions />
          </div>
        </div>

        {/* Steps */}
        <div className="mx-auto mt-16 grid max-w-4xl gap-6 md:grid-cols-3">
          {steps.map((s, i) => (
            <Card key={s.title} className="relative">
              <CardHeader>
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
                  <s.icon className="h-5 w-5" />
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <span className="text-sm font-semibold text-muted-foreground">Step {i + 1}</span>
                </div>
                <CardTitle className="text-lg">{s.title}</CardTitle>
                <CardDescription className="text-sm">{s.description}</CardDescription>
              </CardHeader>
            </Card>
          ))}
        </div>

        {/* Stats */}
        <div className="mx-auto mt-16 grid max-w-4xl grid-cols-2 gap-4 md:grid-cols-4">
          {statCards.map((s) => (
            <Card key={s.label}>
              <CardContent className="flex flex-col items-center gap-2 p-6">
                <s.icon className="h-6 w-6 text-primary" />
                <div className="text-3xl font-bold">{s.value}</div>
                <div className="text-sm text-muted-foreground">{s.label}</div>
              </CardContent>
            </Card>
          ))}
        </div>

        {/* Recent jobs */}
        <div className="mx-auto mt-16 max-w-4xl">
          <Card>
            <CardHeader>
              <CardTitle>Recent jobs</CardTitle>
              <CardDescription>Latest books processed by the bot.</CardDescription>
            </CardHeader>
            <CardContent>
              {jobs.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  No jobs yet — send a PDF or EPUB to the bot to see it here.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>File</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Pages</TableHead>
                      <TableHead>Mode</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Created</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {jobs.map((j) => {
                      const st = STATUS_STYLES[j.status ?? ""] ?? { label: j.status ?? "-", variant: "outline" as const };
                      return (
                        <TableRow key={j.id}>
                          <TableCell className="font-medium max-w-[180px] truncate">
                            {j.original_filename ?? "—"}
                          </TableCell>
                          <TableCell className="uppercase text-xs">{j.file_type ?? "—"}</TableCell>
                          <TableCell>{j.total_pages ?? "—"}</TableCell>
                          <TableCell className="text-xs">{j.split_mode ?? "—"}</TableCell>
                          <TableCell>
                            <Badge variant={st.variant}>{st.label}</Badge>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {j.created_at ? new Date(j.created_at).toLocaleString() : "—"}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </div>

        <footer className="mx-auto mt-16 max-w-4xl text-center text-sm text-muted-foreground">
          Chapter Splitter Bot — webhook-only Telegram bot with background processing,
          Supabase storage and Groq-powered chapter detection & summaries.
        </footer>
      </div>
    </div>
  );
}
