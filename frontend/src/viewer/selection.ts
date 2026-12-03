// The text selection on the pages, drawn by the viewer instead of the browser.
// The text layer is one transparent span per run of text, each stretched to the width of the
// words under it. The browser paints the selection of every span separately: neighbouring spans
// overlap (darker stripes where the translucent colour is painted twice), leave gaps between
// words, and differ in height, so a selected line looks ragged. Here the native colour is hidden
// and each selected line is painted as one even band (mergeLines, as for highlights); a display
// equation is painted as one block (joinDisplayMath).
// Also the pdf.js "endOfContent" trick: while dragging over the blank parts of a page, the pointer
// lands on an unselectable block instead of the layer itself, so the selection does not jump to
// the start or end of the page.
import { type Box, joinDisplayMath, mergeLines } from './annotations/lines.js';

const LAYER = 'zc-selection';

/** The boxes of the selected text in each page wrapper (client coordinates). */
function selectedBoxes(range: Range): Map<HTMLElement, Box[]> {
  const pages = new Map<HTMLElement, Box[]>();
  const root = range.commonAncestorContainer;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (range.intersectsNode(n) && n.parentElement?.closest('.textLayer')
      ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const part = document.createRange();
  // a selection inside one text node has the node itself as its common ancestor
  const nodes: Node[] = root.nodeType === Node.TEXT_NODE ? [root] : [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  for (const n of nodes) {
    if (!n.parentElement?.closest('.textLayer')) continue;
    const len = n.textContent?.length ?? 0;
    part.setStart(n, n === range.startContainer ? range.startOffset : 0);
    part.setEnd(n, n === range.endContainer ? range.endOffset : len);
    if (part.collapsed) continue;
    const wrapper = n.parentElement!.closest<HTMLElement>('.page-wrapper');
    if (!wrapper) continue;
    let boxes = pages.get(wrapper);
    if (!boxes) pages.set(wrapper, boxes = []);
    for (const r of part.getClientRects()) {
      if (r.width >= 0.5 && r.height >= 0.5) boxes.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
  }
  return pages;
}

function clear(): void {
  document.querySelectorAll('.' + LAYER).forEach((n) => n.remove());
  document.body.classList.remove('zc-drawn-selection');
}

function draw(): void {
  clear();
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  if (!document.getElementById('pdf-container')?.contains(range.commonAncestorContainer)) return;
  const pages = selectedBoxes(range);
  if (!pages.size) return;
  for (const [wrapper, boxes] of pages) {
    if (!boxes.length) continue;
    const wr = wrapper.getBoundingClientRect();
    if (!wr.width || !wr.height) continue;
    const layer = document.createElement('div');
    layer.className = LAYER;
    // in percent of the page, so zooming (and a pinch's CSS scaling) keeps the bands in place
    const pc = (v: number, of: number) => `${(v / of) * 100}%`;
    for (const b of joinDisplayMath(mergeLines(boxes))) {
      const band = document.createElement('div');
      Object.assign(band.style, {
        left: pc(b.left - wr.left, wr.width), top: pc(b.top - wr.top, wr.height),
        width: pc(b.right - b.left, wr.width), height: pc(b.bottom - b.top, wr.height),
      });
      layer.appendChild(band);
    }
    // under the text layer and the annotations, over the page image
    const text = wrapper.querySelector('.textLayer');
    if (text) wrapper.insertBefore(layer, text); else wrapper.appendChild(layer);
  }
  document.body.classList.add('zc-drawn-selection');
}

document.addEventListener('selectionchange', draw);

// endOfContent, as pdf.js's own viewer adds it (pdf_viewer.css styles it)
document.addEventListener('zc:textlayerrendered', (e) => {
  const { wrapper } = (e as CustomEvent<{ wrapper: HTMLElement }>).detail;
  const text = wrapper.querySelector('.textLayer');
  if (!text || text.querySelector(':scope > .endOfContent')) return;
  const end = document.createElement('div');
  end.className = 'endOfContent';
  text.appendChild(end);
});
document.addEventListener('pointerdown', (e) => {
  (e.target as Element | null)?.closest?.('.textLayer')?.classList.add('selecting');
});
const stopSelecting = () => document.querySelectorAll('.textLayer.selecting').forEach((t) => t.classList.remove('selecting'));
document.addEventListener('pointerup', stopSelecting);
document.addEventListener('pointercancel', stopSelecting);
window.addEventListener('blur', stopSelecting);
