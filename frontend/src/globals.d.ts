// Hooks the pages put on `window` for other tabs, other modules and the browser tests.
import type ForceGraph from 'force-graph';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { Attached } from './ai/context.js';
import type { PageWrapper } from './viewer/viewer.js';

/** What the PDF viewer (viewer.ts) offers its add-ons. */
export interface ZcViewer {
  readonly pdfDoc: PDFDocumentProxy | null;
  readonly scale: number;
  container: HTMLElement;
  /** Pages that have a canvas now (for the browser checklists). */
  renderedPages?(): number[];
  /** Open the PDF's own full-document text search (also called from the app shell). */
  find?(): void;
  /** Print the PDF itself, not the viewer's page (fileActions.ts; also called from the app shell). */
  print?(): Promise<void>;
  /** Download the PDF (fileActions.ts). */
  download?(): Promise<void>;
}

/** The app's tabs (tabs/tabs.ts), called by a viewer inside one of them (viewer/inTab.ts) and
 *  read by the browser tests. */
export interface ZcTabs {
  /** Handles a tab key (next tab, close tab…); true when it did. */
  shortcut(e: KeyboardEvent): boolean;
  /** Open a PDF in an app tab (a citation clicked in a viewer tab). */
  open(pdf: { key: string; url: string; title: string; spot: { page?: number | null; q?: string }; newTab: boolean }): void;
  /** The pointer went down inside a tab's viewer. */
  touched(): void;
  /** This window, among those a tab can be dragged between (for the browser tests). */
  win: string;
  /** The tabs as shown, for the browser tests. */
  list(): { id: string; kind: string; title: string; url: string; key: string; active: boolean; loaded: boolean; preview: boolean }[];
}

/** The part of Mermaid we call. */
export interface Mermaid {
  initialize(options: { startOnLoad: boolean; securityLevel: string; theme: string }): void;
  render(id: string, code: string): Promise<{ svg: string }>;
}

declare global {
  /** The viewer's page events (viewer.ts), heard by its add-ons. */
  interface DocumentEventMap {
    'zc:pagecreated': CustomEvent<{ wrapper: PageWrapper; page: PDFPageProxy }>;
    'zc:pagerendered': CustomEvent<{ wrapper: PageWrapper; page: PDFPageProxy; num: number }>;
    'zc:textlayerrendered': CustomEvent<{ wrapper: PageWrapper; page: PDFPageProxy; num: number }>;
    /** An annotation tool was chosen; the annotations add-on sets its colour and size. */
    'zc:toolchange': CustomEvent<{ tool: string }>;
  }
  /** A long press on a touch screen (ui/longpress.ts). */
  interface HTMLElementEventMap {
    'zc:longpress': CustomEvent<{ x: number; y: number }>;
  }

  interface Window {
    /** Mermaid (vendor/mermaid/mermaid.min.js), loaded when a note has a diagram (richRender.ts). */
    mermaid?: Mermaid;
    /** pdf.js (vendor/pdfjs/pdf.min.mjs), set by viewer/pdfjs.ts before the viewer's other modules run. */
    pdfjsLib?: typeof import('pdfjs-dist');
    zcViewer?: ZcViewer;
    /** Points this viewer tab at another spot (notesBridge.ts); other app tabs call it (api.ts). */
    zcViewerGoto?: (to: { page?: number | string | null; q?: string | null; rect?: string | null }) => void;
    zcViewerBridge?: unknown;   // for the browser tests
    /** links.ts: Back/Forward between spots in the PDF; jumpRecorded is used by notesBridge.ts. */
    zcLinks?: { jumpRecorded?: (run: () => unknown, href: string) => void; [k: string]: unknown };
    /** force-graph (vendor/force-graph/force-graph.min.js), loaded when a graph is shown (forceGraph.ts). */
    ForceGraph?: typeof ForceGraph;
    /** The open note (notes/notesView.ts), read-only, for the browser tests. */
    zcNotes?: { text(): string | null; path(): string | null; cursor(): number | null; focused(): boolean };
    /** The notes graphs (notesGraph.ts), for the browser tests. */
    zcGraph?: unknown;
    /** The change feed's poll and state (changes.ts), for the browser tests. */
    zcChanges?: { poll(): Promise<void>; state(): { seq: number | null; epoch: string | null; pending: string[] } };
    /** The plugins whose frontend is loaded (plugins/host.ts), for the browser tests. */
    zcPlugins?: { loaded(): string[]; sync(): Promise<void> };
    /** The phone layout (phone/main.ts), for tests: the tab shown, and choosing one. */
    zcPhone?: { tab(): string; select(tab: 'library' | 'notes' | 'pin' | 'plugins'): void };
    /** The app's tabs (tabs/tabs.ts). */
    zcTabs?: ZcTabs;
    /** Ask AI in the app (ai/appHost.ts): open the window's panel, adding context; a viewer tab calls it. */
    zcAskAi?: (add?: Attached) => void;
    /** What this viewer shows, as context Ask AI can add: the paper at its page, the words selected (notesBridge.ts). */
    zcViewerHere?: () => Attached[];
    /** The open PDF's annotations (viewer/annotations.ts), read-only, for the browser tests. */
    zcAnnotations?: { ready: Promise<void>; list(): unknown[]; attachment(): number | null; refresh(): Promise<void> };
  }
}

