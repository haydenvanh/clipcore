import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prisma } from "../lib/db.js";
import * as storage from "../lib/storage.js";
import {
  probe, downloadSource, remoteDuration, normalize, extractAudioChunk, extractAudioWav, thumbnail, renderClip,
} from "../lib/ffmpeg.js";
import {
  transcribeWithRetry, planChunks, mergeChunkResults, isTranscriptionConfigured, WHISPER_MODEL_ID,
} from "../lib/transcribe.js";
import { transcribeLocally, localTranscriptionProblem, LOCAL_MODEL_NAME } from "../lib/transcribe-local.js";
import { analyzeTranscript } from "../lib/analyze.js";
import { selectMomentsLocally } from "../lib/select-local.js";
import { filterByLooks } from "../lib/visual.js";
import { buildAss } from "../lib/captions.js";
import { PermanentError, classifyDownloadError } from "../lib/errors.js";
// Shared with the web app; plain JS with relative imports only.
import { MAX_VIDEO_SECONDS } from "../../src/lib/plans.js";
import { getUsage, formatDuration } from "../../src/lib/usage.js";
import { MIN_FREE_BYTES, deleteSourceIfDone } from "../lib/cleanup.js";

/**
 * The five pipeline steps, one exported function each.
 *
 * Each step is a separate Job so a failure retries only the work that failed —
 * a caption render that dies does not re-download and re-transcribe an hour of
 * audio. Every step is idempotent: a retry after a partial success overwrites
 * its own output rather than duplicating rows.
 */

