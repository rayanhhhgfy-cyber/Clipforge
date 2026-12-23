/**
 * ASS subtitle builder for TikTok-style word-by-word captions.
 * One Dialogue event per spoken word; the active word is recoloured
 * (and bolded) via inline ASS override tags. Pure + unit-testable.
 */

/** "#RRGGBB" -> ASS colour "&HBBGGRR&" (ASS is BGR order). */
export function hexToAss(hex, alpha = '00') {
  const h = String(hex || '#ffffff').replace('#', '').padStart(6, '0');
  const r = h.slice(0, 2), g = h.slice(2, 4), b = h.slice(4, 6);
  return `&H${alpha}${b}${g}${r}&`.toUpperCase();
}

/** seconds -> "H:MM:SS.cc" */
export function formatAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const cc = Math.floor((s - Math.floor(s)) * 100);
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  return `${h}:${pad(m)}:${pad(ss)}.${pad(cc)}`;
}

/** Escape text so user/Whisper words can never break ASS override syntax. */
export function escapeAssText(text) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '/')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .trim();
}

const ALIGN = { bottom: 2, center: 5, top: 8 };

/**
 * Build a complete .ass document for one clip.
 * words: absolute timestamps [{word,start,end}] inside the clip.
 * opts: { width, height, clipStart, textColor, highlightColor, fontSize,
 *         wordsPerLine, position ('bottom'|'center'|'top'), box, title }
 */
export function buildASS(words, opts = {}) {
  const width = Math.round(opts.width ?? 1080);
  const height = Math.round(opts.height ?? 1920);
  const clipStart = Number(opts.clipStart ?? 0);
  const textColor = hexToAss(opts.textColor ?? '#ffffff');
  const highlightColor = hexToAss(opts.highlightColor ?? '#facc15');
  const outlineColor = hexToAss('#000000');
  const backColor = hexToAss('#000000', '9B'); // semi-transparent (ASS alpha: FF=opaque? libass: 00=opaque first byte is alpha inverted — 9B gives translucent box)
  const fontSize = Math.round(opts.fontSize ?? Math.round(height * 0.045));
  const wordsPerLine = Math.max(1, Math.min(6, Math.round(opts.wordsPerLine ?? 3)));
  const alignment = ALIGN[opts.position] ?? 2;
  const box = !!opts.box;
  const marginLR = Math.round(width * 0.055);
  const marginV = Math.round(height * (opts.position === 'top' ? 0.06 : opts.position === 'center' ? 0 : 0.15)); // above TikTok/Reels UI chrome

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'YCbCr Matrix: TV.601',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    //            Name       Font          Size  Primary       Secondary     Outline       Back        B  I U S  SX SY Sp Ang BS OL SH Al  ML        MR        MV Enc
    // Font: "DejaVu Sans" — the app bundles DejaVuSans-Bold.ttf into the
    // ffmpeg.wasm FS (Latin + Arabic coverage); libass picks it via fontsdir.
    `Style: Default,DejaVu Sans,${fontSize},${textColor},${highlightColor},${outlineColor},${backColor},-1,0,0,0,100,100,0,0,${box ? 3 : 1},${Math.max(3, Math.round(fontSize * 0.085))},${box ? 0 : 2},${alignment},${marginLR},${marginLR},${marginV},1`,
    `Style: Title,DejaVu Sans,${Math.round(fontSize * 0.62)},${hexToAss('#ffffff')},${highlightColor},${outlineColor},${backColor},-1,0,0,0,100,100,0,0,${box ? 3 : 1},2,1,8,${marginLR},${marginLR},${Math.round(height * 0.045)},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const clean = (words ?? []).filter((w) => w && String(w.word ?? '').trim() && (w.end - clipStart) > 0);

  // Optional title burnt in at the top for the first 3.5 seconds.
  const title = escapeAssText(opts.title ?? '');
  if (title) {
    lines.push(`Dialogue: 1,${formatAssTime(0)},${formatAssTime(3.5)},Title,,0,0,0,,${title}`);
  }

  if (!clean.length) return lines.join('\n') + '\n';

  // Group words into caption lines (wordsPerLine, break on long pauses).
  const groups = [];
  let current = [];
  clean.forEach((w, i) => {
    if (current.length && i > 0) {
      const prev = clean[i - 1];
      if (current.length >= wordsPerLine || (w.start - prev.end) > 0.9) {
        groups.push(current);
        current = [];
      }
    }
    current.push(w);
  });
  if (current.length) groups.push(current);

  const primaryOpen = `{\\1c${textColor}}`;
  const primaryClose = `{\\1c${textColor}\\b0}`;
  const activeOpen = `{\\1c${highlightColor}\\b1}`;

  let globalIdx = 0;
  for (const group of groups) {
    group.forEach((w, gi) => {
      const myIdx = globalIdx++;
      const localStart = Math.max(0, w.start - clipStart);
      const nextWord = clean[myIdx + 1];
      // Hold the line continuously until the next word starts so captions
      // never flicker out during short pauses (the v4 'broken' look).
      // Long pauses (>1.2s) let the line clear 0.5s after the word ends.
      let localEnd = (w.end - clipStart) + 0.5;
      if (nextWord) {
        const gap = nextWord.start - w.end;
        localEnd = gap <= 1.2 ? (nextWord.start - clipStart) : (w.end - clipStart) + 0.5;
      }
      if (localEnd <= localStart) localEnd = localStart + 0.08;

      // Only show this line while one of its words is active.
      // Extend visibility slightly before the first word of the line.
      const lineStart = localStart;
      const lineChars = group.reduce((n, gw) => n + String(gw.word).length + 1, 0);
      const fitFs = lineChars > 20 ? Math.max(20, Math.floor(fontSize * 20 / lineChars)) : fontSize;
      const text = (fitFs < fontSize ? `{\\fs${fitFs}}` : '') + group.map((gw, idx) => {
        const ew = escapeAssText(gw.word);
        return idx === gi
          ? `${activeOpen}${ew}${primaryClose}`
          : `${primaryOpen}${ew}${primaryClose}`;
      }).join(' ');

      lines.push(`Dialogue: 0,${formatAssTime(lineStart)},${formatAssTime(localEnd)},Default,,0,0,0,,${text}`);
    });
  }

  return lines.join('\n') + '\n';
}
