import { google } from "googleapis";
import { createClient } from "@supabase/supabase-js";
import sanitizeHtml from "sanitize-html";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const youtube = google.youtube({
  version: "v3",
  auth: process.env.YOUTUBE_API_KEY,
});

// Helper for auto-tagging (shared logic)
function autoTagContent(title: string, description: string, baseTags: string[]): string[] {
  const text = `${title} ${description}`.toLowerCase();
  const tags = new Set(baseTags);

  if (text.includes("sermon") || text.includes("preaching")) tags.add("Sermons");
  if (text.includes("prayer") || text.includes("intercession")) tags.add("Prayer");
  if (text.match(/family|marriage|parenting/)) tags.add("Family & Marriage");
  if (text.match(/youth|teen|young/)) tags.add("Youth & Teens");
  if (text.match(/bible|scripture|gospel/)) tags.add("Bible Study");
  if (text.match(/worship|praise|hymn/)) tags.add("Worship");
  if (text.match(/heal|miracle/)) tags.add("Healing & Miracles");
  if (text.match(/prophecy|prophetic/)) tags.add("Prophecy");
  if (text.match(/evangel|mission/)) tags.add("Evangelism");
  if (text.match(/leader|pastor|church/)) tags.add("Leadership");
  if (text.match(/women|sister|mother/)) tags.add("Women of Faith");

  return Array.from(tags);
}

// Convert ISO 8601 duration (e.g. PT1H2M10S) to seconds
function parseIsoDuration(duration: string): number {
  const match = duration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return 0;
  const hours = parseInt(match[1] || "0", 10);
  const minutes = parseInt(match[2] || "0", 10);
  const seconds = parseInt(match[3] || "0", 10);
  return hours * 3600 + minutes * 60 + seconds;
}

export interface YouTubeIngestionOptions {
  fullSync?: boolean;
  deadlineMs?: number;
}

