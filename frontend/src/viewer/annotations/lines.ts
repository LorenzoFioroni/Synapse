// Geometry of a text selection, without the DOM (unit-tested in tests/js/annotationLines.test.mjs):
// the boxes of the selected text merged into one box per line, and where a word starts and ends.

/** A box in any unit, origin top left. */
export interface Box { left: number; top: number; right: number; bottom: number }

/** The value below which half of the total weight lies. */
function weightedMedian(pairs: [number, number][]): number {
  pairs.sort((a, b) => a[0] - b[0]);
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let acc = 0;
  for (const [v, w] of pairs) {
    acc += w;
    if (acc >= total / 2) return v;
  }
  return pairs[pairs.length - 1][0];
}

/** The band (top and bottom) most of the line's text sits in: inline math, sub- and superscripts
    are narrow and do not move it. */
function band(boxes: Box[]): { top: number; bottom: number } {
  const w = (b: Box) => Math.max(b.right - b.left, 0.01);
  return {
    top: weightedMedian(boxes.map((b) => [b.top, w(b)])),
    bottom: weightedMedian(boxes.map((b) => [b.bottom, w(b)])),
  };
}

/** The boxes of selected text, merged into one box per line.
    The text layer gives a box per run of text, and inline math, sub- and superscripts sit higher
    or lower than the words around them: drawn as they are, an underline breaks at every formula.
    Boxes belong to one line when their middles are close (within 0.65 of the taller height, while
    the next line is about 1.2 heights away) and they are no more than a height apart sideways (so
    two columns of text stay apart). Each line spans its boxes from left to right, at the height
    of the text most of it is made of. */
export function mergeLines(boxes: Box[]): Box[] {
  const lines: { boxes: Box[]; left: number; right: number; top: number; bottom: number }[] = [];
  for (const b of boxes) {
    const h = b.bottom - b.top;
    const mid = (b.top + b.bottom) / 2;
    const line = lines.find((l) => {
      const lh = l.bottom - l.top;
      const tall = Math.max(lh, h);
      return Math.abs(mid - (l.top + l.bottom) / 2) < 0.65 * tall
        && b.left <= l.right + tall && b.right >= l.left - tall;
    });
    if (!line) {
      lines.push({ boxes: [b], left: b.left, right: b.right, top: b.top, bottom: b.bottom });
      continue;
    }
    line.boxes.push(b);
    line.left = Math.min(line.left, b.left);
    line.right = Math.max(line.right, b.right);
    Object.assign(line, band(line.boxes));
  }
  return lines.map(({ left, right, top, bottom }) => ({ left, top, right, bottom }));
}

/** Lines of a selection with the parts of display maths joined to their equation.
    Limits of a sum, scripts, the bar of a root and big delimiters sit above or below an
    equation's main row and come out of mergeLines as lines of their own. A part is less than half
    as wide as the row it belongs to, lies within it sideways (give or take half a height) and
    either overlaps it or is smaller type less than half a height away: a paragraph's lines (same
    size, apart) never join. Each row and its parts become one block, and a block is then joined
    by what is level with it and less than two heights away (the rest of a row broken at a big
    sum sign) or by a small part that overlaps it. Plain text is never joined sideways, so two
    columns stay apart. */
export function joinDisplayMath(lines: Box[]): Box[] {
  const n = lines.length;
  const up = lines.map((_, i) => i);
  const find = (i: number): number => (up[i] === i ? i : (up[i] = find(up[i])));
  const width = (b: Box) => b.right - b.left;
  const height = (b: Box) => b.bottom - b.top;
  for (let i = 0; i < n; i++) {
    const a = lines[i];
    for (let j = 0; j < n; j++) {
      const p = lines[j];
      const h = height(p);
      if (i === j || width(a) >= width(p) / 2) continue;
      if (a.left < p.left - h / 2 || a.right > p.right + h / 2) continue;
      const gap = Math.max(a.top - p.bottom, p.top - a.bottom);
      if (gap < 0 || (height(a) < 0.85 * h && gap < h / 2)) { up[find(i)] = find(j); break; }
    }
  }
  const groups = new Map<number, { box: Box; size: number }>();
  for (let i = 0; i < n; i++) {
    const b = lines[i], g = groups.get(find(i));
    if (!g) { groups.set(find(i), { box: { ...b }, size: 1 }); continue; }
    g.size++;
    g.box = { left: Math.min(g.box.left, b.left), top: Math.min(g.box.top, b.top),
      right: Math.max(g.box.right, b.right), bottom: Math.max(g.box.bottom, b.bottom) };
  }
  const blocks = [...groups.values()];
  for (let joined = true; joined;) {
    joined = false;
    for (const a of blocks) {
      if (a.size < 2) continue;
      const k = blocks.findIndex((b) => {
        if (b === a) return false;
        const level = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
        const apart = Math.max(b.box.left - a.box.right, a.box.left - b.box.right);
        const h = Math.min(height(a.box), height(b.box));
        if (level >= h / 2 && apart < 2 * h) return true;
        // a part that only fits the whole block (the top of a big sum sign over a row split at it)
        return level > 0 && width(b.box) < width(a.box) / 2
          && b.box.left >= a.box.left - h / 2 && b.box.right <= a.box.right + h / 2;
      });
      if (k < 0) continue;
      const b = blocks[k];
      a.box = { left: Math.min(a.box.left, b.box.left), top: Math.min(a.box.top, b.box.top),
        right: Math.max(a.box.right, b.box.right), bottom: Math.max(a.box.bottom, b.box.bottom) };
      a.size += b.size;
      blocks.splice(k, 1);
      joined = true;
      break;
    }
  }
  return blocks.map((g) => g.box);
}

const WORD = /[\p{L}\p{N}\p{M}_'’]/u;
const SPACE = /\s/;

/** The start of a selection moved to the start of its word, past any spaces it begins with.
    `limit` is where the selection ends when it ends in the same text. */
export function wordStart(text: string, i: number, limit = text.length): number {
  while (i < limit && SPACE.test(text[i])) i++;
  if (i < text.length && WORD.test(text[i])) while (i > 0 && WORD.test(text[i - 1])) i--;
  return i;
}

/** The end of a selection moved to the end of its word, before any spaces it ends with.
    `limit` is where the selection starts when it starts in the same text. */
export function wordEnd(text: string, i: number, limit = 0): number {
  while (i > limit && SPACE.test(text[i - 1])) i--;
  if (i > 0 && WORD.test(text[i - 1])) while (i < text.length && WORD.test(text[i])) i++;
  return i;
}
