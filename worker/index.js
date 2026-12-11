import "./lib/env.js";
import { randomUUID } from "node:crypto";
import { prisma, disconnect } from "./lib/db.js";
import { extract, transcribeStep, analyze, render } from "./steps/pipeline.js";
import { sweepOldSources } from "./lib/cleanup.js";
import { lastSignal, shouldPoll, ACTIVE_WINDOW_MS } from "./lib/wake.js";

/**
 * The worker loop.
 *
 * Claims jobs from the Postgres queue with FOR UPDATE SKIP LOCKED, runs the
 * matching step, and chains the next stage. Runs as its own process alongside
 * the web app (`npm run dev` starts both) because a transcode can run for many
 * minutes and should not live inside a request.
 */

const WORKER_ID = `worker-${randomUUID().slice(0, 8)}`;
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY || 2);
const POLL_INTERVAL_MS = Number(process.env.WORKER_POLL_MS || 2000);
const REAP_INTERVAL_MS = 60_000;
/** Delete originals past the retry window, so the disk doesn't fill. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// A running job refreshes its lock every HEARTBEAT_MS, so a lock older than
// LOCK_TIMEOUT_MS means the worker holding it died — however long the job
// itself takes (transcribing a long video locally can run for many minutes).
const HEARTBEAT_MS = 30_000;
const LOCK_TIMEOUT_MS = 3 * 60 * 1000;
const BACKOFF_SECONDS = [30, 120, 600];

let running = true;
let inFlight = 0;
// Idle state: while nothing is happening the worker leaves the database alone
// (see lib/wake.js). Starts active, so jobs left by a previous run are found.
let lastActivity = Date.now();
let lastPoll = 0;
let nextJobAt = null;
let lastReap = 0;
let lastSweep = 0;

function log(level, message, fields = {}) {
  // One JSON object per line: greppable locally, and parsed as structured
  // fields by every log platform without a custom parser.
  console[level === "error" ? "error" : "log"](
    JSON.stringify({ ts: new Date().toISOString(), level, worker: WORKER_ID, message, ...fields })
  );
}

/** Claim runnable jobs. One statement, so two workers cannot take the same row. */
async function claim(limit) {
  return prisma.$queryRaw`
    UPDATE "Job" AS j
       SET status = 'RUNNING',
           "lockedAt" = NOW(),
           "lockedBy" = ${WORKER_ID},
           attempts = j.attempts + 1,
           "updatedAt" = NOW()
     WHERE j.id IN (
       SELECT c.id FROM "Job" AS c
        WHERE c.status = 'QUEUED' AND c."runAfter" <= NOW()
        ORDER BY c.priority DESC, c."runAfter" ASC
        LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
     )
    RETURNING j.id, j.type, j.payload, j.attempts, j."maxAttempts", j."refType", j."refId", j.priority
  `;
}

/**
 * Run one job and queue whatever comes next.
 *
 * Each stage enqueues its successor rather than one long function, so a
 * caption render that fails retries only the render — it does not re-download
 * and re-transcribe an hour of audio.
 */
async function execute(job) {
  const started = Date.now();
  log("info", "job.start", { jobId: job.id, type: job.type, attempt: job.attempts });

  switch (job.type) {
    case "extract": {
      const result = await extract(job.payload);
      await enqueue("transcribe", { videoId: result.videoId }, "video", result.videoId, job.priority);
      return result;
    }

    case "transcribe": {
      const result = await transcribeStep(job.payload);
      await enqueue("analyze", { videoId: result.videoId }, "video", result.videoId, job.priority);
      return result;
    }

    case "analyze": {
      const result = await analyze(job.payload);
      // Fan out: one render job per clip, so they can run in parallel and fail
      // independently.
      for (const clipId of result.clipIds) {
        const renderRow = await createDefaultRender(clipId);
        await enqueue("render", { renderId: renderRow.id }, "render", renderRow.id, job.priority);
      }
      return result;
    }

    case "render":
      return render(job.payload);

    default:
      throw new Error(`Unknown job type: ${job.type}`);
  }
}

