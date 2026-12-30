/**
 * Decides whether a search result is the same recording as the wanted track.
 * Tracks look like { id, title, artists: [names], album, isrc, duration (seconds) }.
 */

// A result that differs in one of these is a different recording, however similar the title.
const VARIANTS = [
  ['live', /\b(live|unplugged|en vivo|en directo|ao vivo|en concert)\b/],
  ['remix', /\b(remix|rmx|bootleg|mashup|rework|vip mix|club mix|dub mix|extended mix|extended)\b/],
  ['acoustic', /\b(acoustic|acoustique|akustik)\b/],
  ['instrumental', /\binstrumental\b/],
  ['karaoke', /\b(karaoke|made famous by|in the style of|originally performed)\b/],
  ['cover', /\b(cover|tribute)\b/],
  ['demo', /\b(demo|take \d+|outtake|rehearsal)\b/],
  ['speed', /\b(sped up|speed up|slowed|nightcore|8d)\b/],
];

const fold = (s) => (s || '')
  .normalize('NFKD').replace(/\p{M}+/gu, '').normalize('NFKC')
  .toLowerCase().replace(/[’‘`´]/g, "'").replace(/ß/g, 'ss').replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/ł/g, 'l');

const words = (s) => fold(s).replace(/&/g, ' and ').replace(/'/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const FEAT = /\s*[([]?\b(?:feat|ft|featuring)\b\.?\s.*$/i;

/** Splits "Song (Remastered 2015) [feat. X]" into its name and the qualifiers around it. */
function splitTitle(title) {
  const raw = title || '';
  const extras = [];
  let base = raw.replace(/[([]([^)\]]*)[)\]]/g, (_, inner) => { extras.push(inner); return ' '; });
  const dash = base.search(/\s[-–—]\s/);
  if (dash > 0) { extras.push(base.slice(dash)); base = base.slice(0, dash); }
  base = base.replace(FEAT, '').trim();
  if (!words(base)) base = raw; // the whole title was in brackets
  return { base, extras: extras.join(' ') };
}

/** "…And Justice" and "???" keep some identity even when nothing alphanumeric is left. */
const comparable = (s) => words(s) || fold(s).trim();

function variantsOf(title) {
  const extras = fold(splitTitle(title).extras);
  return VARIANTS.filter(([, re]) => re.test(extras)).map(([name]) => name).join();
}

/** Bigram overlap, 0 to 1. */
function similarity(a, b) {
  if (a === b) return a ? 1 : 0;
  const grams = (s) => { const g = []; for (let i = 0; i < s.length - 1; i++) g.push(s.slice(i, i + 2)); return g; };
  const ga = grams(a), gb = grams(b);
  if (!ga.length || !gb.length) return 0;
  const pool = new Map();
  for (const g of ga) pool.set(g, (pool.get(g) || 0) + 1);
  let hits = 0;
  for (const g of gb) if (pool.get(g) > 0) { hits++; pool.set(g, pool.get(g) - 1); }
  return (2 * hits) / (ga.length + gb.length);
}

function titleSimilarity(a, b) {
  const full = similarity(comparable(a), comparable(b));
  return Math.max(full, similarity(comparable(splitTitle(a).base), comparable(splitTitle(b).base)));
}

function artistSimilarity(as, bs) {
  let best = 0;
  // Services disagree on whether "A & B" is one artist or two, so also compare the parts.
  const parts = (list) => list.flatMap((n) => [n, ...n.split(/\s*(?:,|&|\/|\bx\b|\bfeat\.?|\bft\.?)\s*/i)])
    .map((n) => comparable(n).replace(/^the /, '')).filter(Boolean);
  for (const a of parts(as)) for (const b of parts(bs)) best = Math.max(best, similarity(a, b));
  return best;
}

const sameIsrc = (a, b) => !!a.isrc && !!b.isrc && a.isrc.toUpperCase() === b.isrc.toUpperCase();

/** 0 to 1; 0 means "not the same recording". */
function score(want, got) {
  if (sameIsrc(want, got)) return 1;
  if (variantsOf(want.title) !== variantsOf(got.title)) return 0;
  const title = titleSimilarity(want.title, got.title);
  const artist = artistSimilarity(want.artists, got.artists);
  if (title < 0.75 || artist < 0.7) return 0;
  let length = 0.7;
  if (want.duration && got.duration) {
    const off = Math.abs(want.duration - got.duration);
    if (off > 30) return 0;
    length = off <= 3 ? 1 : 1 - off / 30;
  }
  // Capped so that only an identical recording ID scores a full 1.
  return Math.min(0.99, title * 0.45 + artist * 0.35 + length * 0.2);
}

const THRESHOLD = 0.8;

function pickBest(want, candidates) {
  let best = null, bestScore = 0;
  for (const c of candidates) {
    const s = score(want, c);
    if (s > bestScore) { best = c; bestScore = s; }
  }
  return bestScore >= THRESHOLD ? best : null;
}

/** Title and main artist without the decorations that make searches come back empty. */
function searchTerms(track) {
  const { base, extras } = splitTitle(track.title);
  const variant = VARIANTS.some(([, re]) => re.test(fold(extras)));
  return {
    title: (variant ? `${base} ${extras.replace(/^\s*[-–—]\s*/, '')}` : base).replace(/["]/g, '').trim(),
    artist: (track.artists[0] || '').replace(/["]/g, '').trim(),
  };
}

module.exports = { score, pickBest, searchTerms, sameIsrc, splitTitle };
