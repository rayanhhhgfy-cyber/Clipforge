/**
 * Clip scoring engine (pure, framework-free, unit-testable in Node).
 *
 * Input: word-level timestamps [{ word, start, end }] produced by Whisper.
 * Output: scored candidate clips ranked by
 *   - speech energy (words/sec + silence ratio)
 *   - hook/keyword density (EN + AR)
 *   - sentence completeness (starts/ends at sentence boundaries)
 *   - emotional cues (!, ?, caps, laughter tokens, numbers)
 *   - clip-length fit
 * Final score is normalised to 0..100.
 */

const HOOK_EN = new Set([
  'how', 'why', 'what', 'when', 'secret', 'truth', 'lie', 'mistake', 'wrong',
  'never', 'always', 'must', 'stop', 'remember', 'listen', 'important',
  'amazing', 'incredible', 'shocking', 'insane', 'warning', 'danger', 'free',
  'money', 'rich', 'success', 'win', 'winning', 'lose', 'fail', 'failure',
  'learn', 'story', 'proof', 'example', 'question', 'step', 'best', 'worst',
  'first', 'finally', 'because', 'everyone', 'nobody', 'everybody', 'life',
  'change', 'changed', 'mind', 'fast', 'easy', 'hard', 'real', 'actually',
  'imagine', 'believe', 'trust', 'truth', 'crazy', 'ridiculous', 'scary',
  'powerful', 'simple', 'quickly', 'today', 'tomorrow', 'yesterday',
]);

const HOOK_AR = new Set([
  'كيف', 'لماذا', 'ماذا', 'متى', 'اين', 'سر', 'السر', 'حقيقة', 'الحقيقة',
  'كذب', 'خطا', 'خطأ'.normalize('NFC'), 'غلط', 'ابدا', 'دائما', 'يجب', 'توقف',
  'تذكر', 'اسمع', 'مهم', 'مذهل', 'صادم', 'جنوني', 'تحذير', 'خطر', 'مجانا',
  'مجاناً', 'مال', 'المال', 'غني', 'نجاح', 'النجاح', 'فوز', 'خسارة', 'فشل',
  'تعلم', 'قصة', 'قصه', 'دليل', 'مثال', 'سؤال', 'خطوة', 'خطوه', 'افضل',
  'أسوأ', 'اسوا', 'اول', 'اخيرا', 'لان', 'لأن', 'الجميع', 'احد', 'حياة', 'الحياة',
  'تغير', 'تغيّر', 'عقلك', 'سريع', 'سهل', 'صعب', 'حقيقي', 'تخيل', 'صدقني',
  'ستندم', 'ندم', 'مفاجأة', 'مفاجاه', 'فضيحة', 'كارثة', 'رائع', 'اسطوري',
  'السبب', 'النتيجة', 'معلومة', 'معلومات', 'نصيحة', 'قاعدة', 'قانون',
]);

