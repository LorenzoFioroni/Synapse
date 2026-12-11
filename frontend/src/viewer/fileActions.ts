// Download and Print for the open PDF (toolbar buttons, and ⌘/Ctrl+P here or in the app around
// this viewer). Both use the bytes pdf.js has already loaded, so they work offline and print the
// document itself: the browser's own print of this page would print the toolbar and only the
// pages drawn so far.
import { downloadBlob, isMac, modKey, pdfFileName } from '../util.js';

// Safari (macOS and every iOS browser) prints the page around a PDF frame, or nothing: there the
// PDF opens in a tab of its own, whose Print prints the document.
const ua = navigator.userAgent;
const printsFramedPdf = !(/iPhone|iPad|iPod/.test(ua) || (isMac && navigator.maxTouchPoints > 1)
  || (/Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Firefox\//.test(ua)));

function fileName(): string {
  const params = new URLSearchParams(location.search);
  const file = params.get('file') || '';
  const last = decodeURIComponent(file.split('?')[0].split('/').pop() || '');
  return pdfFileName(params.get('title') || (/\.pdf$/i.test(last) ? last : ''));
}

async function pdfBlob(): Promise<Blob | null> {
  const doc = window.zcViewer?.pdfDoc;
  if (!doc) return null;   // still loading
  return new Blob([await doc.getData() as BlobPart], { type: 'application/pdf' });
}

export async function downloadPdf(): Promise<void> {
  const blob = await pdfBlob();
  if (blob) downloadBlob(blob, fileName());
}

let printFrame: HTMLIFrameElement | null = null;
let printUrl = '';

export async function printPdf(): Promise<void> {
  // Opened now, in the click or key press: a window opened after the await would be blocked.
  const tab = printsFramedPdf ? null : window.open('', '_blank');
  const blob = await pdfBlob();
  if (!blob) { tab?.close(); return; }
  if (printUrl) URL.revokeObjectURL(printUrl);   // the previous print is done with it
  printUrl = URL.createObjectURL(blob);
  if (!printsFramedPdf) {
    if (tab) tab.location.href = printUrl;
    else location.href = printUrl;   // no new tab allowed (an installed web app on iOS)
    return;
  }
  printFrame?.remove();
  const frame = printFrame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  // Not display:none: Chrome does not load the PDF of a frame that is not rendered.
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
  frame.addEventListener('load', () => {
    const w = frame.contentWindow;
    if (!w) return;
    // Chrome's PDF viewer is ready a moment after the frame's load event.
    setTimeout(() => { try { w.focus(); w.print(); } catch { window.open(printUrl, '_blank'); } }, 100);
  }, { once: true });
  frame.src = printUrl;
  document.body.appendChild(frame);
}

export function initFileActions(): void {
  document.getElementById('pdf-download')?.addEventListener('click', () => { void downloadPdf(); });
  document.getElementById('pdf-print')?.addEventListener('click', () => { void printPdf(); });
  // Captured before the annotation tools and pdf.js see the key.
  document.addEventListener('keydown', (e) => {
    if (modKey(e) && !e.shiftKey && !e.altKey && e.code === 'KeyP') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) void printPdf();
    }
  }, true);
  if (window.zcViewer) {
    window.zcViewer.print = printPdf;
    window.zcViewer.download = downloadPdf;
  }
}
