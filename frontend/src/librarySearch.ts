// The library search, on the device: what the app uses while Synapse cannot be reached (offline
// use, docs/offline.md). It follows backend/library/search.py on the saved library list: terms
// (AND, "quoted phrases", -excluded) and the filters tag:, folder:, type:, year:, added:,
// has:, is:review, author:, title:, journal:, doi:, key:. What it cannot do offline: the text of
// PDFs (fulltext mode searches the metadata), abstracts (the saved list has none) and plugins' filters.
import type { Item } from './types.js';

export interface SearchContext {
  /** Fields searched in basic mode, and in the other modes. */
  basicKeys: string[];
  allKeys: string[];
  /** item_type → its label */
  typeLabels: Record<string, string>;
  /** folder id → the names from the root down */
  folderPaths: Record<number, string[]>;
  /** Items with a note (has:note), when known. */
  notedIds?: Set<string>;
  /** Today, for added:14d (tests set it). */
  now?: Date;
}

const FILTER_KEYS = new Set(['tag', 'tags', 'folder', 'type', 'year', 'added', 'has', 'is', 'author', 'title', 'journal', 'doi', 'key']);
const FIELD_ALIASES: Record<string, string> = { author: 'authors', key: 'citation_key', journal: 'journal', title: 'title', doi: 'doi' };
const TOKEN = /(-?)(?:([A-Za-z_][A-Za-z0-9_.-]{0,63}):)?(?:"([^"]*)"|(\S+))/g;
const DATE = String.raw`\d{4}(?:-\d{2}(?:-\d{2})?)?`;
const REVIEW_JOURNAL = /reviews? of |annual review|reports on progress|physics reports|advances in physics|nature reviews|computing surveys|surveys? in /i;
const REVIEW_TITLE = /\b(review|tutorial|lecture notes|introduction to|primer|overview|colloquium|a guide to|survey)\b/i;

