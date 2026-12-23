import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCandidates, selectClips, fallbackCandidate, recommendedCount, splitSentences,
} from '../js/scoring.js';
import { buildASS, hexToAss, formatAssTime, escapeAssText } from '../js/captions.js';

function makeWords(phrases, wps = 2.8) {
  // phrases: [{ text, pauseAfter }]
  const words = [];
  let t = 0;
  for (const p of phrases) {
    for (const raw of p.text.split(' ')) {
      const dur = raw.length / Math.max(4, wps * 5);
      words.push({ word: raw, start: +t.toFixed(3), end: +(t + dur).toFixed(3) });
      t += dur;
    }
    t += p.pauseAfter ?? 0.25;
  }
  return words;
}

test('recommendedCount scales with duration', () => {
  assert.equal(recommendedCount(30), 1);
  assert.equal(recommendedCount(240), 3);
  assert.ok(recommendedCount(3600) >= recommendedCount(600));
  assert.ok(recommendedCount(3600) <= 20);
});

test('splitSentences breaks on punctuation and long pauses', () => {
  const words = makeWords([
    { text: 'Hello world this is a test.', pauseAfter: 0.9 },
    { text: 'كيف تربح المال بسرعة؟', pauseAfter: 0.3 },
    { text: 'لا أحد يخبرك بهذا السر أبداً!', pauseAfter: 0.2 },
  ]);
  const s = splitSentences(words);
  assert.ok(s.length >= 3, `expected >=3 sentences, got ${s.length}`);
});

test('hook-dense sentence outscores filler', () => {
  const words = makeWords([
    { text: 'the weather today is quite normal and ordinary stuff here.', pauseAfter: 0.4 },
    { text: 'How to make money fast? This secret mistake will shock you!', pauseAfter: 0.4 },
    { text: 'another boring sentence about nothing in particular at all.', pauseAfter: 0.4 },
    { text: 'the cat sat on the mat and looked at the door quietly.', pauseAfter: 0.4 },
    { text: 'we then talked about lunch plans for tomorrow afternoon.', pauseAfter: 0.4 },
  ]);
  const { candidates } = buildCandidates(words, { minDuration: 3, maxDuration: 6, targetDuration: 5 });
  assert.ok(candidates.length > 0);
  const top = candidates[0];
  assert.ok(top.score > 0 && top.score <= 100);
  assert.ok(top.hooks > 0, 'top candidate should contain hook words');
});

test('selectClips never returns overlapping clips', () => {
  const words = makeWords(
    Array.from({ length: 12 }, (_, i) => ({
      text: `sentence number ${i} with some words inside it here.`,
      pauseAfter: 0.5,
    }))
  );
  const { candidates } = buildCandidates(words, { minDuration: 4, maxDuration: 7, targetDuration: 6 });
  const picked = selectClips(candidates, 4);
  for (let i = 0; i < picked.length; i++) {
    for (let j = i + 1; j < picked.length; j++) {
      const overlap = Math.min(picked[i].end, picked[j].end) - Math.max(picked[i].start, picked[j].start);
      const ratio = overlap / Math.min(picked[i].duration, picked[j].duration);
      assert.ok(ratio <= 0.25, `overlap ratio ${ratio} too high`);
    }
  }
});

test('fallbackCandidate covers whole short speech', () => {
  const words = makeWords([{ text: 'short clip here now.', pauseAfter: 0 }]);
  const c = fallbackCandidate(words, 30);
  assert.ok(c && c.duration > 0 && c.text.includes('short'));
});

test('hexToAss converts RGB to BGR', () => {
  // #FF8000 -> R=FF,G=80,B=00 -> ASS &H0080FF&
  assert.equal(hexToAss('#FF8000'), '&H000080FF&'); // alpha00 + BBGGRR
  assert.equal(hexToAss('#ffffff'), '&H00FFFFFF&');
});

test('formatAssTime', () => {
  assert.equal(formatAssTime(0), '0:00:00.00');
  assert.equal(formatAssTime(3661.5), '1:01:01.50');
});

test('escapeAssText neutralises override braces', () => {
  assert.equal(escapeAssText('a{b}c\\d'), 'a(b)c/d');
});

test('buildASS highlights exactly the active word per event', () => {
  const words = [
    { word: 'Hello', start: 10.0, end: 10.4 },
    { word: 'world', start: 10.4, end: 10.9 },
    { word: 'again', start: 10.9, end: 11.4 },
  ];
  const ass = buildASS(words, {
    width: 1080, height: 1920, clipStart: 10,
    textColor: '#ffffff', highlightColor: '#FF0000', wordsPerLine: 3, position: 'bottom',
  });
  assert.match(ass, /\[Script Info\]/);
  assert.match(ass, /PlayResX: 1080/);
  const dialogues = ass.split('\n').filter((l) => l.startsWith('Dialogue:'));
  assert.equal(dialogues.length, 3, 'one event per word');
  // First event: Hello highlighted (red BGR = 0000FF), world in white.
  assert.match(dialogues[0], /1c&H000000FF&/);
  assert.match(dialogues[0], /Hello/);
  // No event may run past the next word start (0.90s local for word 2).
  assert.match(dialogues[1], /0:00:00\.40,0:00:00\.90/);
  // Alignment 2 = bottom centre.
  assert.match(ass, /Style: Default,DejaVu Sans,\d+,/);
});
