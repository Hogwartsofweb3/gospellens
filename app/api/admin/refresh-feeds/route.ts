export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { runRssIngestion } from "@/lib/ingestion/rss-ingester";
import { runYouTubeIngestion } from "@/lib/ingestion/youtube-ingester";
import { invalidateCacheKeys, setCachedData } from "@/lib/redis/client";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

async function handleRefreshFeeds(req: Request) {
  const startedAt = Date.now();
  try {
    const authHeader = req.headers.get("authorization")?.trim();
    const cronSecret = process.env.CRON_SECRET?.trim();
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

    const isCronSecret = Boolean(cronSecret && authHeader === `Bearer ${cronSecret}`);
    const isServiceRole = Boolean(serviceRoleKey && authHeader === `Bearer ${serviceRoleKey}`);

    // Vercel strips external x-vercel-* headers and sets x-vercel-cron: "1" on scheduled cron runs
    const vercelCronHeader = req.headers.get("x-vercel-cron");
    const isVercelCronHeader = vercelCronHeader === "1" || vercelCronHeader === "true";
    const isDev = process.env.NODE_ENV === "development";

    if (!isDev && !isCronSecret && !isServiceRole && !isVercelCronHeader) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const fullSync = searchParams.get("full") === "true";
    const deadlineMs = startedAt + 48000; // Leave 12s buffer inside Vercel Hobby's 60s maxDuration

    console.log(`CRON/API Triggered: Refreshing Feeds (${req.method}, fullSync=${fullSync})`);

    // Guaranteed lightweight Supabase query so DB activity is always recorded even if feeds are empty
    await supabase.from("ministries").select("id").limit(1);

    // Run incremental RSS + YouTube ingestions concurrently within time budget
    const [rssStats, youtubeStats] = await Promise.all([
      runRssIngestion({ fullSync, deadlineMs }),
      runYouTubeIngestion({ fullSync, deadlineMs }),
    ]);

    // Write heartbeat to Upstash Redis (prevents Redis inactivity archiving) & refresh cached views
    const ranAt = new Date().toISOString();
    await setCachedData("system:last_cron_heartbeat", { ranAt, rssStats, youtubeStats }, 86400 * 7);
    await invalidateCacheKeys("content:*");
    await invalidateCacheKeys("ministries*");

    return NextResponse.json({
      success: true,
      method: req.method,
      fullSync,
      durationMs: Date.now() - startedAt,
      ranAt,
      rssStats,
      youtubeStats,
    });
  } catch (error: any) {
    console.error("Error in refresh-feeds handler:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function GET(req: Request) {
  return handleRefreshFeeds(req);
}

export async function POST(req: Request) {
  return handleRefreshFeeds(req);
}