/** Lower case, without accents, spaces collapsed (as ``normalize`` in search.py). */
export function normalize(s: unknown): string {
  return String(s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
}

interface Term { value: string; neg: boolean; field: string | null }

function parse(q: string): Term[] {
  const out: Term[] = [];
  for (const m of q.matchAll(TOKEN)) {
    let field: string | null = m[2] ?? null;
    let value = m[3] ?? m[4];
    if (field && !FILTER_KEYS.has(field.toLowerCase())) { value = `${field}:${value}`; field = null; }
    if (value === undefined || value === '' || value === '-') continue;
    out.push({ value, neg: !!m[1], field: field ? field.toLowerCase() : null });
  }
  return out;
}

function yearMatches(value: unknown, spec: string): boolean {
  const m = /\d{4}/.exec(String(value ?? ''));
  if (!m) return false;
  const y = Number(m[0]);
  spec = spec.replace(/\s/g, '');
  let r: RegExpExecArray | null;
  if ((r = /^(\d{4})-(\d{4})$/.exec(spec))) return Number(r[1]) <= y && y <= Number(r[2]);
  if ((r = /^(\d{4})-$/.exec(spec))) return y >= Number(r[1]);
  if ((r = /^-(\d{4})$/.exec(spec))) return y <= Number(r[1]);
  if ((r = /^(>=|<=|>|<)(\d{4})$/.exec(spec))) return compare(y, r[1], Number(r[2]));
  return /^\d+$/.test(spec) && y === Number(spec);
}

function compare<T>(a: T, op: string, b: T): boolean {
  return op === '>' ? a > b : op === '<' ? a < b : op === '>=' ? a >= b : a <= b;
}

function addedMatches(value: unknown, spec: string, now: Date): boolean {
  const d = String(value ?? '').slice(0, 10);
  if (!d) return false;
  spec = spec.replace(/\s/g, '');
  let r: RegExpExecArray | null;
  if ((r = /^(\d{1,4})([dw])$/.exec(spec))) {
    const since = new Date(now.getTime() - Number(r[1]) * (r[2] === 'w' ? 7 : 1) * 86400_000);
    return d >= since.toISOString().slice(0, 10);
  }
  if ((r = new RegExp(`^(${DATE})\\.\\.(${DATE})$`).exec(spec))) return r[1] <= d.slice(0, r[1].length) && d.slice(0, r[2].length) <= r[2];
  if ((r = new RegExp(`^(>=|<=|>|<)(${DATE})$`).exec(spec))) return compare(d.slice(0, r[2].length), r[1], r[2]);
  if (new RegExp(`^${DATE}$`).test(spec)) return d.startsWith(spec);
  return false;
}

function isReview(p: Item): boolean {
  const pages = /^\s*(\d{1,5})\s*[-–—]+\s*(\d{1,5})\s*$/.exec(String(p.pages ?? ''));
  return REVIEW_JOURNAL.test(String(p.journal ?? '')) || REVIEW_TITLE.test(String(p.title ?? ''))
    || (!!pages && p.item_type === 'journalArticle' && Number(pages[2]) - Number(pages[1]) + 1 >= 40);
}

function filterMatches(p: Item, field: string, value: string, ctx: SearchContext): boolean {
  const v = normalize(value);
  if (field === 'tag' || field === 'tags') {
    const tags = (p.tags || []).map(normalize);
    return v === 'none' ? !tags.length : tags.includes(v);
  }
  if (field === 'folder') {
    const fids = p.folder_ids || [];
    if (v === 'none' || v === 'unfiled') return !fids.length;
    const want = v.split('/').map((x) => x.trim()).filter(Boolean);
    return fids.some((fid) => {
      const path = (ctx.folderPaths[fid] || []).map(normalize);
      return v.includes('/') ? want.every((w, i) => path[i] === w) : path.includes(v);
    });
  }
  if (field === 'type') {
    const key = String(p.item_type || '');
    const names = [normalize(key), normalize(ctx.typeLabels[key] || '')];
    const whole = Object.entries(ctx.typeLabels).some(([k, l]) => normalize(k) === v || normalize(l) === v);
    return whole ? names.includes(v) : names[0].startsWith(v) || names[1].startsWith(v) || names[1].includes(v);
  }
  if (field === 'year') return yearMatches(p.year, value);
  if (field === 'added') return addedMatches(p.date_added, value, ctx.now || new Date());
  if (field === 'is') return v === 'review' && isReview(p);
  if (field === 'has') {
    if (v === 'note' || v === 'notes') return !!ctx.notedIds?.has(p.id);
    if (v === 'pdf' || v === 'attachment' || v === 'file') return !!p.attachments?.length;
    if (v === 'tag' || v === 'tags') return !!p.tags?.length;
    if (v === 'folder' || v === 'folders') return !!p.folder_ids?.length;
    return String(p[FIELD_ALIASES[v] || v] ?? '').trim() !== '';
  }
  return normalize(p[FIELD_ALIASES[field] || field]).includes(v);
}

function haystack(p: Item, mode: string, ctx: SearchContext): string {
  const keys = mode === 'basic' ? ctx.basicKeys : ctx.allKeys;
  const parts = keys.map((k) => String(p[k] ?? ''));
  if (mode !== 'basic') parts.push(...(p.attachments || []).map((a) => a.name || ''), ...(p.tags || []));
  return normalize(parts.join(' \u0001 '));
}

function searchOne(items: Item[], query: string, mode: string, ctx: SearchContext): Item[] {
  const parsed = parse(query);
  if (!parsed.length) return items;
  const filters = parsed.filter((t) => t.field);
  const terms = parsed.filter((t) => !t.field);
  let out = filters.length ? items.filter((p) => filters.every((f) => filterMatches(p, f.field!, f.value, ctx) !== f.neg)) : items;
  if (!terms.length) return out;
  out = out.filter((p) => {
    const h = haystack(p, mode, ctx);
    return terms.every((t) => h.includes(normalize(t.value)) !== t.neg);
  });
  return out;
}

/** The items matching ``query`` in ``mode`` (basic, all, fulltext), in the order given. */
export function searchItems(items: Item[], query: string, mode: string, ctx: SearchContext): Item[] {
  return searchOne(items, query, mode, ctx);
}