/** Per-job scratch directory, always removed. */
async function withTempDir(prefix, fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
  try {
    return await fn(dir);
  } finally {
    // A leaked temp dir holding a 2 GB video fills the container's disk and
    // takes down every later job, so this must run on failure too.
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Refuse a video longer than the per-video limit or than the minutes the
 * user has left this month. A video already charged (a retry) passes.
 */
async function assertWithinPlan(video, seconds) {
  if (seconds > MAX_VIDEO_SECONDS) {
    throw new PermanentError(
      `This video is ${formatDuration(seconds)} long. Videos can be up to ${formatDuration(MAX_VIDEO_SECONDS)}.`
    );
  }
  if (await prisma.usage.findUnique({ where: { videoId: video.id } })) return;

  const user = await prisma.user.findUnique({ where: { id: video.userId }, select: { id: true, plan: true } });
  const { remainingSeconds } = await getUsage(prisma, user);
  if (remainingSeconds != null && seconds > remainingSeconds) {
    throw new PermanentError(
      `This video is ${formatDuration(seconds)} long, but you have ${formatDuration(remainingSeconds)} of video left this month. Upgrade your plan or try a shorter video.`
    );
  }
}

/**
 * Step 1 — get the source video and normalize it.
 *
 * Uploads are already in storage; links are fetched with yt-dlp. Either way
 * the output is one normalized MP4 with a known duration, which is what every
 * later step assumes.
 */
export async function extract({ videoId }) {
  const video = await prisma.video.findUnique({ where: { id: videoId } });
  if (!video) throw new Error(`Video ${videoId} not found`);

  await prisma.video.update({ where: { id: videoId }, data: { status: "EXTRACTING" } });

  // A download that fills the disk breaks every job at once; refuse up front.
  if ((await storage.freeBytes()) < MIN_FREE_BYTES) {
    console.error(JSON.stringify({ level: "error", message: "disk.low", videoId }));
    throw new PermanentError("ClipCore is out of processing space right now. Please try again in a little while.");
  }

  return withTempDir("extract", async (dir) => {
    const rawPath = path.join(dir, "raw.mp4");
    let fetchedTitle = null;

    if (video.source === "UPLOAD") {
      if (!video.storageKey || video.sourceDeletedAt) {
        throw new PermanentError("The uploaded file is no longer available. Please upload it again.");
      }
      await storage.download(video.storageKey, rawPath);
    } else {
      if (!video.sourceUrl) throw new PermanentError("This video has no source link.");
      try {
        // Check the length before downloading, so an over-limit video is
        // refused in seconds rather than after fetching gigabytes.
        const expected = await remoteDuration(video.sourceUrl);
        if (expected) await assertWithinPlan(video, expected);
        ({ title: fetchedTitle } = await downloadSource(video.sourceUrl, rawPath));
      } catch (error) {
        if (error?.permanent) throw error;
        throw classifyDownloadError(error);
      }
    }

    const rawInfo = await probe(rawPath);
    if (!rawInfo.hasAudio) {
      throw new PermanentError("This video has no audio track, so there is nothing to transcribe.");
    }
    await assertWithinPlan(video, rawInfo.durationSec);

    const normalizedPath = path.join(dir, "normalized.mp4");
    await normalize(rawPath, normalizedPath, rawInfo);
    const info = await probe(normalizedPath);

    const key = storage.keys.source(video.userId, video.id);
    await storage.upload(normalizedPath, key, "video/mp4");

    const thumbPath = path.join(dir, "thumb.jpg");
    await thumbnail(normalizedPath, thumbPath, { atSeconds: Math.min(3, info.durationSec / 2) });
    const thumbKey = storage.keys.sourceThumb(video.userId, video.id);
    await storage.upload(thumbPath, thumbKey, "image/jpeg");

    // Charge the minutes in the same transaction that marks the download
    // done. Upsert, so a retried extract never charges twice.
    const seconds = Math.round(info.durationSec);
    await prisma.$transaction([
      prisma.usage.upsert({
        where: { videoId },
        create: { userId: video.userId, videoId, seconds },
        update: {},
      }),
      prisma.video.update({
        where: { id: videoId },
        data: {
          storageKey: key,
          thumbnailKey: thumbKey,
          // Keep a title the user set; otherwise use the one YouTube reports.
          ...(video.title ? {} : fetchedTitle ? { title: fetchedTitle.slice(0, 200) } : {}),
          durationSec: Math.round(info.durationSec),
          sizeBytes: BigInt(Math.round(info.sizeBytes)),
          width: info.width,
          height: info.height,
          status: "TRANSCRIBING",
        },
      }),
    ]);

    // The raw upload has been converted into the source above; it isn't
    // needed again, and it's as big as the source.
    if (video.source === "UPLOAD" && video.storageKey && video.storageKey !== key) {
      await storage.remove(video.storageKey).catch(() => {});
    }

    return { videoId, durationSec: info.durationSec };
  });
}

/** The original is deleted once clips are made; a later step can't use it. */
function assertSourceAvailable(video) {
  if (video.sourceDeletedAt) {
    throw new PermanentError(
      "This video's original file has been removed to save space. Add the video again to make new clips."
    );
  }
}

/** Run async work over items with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

/**
 * Transcribe through the OpenAI Whisper API.
 *
 * The audio is sent in ten-minute slices rather than as one file: the Whisper
 * API rejects uploads over 25 MB, which an uncompressed track reaches at about
 * 13 minutes. The first slice runs alone to detect the language, and the rest
 * run three at a time with that language pinned, so a slice that happens to be
 * mostly music is not transcribed as the wrong language.
 */
async function transcribeWithApi(videoPath, durationSec, dir) {
  const chunks = planChunks(durationSec);

  const transcribeChunk = async (chunk, language) => {
    const audioPath = path.join(dir, `chunk-${String(chunk.index).padStart(3, "0")}.mp3`);
    await extractAudioChunk(videoPath, audioPath, chunk);
    const result = await transcribeWithRetry(audioPath, language ? { language } : {});
    await fs.promises.rm(audioPath, { force: true });
    return { startSec: chunk.startSec, result };
  };

  const [first, ...rest] = chunks;
  const firstResult = await transcribeChunk(first);
  const language = firstResult.result.language;
  const restResults = await mapLimit(rest, 3, (chunk) => transcribeChunk(chunk, language));

  return mergeChunkResults([firstResult, ...restResults]);
}

/** Transcribe on this machine with whisper.cpp, in one pass. */
async function transcribeOnDevice(videoPath, durationSec, dir) {
  const audioPath = path.join(dir, "audio.wav");
  await extractAudioWav(videoPath, audioPath);
  return transcribeLocally(audioPath, { durationSec });
}

/**
 * Step 2 — transcribe with word-level timings.
 *
 * Runs locally with whisper.cpp unless OPENAI_API_KEY is set, in which case
 * the hosted Whisper API is used instead.
 */
export async function transcribeStep({ videoId }) {
  const video = await prisma.video.findUnique({ where: { id: videoId } });
  if (!video?.storageKey) throw new Error(`Video ${videoId} has no source`);
  assertSourceAvailable(video);

  const useApi = isTranscriptionConfigured();
  if (!useApi) {
    // Fail with a message that names the fix before downloading anything.
    const problem = localTranscriptionProblem();
    if (problem) throw new PermanentError(problem);
  }

  await prisma.video.update({ where: { id: videoId }, data: { status: "TRANSCRIBING" } });

  return withTempDir("transcribe", async (dir) => {
    const videoPath = path.join(dir, "source.mp4");
    await storage.download(video.storageKey, videoPath);

    const durationSec = video.durationSec || (await probe(videoPath)).durationSec;
    const result = useApi
      ? await transcribeWithApi(videoPath, durationSec, dir)
      : await transcribeOnDevice(videoPath, durationSec, dir);
    const model = useApi ? WHISPER_MODEL_ID : LOCAL_MODEL_NAME;

    if (result.words.length === 0) {
      throw new PermanentError("No speech was detected in this video.");
    }

    const key = storage.keys.transcript(videoId);
    await storage.uploadText(JSON.stringify(result), key, "application/json");

    // upsert, not create: a retry after a partial success must not collide with
    // the unique constraint on videoId.
    await prisma.transcript.upsert({
      where: { videoId },
      create: {
        videoId,
        language: result.language,
        text: result.text.slice(0, 1_000_000),
        words: result.words,
        storageKey: key,
        model,
      },
      update: {
        language: result.language,
        text: result.text.slice(0, 1_000_000),
        words: result.words,
        storageKey: key,
        model,
      },
    });

    await prisma.video.update({ where: { id: videoId }, data: { status: "ANALYZING" } });

    return { videoId, wordCount: result.words.length, language: result.language, model };
  });
}

/**
 * Step 3 — find and score the moments worth clipping.
 *
 * With ANTHROPIC_API_KEY set, Claude reads the transcript and picks moments;
 * without it they are chosen locally from transcript signals alone.
 */
export async function analyze({ videoId, targetCount = 10 }) {
  const video = await prisma.video.findUnique({
    where: { id: videoId },
    include: { transcript: true },
  });
  if (!video?.transcript) throw new Error(`Video ${videoId} has no transcript`);

  await prisma.video.update({ where: { id: videoId }, data: { status: "ANALYZING" } });

  const words = Array.isArray(video.transcript.words) ? video.transcript.words : [];
  // Twice what's needed, so moments with nothing to look at can be replaced.
  const options = { videoDuration: video.durationSec ?? 0, targetCount: targetCount * 2 };
  let moments = process.env.ANTHROPIC_API_KEY
    ? await analyzeTranscript(words, options)
    : selectMomentsLocally(words, options);

  let rejectedForLooks = 0;
  if (moments.length > 0 && video.storageKey && !video.sourceDeletedAt) {
    try {
      await withTempDir("looks", async (dir) => {
        const sourcePath = path.join(dir, "source.mp4");
        await storage.download(video.storageKey, sourcePath);
        const result = await filterByLooks(sourcePath, moments, { dir, count: targetCount });
        moments = result.moments;
        rejectedForLooks = result.rejected;
      });
    } catch (error) {
      // Nice to have: never lose a video over it.
      console.error(JSON.stringify({ level: "warn", message: "looks.failed", videoId, error: error.message }));
    }
  }
  moments = moments.slice(0, targetCount);

  if (moments.length === 0) {
    throw new PermanentError("No clip-worthy moments were found in this video.");
  }

  // Replace rather than append, so a retry does not duplicate clips.
  await prisma.clip.deleteMany({ where: { videoId } });

  const clips = await prisma.$transaction(
    moments.map((moment, index) =>
      prisma.clip.create({
        data: {
          videoId,
          userId: video.userId,
          startSec: moment.startSec,
          endSec: moment.endSec,
          title: moment.title,
          summary: moment.summary,
          hook: moment.hook,
          reasoning: moment.reasoning,
          viralScore: moment.viralScore,
          clipScore: moment.clipScore,
          confidence: moment.confidence,
          signals: moment.signals,
          order: index,
          status: "PENDING",
        },
      })
    )
  );

  await prisma.video.update({ where: { id: videoId }, data: { status: "RENDERING" } });

  return { videoId, clipIds: clips.map((c) => c.id), rejectedForLooks };
}

/** Step 4+5 — cut, reframe, and burn captions for one render. */
export async function render({ renderId }) {
  const renderRow = await prisma.render.findUnique({
    where: { id: renderId },
    include: { clip: { include: { video: { include: { transcript: true } } } } },
  });
  if (!renderRow) throw new Error(`Render ${renderId} not found`);

  const { clip } = renderRow;
  const { video } = clip;
  if (!video.storageKey) throw new Error("Source video is not available");
  assertSourceAvailable(video);

  await prisma.render.update({ where: { id: renderId }, data: { status: "RENDERING" } });
  await prisma.clip.update({ where: { id: clip.id }, data: { status: "RENDERING" } });

  return withTempDir("render", async (dir) => {
    const sourcePath = path.join(dir, "source.mp4");
    await storage.download(video.storageKey, sourcePath);

    let subtitlePath = null;
    let captionKey = null;

    if (renderRow.captionStyle !== "NONE" && video.transcript) {
      const words = Array.isArray(video.transcript.words) ? video.transcript.words : [];
      const ass = buildAss(words, {
        style: renderRow.captionStyle,
        aspectRatio: renderRow.aspectRatio,
        clipStart: clip.startSec,
        clipEnd: clip.endSec,
      });

      subtitlePath = path.join(dir, "captions.ass");
      await fs.promises.writeFile(subtitlePath, ass, "utf8");

      captionKey = storage.keys.captions(clip.id, renderRow.captionLang);
      await storage.uploadText(ass, captionKey, "text/plain");
    }

    const outputPath = path.join(dir, "clip.mp4");
    await renderClip({
      inputPath: sourcePath,
      outputPath,
      startSec: clip.startSec,
      endSec: clip.endSec,
      aspectRatio: renderRow.aspectRatio,
      subtitlePath,
    });

    const info = await probe(outputPath);
    const key = storage.keys.clip(renderRow.userId, clip.id, renderId);
    const { size } = await storage.upload(outputPath, key, "video/mp4");

    const thumbPath = path.join(dir, "thumb.jpg");
    await thumbnail(outputPath, thumbPath, { atSeconds: Math.min(1, info.durationSec / 2) });
    const thumbKey = storage.keys.clipThumb(renderRow.userId, clip.id, renderId);
    await storage.upload(thumbPath, thumbKey, "image/jpeg");

    await prisma.render.update({
      where: { id: renderId },
      data: {
        storageKey: key,
        thumbnailKey: thumbKey,
        captionKey,
        width: info.width,
        height: info.height,
        sizeBytes: BigInt(size),
        status: "COMPLETED",
        completedAt: new Date(),
      },
    });

    await prisma.clip.update({ where: { id: clip.id }, data: { status: "COMPLETED" } });

    // The video is done when nothing is left rendering.
    const outstanding = await prisma.render.count({
      where: { clip: { videoId: video.id }, status: { in: ["PENDING", "RENDERING"] } },
    });
    if (outstanding === 0) {
      await prisma.video.update({
        where: { id: video.id },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      // Every clip made: the original isn't needed any more. If some failed
      // it's kept, so Retry still works, and swept after a week.
      await deleteSourceIfDone(prisma, video.id).catch((error) =>
        console.error(JSON.stringify({ level: "error", message: "cleanup.failed", videoId: video.id, error: error.message }))
      );
    }

    return { renderId, key, sizeBytes: size };
  });
}