export async function runYouTubeIngestion(options: YouTubeIngestionOptions = {}) {
  const { fullSync = false, deadlineMs = Date.now() + 45000 } = options;
  console.log(`Starting YouTube Ingestion (fullSync=${fullSync})...`);

  if (!process.env.YOUTUBE_API_KEY) {
    console.error("Missing YOUTUBE_API_KEY");
    return { fetched: 0, inserted: 0, skipped: 0, errors: 0 };
  }

  // Fetch all ministries with YouTube channels configured
  const { data: ministries, error } = await supabase
    .from("ministries")
    .select("*")
    .not("youtube_channel_id", "is", null);

  if (error || !ministries) {
    console.error("Failed to fetch ministries:", error);
    return { fetched: 0, inserted: 0, skipped: 0, errors: 1 };
  }

  const stats = { fetched: 0, inserted: 0, skipped: 0, errors: 0 };
  const maxPages = fullSync ? 12 : 1;
  const pageSize = fullSync ? 50 : 25;

  for (const ministry of ministries) {
    if (!ministry.youtube_channel_id) continue;
    if (Date.now() > deadlineMs) {
      console.warn("[YouTube Ingestion] Reached time budget, stopping cleanly.");
      break;
    }

    try {
      console.log(`Fetching videos for ${ministry.name}...`);

      // Load already-ingested YouTube URLs for this ministry so incremental runs skip old videos
      const existingUrls = new Set<string>();
      if (!fullSync) {
        const { data: existingRows } = await supabase
          .from("content")
          .select("source_url")
          .eq("ministry_id", ministry.id);
        for (const row of existingRows || []) {
          if (row.source_url) existingUrls.add(row.source_url);
        }
      }

      // 1. Get the Uploads Playlist ID for the channel
      const channelRes = await youtube.channels.list({
        part: ["contentDetails"],
        id: [ministry.youtube_channel_id],
      });

      const uploadsPlaylistId = channelRes.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;

      if (!uploadsPlaylistId) {
        console.error(`Could not find uploads playlist for ${ministry.name}`);
        stats.errors++;
        continue;
      }

      // 2. Fetch latest uploads (1 page on incremental cron, up to 12 pages on fullSync)
      const allVideoItems: any[] = [];
      let nextPageToken: string | undefined = undefined;

      for (let page = 0; page < maxPages; page++) {
        const params: {
          part: string[];
          playlistId: string;
          maxResults: number;
          pageToken?: string;
        } = {
          part: ["snippet"],
          playlistId: uploadsPlaylistId,
          maxResults: pageSize,
        };
        if (nextPageToken) params.pageToken = nextPageToken;

        const playlistRes = await youtube.playlistItems.list(params);

        if (playlistRes.data.items) {
          allVideoItems.push(...playlistRes.data.items);
        }

        nextPageToken = playlistRes.data.nextPageToken || undefined;
        if (!nextPageToken) break;
      }

      stats.fetched += allVideoItems.length;

      // Filter down to only new items on incremental sync
      const candidateItems = allVideoItems.filter((item) => {
        const videoId = item.snippet?.resourceId?.videoId;
        if (!videoId || !item.snippet?.title) {
          stats.skipped++;
          return false;
        }
        const sourceUrl = `https://youtube.com/watch?v=${videoId}`;
        if (!fullSync && existingUrls.has(sourceUrl)) {
          stats.skipped++;
          return false;
        }
        return true;
      });

      // Fetch durations only for candidate (new) videos to save time & YouTube API quota
      const videoIds = candidateItems
        .map((item) => item.snippet?.resourceId?.videoId)
        .filter(Boolean) as string[];

      const videoDurations: Record<string, number> = {};
      if (videoIds.length > 0) {
        for (let i = 0; i < videoIds.length; i += 50) {
          const batchIds = videoIds.slice(i, i + 50);
          const videosRes = await youtube.videos.list({
            part: ["contentDetails"],
            id: batchIds,
          });

          videosRes.data.items?.forEach((video) => {
            if (video.id && video.contentDetails?.duration) {
              videoDurations[video.id] = parseIsoDuration(video.contentDetails.duration);
            }
          });
        }
      }

      // 3. Batch upsert new videos
      const payloadsToUpsert = candidateItems.map((item) => {
        const snippet = item.snippet;
        const videoId = snippet.resourceId.videoId as string;
        const sourceUrl = `https://youtube.com/watch?v=${videoId}`;
        const contentType = ministry.display_as === "podcast" ? "podcast" : "video";

        const topicTags = autoTagContent(
          snippet.title,
          snippet.description || "",
          ministry.topic_tags || []
        );

        const cleanDescription = snippet.description
          ? sanitizeHtml(snippet.description, { allowedTags: [], allowedAttributes: {} })
          : null;

        const thumbnail = snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url || null;

        return {
          ministry_id: ministry.id,
          title: snippet.title,
          description: cleanDescription,
          content_type: contentType,
          source_url: sourceUrl,
          thumbnail_url: thumbnail,
          duration_seconds: videoDurations[videoId] || null,
          published_at: snippet.publishedAt || new Date().toISOString(),
          topic_tags: topicTags,
        };
      });

      if (payloadsToUpsert.length > 0) {
        const { error: upsertError } = await supabase
          .from("content")
          .upsert(payloadsToUpsert, { onConflict: "source_url", ignoreDuplicates: false });

        if (upsertError) {
          console.error(`Failed to batch upsert YouTube videos for ${ministry.name}:`, upsertError);
          stats.errors += payloadsToUpsert.length;
        } else {
          stats.inserted += payloadsToUpsert.length;
        }
      }

      // Always update last_ingested_at so Supabase records active DB writes on every daily cron
      await supabase
        .from("ministries")
        .update({
          last_ingested_at: new Date().toISOString(),
          ingestion_error_count: 0,
        })
        .eq("id", ministry.id);
    } catch (err) {
      console.error(`Error processing YouTube channel for ${ministry.name}:`, err);
      stats.errors++;
      await supabase.rpc("increment_ingestion_error", { min_id: ministry.id });
    }
  }

  console.log("YouTube Ingestion complete:", stats);
  return stats;
}
