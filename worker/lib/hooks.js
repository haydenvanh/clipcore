/**
 * What makes a stretch of talk work as a short: does it open on something
 * that stops a scroll, stand alone, say something specific, and finish?
 *
 * Pure functions over transcript text. They read form, not meaning — they
 * can tell a question from filler, not a true claim from a false one.
 */

const STOP = new Set(
  ("a an the and or but so of to in on at for with from by as is are was were be been being am do does did have has had i you he she it we they me him her us them my your his its our their this that these those " +
    "there here what which who when where why how not no yes yeah yep like just really very know think mean get got go going gonna say said says one two thing things stuff lot kind sort okay ok right well oh um uh hmm " +
    "can could would will should if then than because about out up down all some any into over more most much too also even only now still i'm it's that's you're don't didn't they're we're he's she's there's what's can't isn't doesn't wasn't i've you've fucking fuck shit").split(/\s+/)
);

const FILLER = new Set(["yeah", "yep", "yes", "no", "um", "uh", "uh-huh", "mm-hmm", "mhm", "hmm", "oh", "ah", "okay", "ok", "well", "so", "right", "like", "and", "but", "wow"]);

const clean = (w) => String(w).toLowerCase().replace(/^[^a-z0-9$]+|[^a-z0-9%']+$/g, "");
const text = (words) => words.map((w) => w.w).join(" ");
const clamp01 = (n) => Math.max(0, Math.min(1, n));

/** Ways people open when they have something to say, with how strong each is. */
const OPENERS = [
  [/\b(here'?s (the thing|what|why|how)|the (truth|reality|problem|crazy part|craziest|weird(est)? (thing|part)) is|nobody (tells|talks|knows)|no one (tells|talks|knows)|(the|my) (secret|trick|biggest))\b/i, 0.55],
  [/\b(most people|everyone thinks|everybody thinks|people think|they don'?t want you|you'?ve been|you'?re (doing|wrong))\b/i, 0.45],
  [/\b(if you|when you|imagine|picture this|what if|did you know|have you ever|let me tell you|you know what'?s)\b/i, 0.35],
  [/\b(i (almost|nearly|once|used to|lost|quit|made|got (fired|arrested|shot|robbed)|found out|realized|learned)|i'?ll never forget|the (first|last|only) time|one (time|day|night)|there was (this|a)|this (guy|woman|girl|kid|dude))\b/i, 0.4],
  [/\b(never|worst|best|biggest|craziest|insane|crazy|illegal|banned|dead|died|killed|million|billion|secret|lie|lied|lying|scam|wrong|mistake|impossible|terrifying|dangerous)\b/i, 0.25],
  [/(\$\s?\d|\b\d+([.,]\d+)?\s?(%|percent|million|billion|thousand|years?|times|hours?|days?|minutes?|bucks|dollars)\b)/i, 0.25],
];

/** Words that point back at something the viewer hasn't heard. */
const DEPENDENT = /^(and|but|or|because|which|that'?s|so|then|also|plus|it'?s?|this|they('?re)?|he('?s)?|she('?s)?|those|these|him|her|them|yeah|right|exactly|same|either|anyway)$/i;

/** Parts nobody clips: promos, admin, hellos and goodbyes. */
const HOUSEKEEPING = /\b(subscribe|hit the (like|bell)|smash (that|the) like|promo code|use code|sponsor(ed|s)?|brought to you by|link in (the|my) (bio|description)|free trial|percent off|% off|(download|get) the [\w ]{0,20}app|sign up (now|today|for)|(visit|head to|go to) [\w.]+ ?(dot|\.|slash|\/)|start(ing)? your (free )?trial|available (now|on|in) |(must|be) (21|18) (and|or) (older|over)|gambling problem|new customers|subscription required|cancel any ?time|this (episode|show|podcast) is|stream (it )?(now|live) on|thanks for (watching|listening)|thank you for (watching|listening|having me)|welcome (back )?to|see you (next|in the next)|follow (me|us) on|terms and conditions|check (it|us|them) out at)\b|\b[a-z0-9-]+\.com\b|\bdot com\b/i;

/** The clip without its leading "yeah, so, um…", so it opens on the point. */
export function trimFiller(words) {
  let i = 0;
  while (i < Math.min(4, words.length - 4) && FILLER.has(clean(words[i].w))) i++;
  return words.slice(i);
}

/** 0..1: would the first few seconds stop someone scrolling? */
export function openingScore(words) {
  if (words.length === 0) return 0;
  const t0 = words[0].start;
  const opening = words.filter((w, i) => i < 18 && w.start - t0 < 6);
  const said = text(opening);

  let score = 0.1;
  for (const [pattern, value] of OPENERS) if (pattern.test(said)) score += value;
  // A real question in the opening, not "you know?".
  if (/\b(why|how|what|who|would you|do you|did you|have you|are you|can you)\b[^.!]{8,}\?/i.test(said)) score += 0.35;
  // Straight in: something concrete within the first words.
  if (opening.slice(0, 8).filter((w) => !STOP.has(clean(w.w)) && clean(w.w).length > 3).length >= 2) score += 0.15;
  // Stumbling start.
  const distinct = new Set(opening.map((w) => clean(w.w))).size;
  if (opening.length >= 8 && distinct / opening.length < 0.65) score -= 0.25;
  if (/^(\w+[,.]?\s+){0,3}[.!?]/.test(said) && opening.length < 4) score -= 0.15;
  // Slow: dead air in the first seconds.
  if (opening.length >= 2 && opening.slice(1).some((w, i) => w.start - opening[i].end > 1)) score -= 0.15;
  return clamp01(score);
}

/** 0..1: can someone who saw nothing else follow the opening? */
export function standaloneScore(words) {
  const first = clean(words[0]?.w ?? "");
  let score = DEPENDENT.test(first) ? 0.5 : 1;
  const pointers = words.slice(0, 15).filter((w) => /^(he|she|they|him|her|them|it|that|those|these|this|there)$/i.test(clean(w.w))).length;
  score -= Math.max(0, pointers - 1) * 0.12;
  return clamp01(score);
}

/** 0..1: does it finish on a completed thought? */
export function endingScore(words, nextWord) {
  const last = String(words[words.length - 1]?.w ?? "");
  let score = /[.!]["')\]]*$/.test(last) ? 0.6 : /\?["')\]]*$/.test(last) ? 0.35 : 0.15;
  if (!nextWord || nextWord.start - words[words.length - 1].end > 0.6) score += 0.25;
  if (/\b(so that'?s|that'?s (why|how|what|the)|the (point|lesson)|in the end|turns out|and that was|ever since|never again)\b/i.test(text(words.slice(-25)))) score += 0.25;
  if (/\b(and|but|so|because|like|or|the|a|to|of|with|if)[.,]?$/i.test(last)) score -= 0.4;
  return clamp01(score);
}

/**
 * How distinctive each word is within this video: a name or topic that comes
 * up in one stretch scores high, words used throughout score low.
 * @returns {(words: Array) => number} 0..1 for a window
 */
export function substanceScorer(allWords, blockSec = 60) {
  const blocks = new Map();
  for (const w of allWords) {
    const key = clean(w.w);
    if (key.length < 3 || STOP.has(key)) continue;
    if (!blocks.has(key)) blocks.set(key, new Set());
    blocks.get(key).add(Math.floor(w.start / blockSec));
  }
  const total = Math.max(1, Math.ceil((allWords[allWords.length - 1]?.end ?? 0) / blockSec));
  return (words) => {
    if (words.length === 0) return 0;
    const seen = new Map();
    for (const w of words) {
      const key = clean(w.w);
      if (blocks.has(key)) seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    let sum = 0;
    for (const [key, n] of seen) sum += Math.log(1 + total / blocks.get(key).size) * Math.min(n, 3);
    const perWord = sum / words.length;
    return clamp01(perWord / (0.45 * Math.log(1 + total)));
  };
}

/**
 * Stretches of the video that are ads or admin: anything within `padSec` of a
 * giveaway phrase. An ad read is a minute of energetic copy with only one or
 * two telltale lines, so judging each clip by its own words misses most of it.
 * @returns {(startSec: number, endSec: number) => boolean}
 */
export function adDetector(sentences, padSec = 35) {
  const hits = sentences.filter(isHousekeeping).map((s) => [s[0].start, s[s.length - 1].end]);
  return (start, end) => hits.some(([a, b]) => start < b + padSec && end > a - padSec);
}

export function isHousekeeping(words) {
  return HOUSEKEEPING.test(text(words));
}