const LAUGHTER_RE = /(ههه+|هههه|ضحك|يضحك|تضحك|hahaha*|haha|lol|lmao|😂|🤣)/i;
const QUESTION_WORD_RE = /(كيف|لماذا|ماذا|متى|أين|اين|هل|من|why|how|what|when|where|who|which)/i;
const SENTENCE_END_RE = /[.?!؟…،;؛]["')\]]*$/;

function normalizeToken(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '') // Arabic diacritics
    .replace(/[.?!؟…،;؛"“”'()[\]{}<>،:]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ة$/g, 'ه')
    .trim();
}

function isHookWord(raw) {
  const t = normalizeToken(raw);
  if (!t) return false;
  if (HOOK_EN.has(t) || HOOK_AR.has(t)) return true;
  // Arabic normalization above can turn ة->ه, match both forms
  if (HOOK_AR.has(t.replace(/ه$/g, 'ة'))) return true;
  return false;
}

function isLaughter(raw) {
  return LAUGHTER_RE.test(String(raw ?? ''));
}

function hasNumber(raw) {
  return /[0-9٠-٩]/.test(String(raw ?? ''));
}

function isCaps(raw) {
  const w = String(raw ?? '').replace(/[^A-Za-z]/g, '');
  return w.length >= 3 && w === w.toUpperCase() && w !== w.toLowerCase();
}

/**
 * Split words into sentences. A sentence ends at terminal punctuation,
 * a long pause (>0.7s), or after 28 words (hard cap).
 * Returns [{ startIdx, endIdx (inclusive), start, end, text }]
 */
export function splitSentences(words) {
  const sentences = [];
  if (!words?.length) return sentences;
  let startIdx = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const next = words[i + 1];
    const endsWithPunct = SENTENCE_END_RE.test(String(w.word ?? '').trim());
    const longPause = next ? (next.start - w.end) > 0.7 : false;
    const tooLong = (i - startIdx + 1) >= 28;
    if (i === words.length - 1 || endsWithPunct || longPause || tooLong) {
      sentences.push({
        startIdx,
        endIdx: i,
        start: words[startIdx].start,
        end: w.end,
        text: words.slice(startIdx, i + 1).map((x) => x.word).join(' '),
      });
      startIdx = i + 1;
    }
  }
  return sentences;
}

function scoreCandidate(words, cand, sentenceStarts) {
  const slice = words.slice(cand.startIdx, cand.endIdx + 1);
  const duration = Math.max(0.1, cand.end - cand.start);
  const wordCount = slice.length;

  // --- Speech energy: healthy speaking rate ~2.0-3.4 wps, low silence ---
  const wps = wordCount / duration;
  let wpsScore = 1 - Math.min(1, Math.abs(wps - 2.6) / 2.6); // peak at 2.6
  let silence = 0;
  for (let i = 1; i < slice.length; i++) {
    const gap = slice[i].start - slice[i - 1].end;
    if (gap > 0.35) silence += gap;
  }
  const silenceRatio = Math.min(1, silence / duration);
  const energy = clamp01(0.65 * wpsScore + 0.35 * (1 - silenceRatio));

  // --- Keyword / hook density (diminishing returns via sqrt) ---
  let hooks = 0, numbers = 0, laughter = 0, exclaim = 0, questions = 0, caps = 0;
  for (const w of slice) {
    const raw = String(w.word ?? '');
    if (isHookWord(raw)) hooks++;
    if (hasNumber(raw)) numbers++;
    if (isLaughter(raw)) laughter++;
    if (raw.includes('!')) exclaim++;
    if (raw.includes('?') || raw.includes('؟')) questions++;
    if (isCaps(raw)) caps++;
  }
  const keywords = clamp01(
    (hooks / Math.sqrt(wordCount + 1)) * 0.9 +
    Math.min(0.25, numbers * 0.08) +
    Math.min(0.15, Math.max(questions, 0) * 0.1)
  );

  // --- Completeness ---
  let completeness = 0;
  if (sentenceStarts.has(cand.startIdx)) completeness += 0.45;
  if (cand.endsAtSentence) completeness += 0.45;
  // Starting mid-breath is ok if previous token ended a sentence
  if (!sentenceStarts.has(cand.startIdx) && cand.startIdx > 0) completeness += 0.1;

  // --- Emotion cues ---
  const emotion = clamp01(
    Math.min(0.4, exclaim * 0.18) +
    Math.min(0.3, laughter * 0.25) +
    Math.min(0.2, questions * 0.1) +
    Math.min(0.2, caps * 0.06)
  );

  // --- Length fit ---
  const target = cand.targetDuration;
  const lenDiff = Math.abs(duration - target) / Math.max(1, target);
  const lengthFit = clamp01(1 - lenDiff * 1.4);

  const weighted =
    energy * 25 +
    keywords * 30 +
    completeness * 20 +
    emotion * 15 +
    lengthFit * 10;

  return {
    score: Math.round(clamp01(weighted / 100) * 1000) / 10, // 0..100, 1 decimal
    breakdown: {
      energy: round2(energy),
      keywords: round2(keywords),
      completeness: round2(completeness),
      emotion: round2(emotion),
      lengthFit: round2(lengthFit),
    },
    hooks,
  };
}

/**
 * Build scored candidates.
 * opts: { minDuration, maxDuration, targetDuration }
 */
export function buildCandidates(words, opts = {}) {
  const clean = (words ?? []).filter((w) => w && String(w.word ?? '').trim() && w.end > w.start);
  if (clean.length < 3) return { candidates: [], sentences: [], words: clean };

  const minDuration = Math.max(3, opts.minDuration ?? 12);
  const maxDuration = Math.max(minDuration, opts.maxDuration ?? minDuration * 1.3);
  const targetDuration = clamp(opts.targetDuration ?? (minDuration + maxDuration) / 2, minDuration, maxDuration);

  const sentences = splitSentences(clean);
  const sentenceStarts = new Set(sentences.map((s) => s.startIdx));
  const sentenceEndIdx = new Set(sentences.map((s) => s.endIdx));

  const candidates = [];
  const seen = new Set();

  for (let si = 0; si < sentences.length; si++) {
    const startIdx = sentences[si].startIdx;
    const start = clean[startIdx].start;

    // Find sentence end closest to target within [min,max]; else nearest word index.
    let bestEndIdx = -1;
    let bestDiff = Infinity;
    let endsAtSentence = false;

    for (let sj = si; sj < sentences.length; sj++) {
      const endIdx = sentences[sj].endIdx;
      const dur = clean[endIdx].end - start;
      if (dur > maxDuration * 1.15 && bestEndIdx !== -1) break;
      if (dur >= minDuration) {
        const diff = Math.abs(dur - targetDuration);
        if (diff < bestDiff) { bestDiff = diff; bestEndIdx = endIdx; endsAtSentence = true; }
        if (dur >= targetDuration) break;
      }
    }

    if (bestEndIdx === -1) {
      // No sentence boundary inside the window: cut at the word nearest the target.
      if (clean[clean.length - 1].end - start < minDuration * 0.6) continue;
      let idx = startIdx;
      while (idx < clean.length - 1 && clean[idx].end - start < targetDuration) idx++;
      bestEndIdx = idx;
      endsAtSentence = sentenceEndIdx.has(idx);
      const dur = clean[bestEndIdx].end - start;
      if (dur < minDuration * 0.6 || dur > maxDuration * 1.35) continue;
    }

    const key = `${startIdx}:${bestEndIdx}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const end = clean[bestEndIdx].end;
    const cand = { startIdx, endIdx: bestEndIdx, start, end, endsAtSentence, targetDuration };
    const scored = scoreCandidate(clean, cand, sentenceStarts);
    candidates.push({
      startIdx: cand.startIdx,
      endIdx: cand.endIdx,
      start: round3(cand.start),
      end: round3(cand.end),
      duration: round3(cand.end - cand.start),
      score: scored.score,
      breakdown: scored.breakdown,
      hooks: scored.hooks,
      endsAtSentence,
      text: clean.slice(cand.startIdx, cand.endIdx + 1).map((w) => w.word).join(' '),
      words: clean.slice(cand.startIdx, cand.endIdx + 1),
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return { candidates, sentences, words: clean };
}

/** Greedily pick top non-overlapping clips (overlap >25% of the shorter is rejected). */
export function selectClips(candidates, count) {
  const picked = [];
  for (const c of candidates) {
    if (picked.length >= count) break;
    const overlaps = picked.some((p) => {
      const overlap = Math.min(p.end, c.end) - Math.max(p.start, c.start);
      if (overlap <= 0) return false;
      return overlap / Math.min(p.duration, c.duration) > 0.25;
    });
    if (!overlaps) picked.push(c);
  }
  return picked;
}

/** Fallback when the video/speech is shorter than the requested minimum clip length. */
export function fallbackCandidate(words, targetDuration = 30) {
  const clean = (words ?? []).filter((w) => w && String(w.word ?? '').trim());
  if (!clean.length) return null;
  const start = clean[0].start;
  let endIdx = clean.length - 1;
  const wanted = start + targetDuration;
  if (clean[endIdx].end > wanted) {
    endIdx = clean.findIndex((w) => w.end >= wanted);
    if (endIdx === -1) endIdx = clean.length - 1;
  }
  const slice = clean.slice(0, endIdx + 1);
  return {
    startIdx: 0,
    endIdx,
    start: round3(start),
    end: round3(clean[endIdx].end),
    duration: round3(clean[endIdx].end - start),
    score: 50,
    breakdown: { energy: 0.5, keywords: 0.5, completeness: 0.4, emotion: 0.5, lengthFit: 0.5 },
    hooks: slice.filter((w) => isHookWord(w.word)).length,
    endsAtSentence: true,
    text: slice.map((w) => w.word).join(' '),
    words: slice,
  };
}

/**
 * Recommended number of clips from video duration (speech-aware enough for a hint).
 * ~1 clip / 3 min of video, clamped 1..20.
 */
export function recommendedCount(durationSec) {
  const d = Number(durationSec) || 0;
  if (d < 75) return 1;
  if (d < 180) return 2;
  if (d < 300) return 3;
  if (d < 600) return 5;
  if (d < 1200) return 8;
  return Math.min(20, Math.max(10, Math.round(d / 240)));
}

function clamp01(v) { return Math.max(0, Math.min(1, v)); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function round2(v) { return Math.round(v * 100) / 100; }
function round3(v) { return Math.round(v * 1000) / 1000; }