/** The default export every clip gets: vertical, karaoke captions. */
async function createDefaultRender(clipId) {
  const clip = await prisma.clip.findUnique({ where: { id: clipId } });
  return prisma.render.upsert({
    where: {
      clipId_aspectRatio_preset_captionStyle_captionLang: {
        clipId,
        aspectRatio: "RATIO_9_16",
        preset: "TIKTOK",
        captionStyle: "KARAOKE",
        captionLang: "en",
      },
    },
    create: {
      clipId,
      userId: clip.userId,
      aspectRatio: "RATIO_9_16",
      preset: "TIKTOK",
      captionStyle: "KARAOKE",
      captionLang: "en",
      status: "PENDING",
    },
    update: {},
  });
}

/** Queue the next stage. It inherits the job's priority, so a paid plan stays ahead throughout. */
async function enqueue(type, payload, refType, refId, priority = 0) {
  return prisma.job.create({
    data: { type, payload, refType, refId, priority, status: "QUEUED", runAfter: new Date() },
  });
}

async function complete(jobId) {
  await prisma.job.update({
    where: { id: jobId },
    data: { status: "SUCCEEDED", completedAt: new Date(), lockedAt: null, lockedBy: null, lastError: null },
  });
}

/** Re-queue with backoff, or dead-letter once attempts are exhausted. */
async function fail(job, error) {
  const message = String(error?.message ?? error).slice(0, 2000);
  // Permanent errors (missing key, private video, no speech) skip the retries:
  // three attempts over several minutes would only delay the same message.
  const exhausted = job.attempts >= job.maxAttempts || error?.permanent === true;

  if (exhausted) {
    await prisma.job.update({
      where: { id: job.id },
      data: { status: "FAILED", lastError: message, completedAt: new Date(), lockedAt: null, lockedBy: null },
    });
    await markSubjectFailed(job, message);
    log("error", "job.dead", { jobId: job.id, type: job.type, error: message });
    return;
  }

  const delay = BACKOFF_SECONDS[Math.min(job.attempts - 1, BACKOFF_SECONDS.length - 1)];
  await prisma.job.update({
    where: { id: job.id },
    data: {
      status: "QUEUED",
      lastError: message,
      runAfter: new Date(Date.now() + delay * 1000),
      lockedAt: null,
      lockedBy: null,
    },
  });
  log("warn", "job.retry", { jobId: job.id, type: job.type, inSeconds: delay, error: message });
}

/**
 * Surface a dead job in the UI.
 *
 * A job that quietly disappears from the queue while the UI spins forever is
 * worse than an error message.
 */
async function markSubjectFailed(job, message) {
  try {
    if (job.refType === "video" && job.refId) {
      const video = await prisma.video.findUnique({ where: { id: job.refId } });
      if (video && video.status !== "FAILED") {
        await prisma.video.update({
          where: { id: job.refId },
          data: { status: "FAILED", error: message },
        });
      }
    } else if (job.refType === "render" && job.refId) {
      const failed = await prisma.render.update({
        where: { id: job.refId },
        data: { status: "FAILED", error: message },
        include: { clip: { select: { videoId: true } } },
      });
      await prisma.clip.update({ where: { id: failed.clipId }, data: { status: "FAILED" } });
      // One failed render must not leave the whole video "Rendering" forever:
      // once nothing is still pending, the video is finished either way.
      await finishVideoIfSettled(failed.clip.videoId);
    }
  } catch (error) {
    log("error", "job.cleanup_failed", { jobId: job.id, error: error.message });
  }
}

/**
 * Mark a video COMPLETED once none of its renders are still pending — or
 * FAILED if every one of them failed.
 */
