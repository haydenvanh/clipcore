import { computeSignals } from "./signals.js";
import { trimFiller, openingScore, standaloneScore, endingScore, substanceScorer, adDetector } from "./hooks.js";

/**
 * Pick clip-worthy moments without a language model.
 *
 * Used when no ANTHROPIC_API_KEY is set. Every candidate runs from one sentence
 * boundary to another, minus any "yeah, so, um" at the front, and is ranked
 * the way a viewer decides: would the first seconds stop them (openingScore),
 * can they follow it cold (standaloneScore), does it say something specific
 * to this video (substance), and does it finish (endingScore). Promos and
 * sign-offs are pushed to the bottom.
 *
 * Confidence is reported low: this reads the form of speech, not its meaning.
 */

const SENTENCE_END = /[.!?…]["')\]]*$/;
/** A pause this long ends a sentence even without punctuation. */
const PAUSE_BREAK_SEC = 1.2;

const clamp01 = (n) => Math.max(0, Math.min(1, n));
const to100 = (n) => Math.round(clamp01(n) * 1000) / 10;

/** Group words into sentences on terminal punctuation or a long pause. */
export function splitSentences(words) {
  const sentences = [];
  let current = [];

  words.forEach((word, i) => {
    current.push(word);
    const next = words[i + 1];
    const endsHere =
      SENTENCE_END.test(String(word.w)) ||
      (next && next.start - word.end >= PAUSE_BREAK_SEC);
    if (endsHere || !next) {
      sentences.push(current);
      current = [];
    }
  });

  return sentences.filter((s) => s.length > 0);
}

/**
 * Take the best candidates, best first, skipping any that land within
 * `minGapSec` of one already taken.
 *
 * Plain overlap removal isn't enough: the best-scoring stretch of a podcast
 * otherwise yields five back-to-back slices of the same conversation.
 */
export function pickSpread(candidates, { count, minGapSec = 0 }) {
  const picked = [];
  for (const c of candidates) {
    if (picked.length >= count) break;
    const clashes = picked.some((p) => c.startSec < p.endSec + minGapSec && p.startSec < c.endSec + minGapSec);
    if (!clashes) picked.push(c);
  }
  return picked;
}

/** 1.0 inside the ideal range, falling off either side. */
export function lengthFit(durationSec, { ideal = [25, 45], min = 12, max = 60 } = {}) {
  const [lo, hi] = ideal;
  if (durationSec >= lo && durationSec <= hi) return 1;
  if (durationSec < lo) return clamp01((durationSec - min * 0.5) / (lo - min * 0.5));
  return clamp01(1 - (durationSec - hi) / (max - hi + 15));
}

function textOf(words) {
  return words.map((w) => w.w).join(" ").replace(/\s+([,.!?;:])/g, "$1").trim();
}

/**
 * The opening sentence, extended by the ones after it while it's too short to
 * say anything — "Crazy." makes a poor title; "Crazy. Remember when they
 * sliced Jett." does not.
 */
export function openingWords(sentences, minChars = 25) {
  const words = [];
  for (const sentence of sentences) {
    words.push(...sentence);
    if (textOf(words).length >= minChars) break;
  }
  return words;
}

/** A readable title from the opening sentence, cut on a word boundary. */
export function titleFrom(sentence, maxLength = 60) {
  const text = textOf(sentence).replace(/[.!?…,;:]+$/, "");
  if (text.length <= maxLength) return text.charAt(0).toUpperCase() + text.slice(1);
  const cut = text.slice(0, maxLength).replace(/\s+\S*$/, "");
  return `${cut.charAt(0).toUpperCase()}${cut.slice(1)}…`;
}

/** Say why, in words, so the choice is explainable. */
function explain(c) {
  const parts = [];
  if (c.hook >= 0.5) parts.push("opens on a strong hook");
  if (c.ending >= 0.6) parts.push("finishes the thought");
  if (c.substance >= 0.5) parts.push("covers something specific");
  if (c.signals.reactions >= 0.35) parts.push("gets a reaction");
  if (c.signals.emotion >= 0.5) parts.push("has emotional language");
  const why = parts.length ? `Chosen because it ${parts.slice(0, 3).join(", ")}.` : "Chosen as the strongest remaining stretch of speech.";
  return `${why} Scored from the transcript alone — no AI model reviewed it.`;
}

/** Rank one stretch of speech. */
function evaluate(words, nextWord, fit, substanceOf, isAd) {
  const signals = computeSignals(words);
  const hook = openingScore(words);
  const standalone = standaloneScore(words);
  const ending = endingScore(words, nextWord);
  const substance = substanceOf(words);
  // The opening counts most: nobody sees the rest if it doesn't land.
  let viral = 0.4 * hook + 0.18 * signals.engagement + 0.16 * substance + 0.14 * ending + 0.12 * fit;
  viral *= 0.5 + 0.5 * standalone;
  if (isAd(words[0].start, words[words.length - 1].end)) viral *= 0.2;
  return { signals, hook, standalone, ending, substance, viral, clip: 0.35 * standalone + 0.3 * ending + 0.35 * fit };
}

/**
 * @param {Array<{w:string,start:number,end:number}>} words
 * @param {{videoDuration:number, targetCount?:number}} options
 * @returns {Array} moments in the same shape analyzeTranscript returns
 */
export function selectMomentsLocally(words, { videoDuration, targetCount = 10 } = {}) {
  if (!Array.isArray(words) || words.length === 0) return [];

  const sentences = splitSentences(words);
  const total = videoDuration || words[words.length - 1].end;
  const substanceOf = substanceScorer(words);
  // Scaled to the video, so a sign-off doesn't rule out half of a short one.
  const isAd = adDetector(sentences, Math.min(35, total / 20));

  // Short sources can't produce 25-second clips; scale the floor down so a
  // two-minute video still yields something.
  const minSec = Math.max(6, Math.min(20, total * 0.3));
  const maxSec = Math.min(60, Math.max(minSec + 5, total));

  const candidates = [];
  for (let i = 0; i < sentences.length; i++) {
    const head = trimFiller(sentences[i]);
    const startSec = head[0].start;
    let windowWords = [];

    for (let j = i; j < sentences.length; j++) {
      windowWords = windowWords.concat(j === i ? head : sentences[j]);
      const endSec = sentences[j][sentences[j].length - 1].end;
      const duration = endSec - startSec;
      if (duration > maxSec) break;
      if (duration < minSec) continue;

      const fit = lengthFit(duration, { min: minSec, max: maxSec });
      candidates.push({
        startSec: Math.max(0, startSec - 0.15), // a breath before the first word
        endSec: Math.min(total, endSec + 0.3), // and after the last
        opening: openingWords([head, ...sentences.slice(i + 1, j + 1)]),
        windowWords,
        ...evaluate(windowWords, sentences[j + 1]?.[0], fit, substanceOf, isAd),
      });
    }
  }

  // Nothing fits the window (e.g. a single long sentence): take the whole
  // thing, capped, rather than returning no clips at all.
  if (candidates.length === 0 && total >= 3) {
    candidates.push({
      startSec: Math.max(0, words[0].start - 0.15),
      endSec: Math.min(total, Math.min(words[words.length - 1].end + 0.3, words[0].start + 60)),
      opening: openingWords(sentences),
      windowWords: words,
      ...evaluate(words, null, 0.6, substanceOf, isAd),
    });
  }

  candidates.sort((a, b) => b.viral - a.viral);

  // Spread picks across the video: up to five minutes apart on a long
  // podcast, a few seconds on a short clip.
  const minGapSec = Math.min(300, total / (targetCount * 2));
  const picked = pickSpread(candidates, { count: targetCount, minGapSec });

  return picked.map((c) => ({
    startSec: Math.round(c.startSec * 100) / 100,
    endSec: Math.round(c.endSec * 100) / 100,
    title: titleFrom(c.opening),
    hook: textOf(c.opening).slice(0, 500),
    summary: textOf(c.windowWords).slice(0, 280),
    reasoning: explain(c),
    viralScore: to100(c.viral),
    clipScore: to100(c.clip),
    // Low on purpose: nothing has judged whether the moment makes sense.
    confidence: to100(0.35 + 0.15 * c.standalone),
    signals: Object.fromEntries(Object.entries({ ...c.signals, hook: c.hook }).map(([k, v]) => [k, to100(v)])),
  }));
}
