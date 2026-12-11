import fs from "node:fs";
import path from "node:path";
import { run } from "./ffmpeg.js";
import { FFMPEG } from "./binaries.js";

/**
 * Look at a moment before clipping it.
 *
 * Moments are chosen from the transcript, which can't see that the speaker's
 * best line plays over a blank slide. Frames are checked as the viewer will
 * see them — centre-cropped to 9:16 — since a slide whose content sits at the
 * edges is a white rectangle once cropped.
 */

const W = 36;
const H = 64;
const FPS = 2;
/** The seconds that decide whether someone keeps watching. */
const OPENING_SEC = 3;

/** Is this greyscale frame essentially empty (blank slide, black, fade)? */
export function isBlank(frame) {
  let sum = 0;
  for (const v of frame) sum += v;
  const mean = sum / frame.length;
  let variance = 0;
  // How much of the frame is the background: within a few shades of the most
  // common brightness. A slide with one line of text is still mostly nothing.
  const bins = new Array(16).fill(0);
  for (const v of frame) {
    variance += (v - mean) ** 2;
    bins[v >> 4]++;
  }
  const std = Math.sqrt(variance / frame.length);
  let flat = 0;
  for (let i = 0; i < 15; i++) flat = Math.max(flat, (bins[i] + bins[i + 1]) / frame.length);
  return std < 10 || (mean < 18 && std < 16) || (mean > 200 && flat > 0.85);
}

/** Average change per pixel between two frames. */
function difference(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/** Judge a run of frames sampled at FPS. */
export function judgeFrames(frames) {
  if (frames.length === 0) return { blankOpening: 0, blank: 0, frozen: 0 };
  const blanks = frames.map(isBlank);
  const share = (list) => list.filter(Boolean).length / list.length;
  const still = frames.slice(1).map((f, i) => difference(f, frames[i]) < 0.6);
  return {
    blankOpening: share(blanks.slice(0, OPENING_SEC * FPS)),
    blank: share(blanks),
    frozen: still.length ? share(still) : 0,
  };
}

export async function sample(videoPath, startSec, durationSec, dir) {
  const out = path.join(dir, `frames-${Math.round(startSec * 1000)}.gray`);
  await run(FFMPEG, [
    "-y", "-ss", String(startSec), "-i", videoPath, "-t", String(durationSec), "-an",
    "-vf", `fps=${FPS},crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',scale=${W}:${H},format=gray`,
    "-f", "rawvideo", out,
  ]);
  const data = await fs.promises.readFile(out);
  await fs.promises.rm(out, { force: true });
  const size = W * H;
  return Array.from({ length: Math.floor(data.length / size) }, (_, i) => data.subarray(i * size, (i + 1) * size));
}

/** Split moments into watchable ones and ones with nothing to look at. */
export function rankByLooks(moments) {
  const good = [];
  const bad = [];
  for (const { looks, ...m } of moments) {
    if (looks.blankOpening >= 0.3 || looks.blank >= 0.4) bad.push(m);
    else good.push({ ...m, viralScore: looks.frozen > 0.6 ? Math.round(m.viralScore * 8) / 10 : m.viralScore });
  }
  good.sort((a, b) => b.viralScore - a.viralScore);
  return { good, bad };
}

/**
 * Keep the moments worth watching, best first. If nothing passes — an audio
 * podcast over a still image, say — the originals are returned, since
 * something beats nothing.
 */
export async function filterByLooks(videoPath, moments, { dir, count }) {
  const seen = [];
  for (const m of moments) {
    seen.push({ ...m, looks: judgeFrames(await sample(videoPath, m.startSec, m.endSec - m.startSec, dir)) });
  }
  const { good, bad } = rankByLooks(seen);
  return { moments: (good.length ? good : bad).slice(0, count), rejected: good.length ? bad.length : 0 };
}