async function finishVideoIfSettled(videoId) {
  const renders = await prisma.render.findMany({
    where: { clip: { videoId } },
    select: { status: true },
  });
  if (renders.length === 0) return;
  if (renders.some((r) => r.status === "PENDING" || r.status === "RENDERING")) return;

  const anySucceeded = renders.some((r) => r.status === "COMPLETED");
  await prisma.video.update({
    where: { id: videoId },
    data: anySucceeded
      ? { status: "COMPLETED", completedAt: new Date() }
      : { status: "FAILED", error: "Every clip failed to render." },
  });
}

/** Return jobs held by a worker that died mid-flight. */
async function reapStale() {
  const cutoff = new Date(Date.now() - LOCK_TIMEOUT_MS);
  const rows = await prisma.$queryRaw`
    UPDATE "Job"
       SET status = CASE WHEN attempts >= "maxAttempts" THEN 'FAILED'::"JobStatus" ELSE 'QUEUED'::"JobStatus" END,
           "lockedAt" = NULL, "lockedBy" = NULL,
           "lastError" = 'Worker stopped responding',
           "runAfter" = NOW(), "updatedAt" = NOW()
     WHERE status = 'RUNNING' AND "lockedAt" < ${cutoff}
    RETURNING id
  `;
  if (rows.length > 0) log("warn", "jobs.reaped", { count: rows.length });
}

async function tick() {
  const capacity = CONCURRENCY - inFlight;
  if (capacity <= 0) return 0;

  const jobs = await claim(capacity);

  for (const job of jobs) {
    inFlight++;
    const heartbeat = setInterval(() => {
      prisma.job
        .updateMany({ where: { id: job.id, status: "RUNNING", lockedBy: WORKER_ID }, data: { lockedAt: new Date() } })
        .catch((e) => log("warn", "job.heartbeat_failed", { jobId: job.id, error: e.message }));
    }, HEARTBEAT_MS);

    execute(job)
      .then(async (result) => {
        await complete(job.id);
        log("info", "job.done", { jobId: job.id, type: job.type, ...result });
      })
      .catch((error) => fail(job, error))
      .finally(() => {
        clearInterval(heartbeat);
        inFlight--;
        // The next stage was just queued; stay awake to pick it up.
        lastActivity = Date.now();
      });
  }
  return jobs.length;
}

/** One pass of the loop: query the database only when there's a reason to. */
async function step() {
  const now = Date.now();
  lastActivity = Math.max(lastActivity, lastSignal());
  if (!shouldPoll({ now, lastActivity, lastPoll, inFlight, nextJobAt })) return;

  lastPoll = now;
  nextJobAt = null;
  if ((await tick()) > 0) lastActivity = Date.now();

  if (now - lastReap >= REAP_INTERVAL_MS) {
    lastReap = now;
    await reapStale();
  }
  if (now - lastSweep >= SWEEP_INTERVAL_MS) {
    lastSweep = now;
    const deleted = await sweepOldSources(prisma);
    if (deleted) log("info", "cleanup.swept", { deleted });
  }

  // About to go idle: remember when the next delayed retry is due.
  if (inFlight === 0 && Date.now() - lastActivity >= ACTIVE_WINDOW_MS - 2 * POLL_INTERVAL_MS) {
    const next = await prisma.job.findFirst({
      where: { status: "QUEUED" },
      orderBy: { runAfter: "asc" },
      select: { runAfter: true },
    });
    nextJobAt = next ? next.runAfter.getTime() : null;
  }
}

async function main() {
  log("info", "worker.start", { concurrency: CONCURRENCY });

  const shutdown = async (signal) => {
    if (!running) return;
    running = false;
    log("info", "worker.shutdown", { signal, inFlight });

    // Let in-flight jobs finish rather than orphaning them for the reaper.
    const deadline = Date.now() + 30_000;
    while (inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    await disconnect();
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  while (running) {
    try {
      await step();
    } catch (error) {
      log("error", "tick.failed", { error: error.message });
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

main().catch((error) => {
  log("error", "worker.fatal", { error: error.message, stack: error.stack });
  process.exit(1);
});
