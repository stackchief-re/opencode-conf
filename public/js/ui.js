// DOM helpers, formatting and the shared widgets (drawer, modal, toasts).
// No project imports, so every other module can use this without a cycle.

// ---------------------------------------------------------------------------
// DOM and text
// ---------------------------------------------------------------------------

export const $ = (sel) => document.querySelector(sel);
export const $$ = (sel) => Array.from(document.querySelectorAll(sel));

export const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function fmtNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1000000) return `${(v / 1000000).toFixed(v % 1000000 === 0 ? 0 : 1)}M`;
  if (v >= 1000) return `${Math.round(v / 1000)}k`;
  return String(v);
}

/** Russian plural: plural(2, 'модель', 'модели', 'моделей'). */
export function plural(n, one, few, many) {
  const m = Math.abs(n) % 100;
  const m1 = m % 10;
  if (m > 10 && m < 20) return many;
  if (m1 > 1 && m1 < 5) return few;
  return m1 === 1 ? one : many;
}

/**
 * Delayed call with `flush()` (run now, returns the promise) and `pending()`.
 * `flush` matters for Ctrl+S: without it a save within the debounce window
 * would write the previous text.
 */
export function debounce(fn, ms) {
  let t = null;
  let lastArgs = [];
  const wrapped = (...args) => {
    lastArgs = args;
    clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...args);
    }, ms);
  };
  wrapped.pending = () => t !== null;
  wrapped.flush = () => {
    if (t === null) return undefined;
    clearTimeout(t);
    t = null;
    return fn(...lastArgs);
  };
  return wrapped;
}

/** Runs `fn` over `items` with at most `limit` concurrent calls. */
export async function mapLimit(items, limit, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let idx = cursor++; idx < items.length; idx = cursor++) await fn(items[idx], idx);
  });
  await Promise.all(workers);
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

export async function api(pathname, body) {
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(pathname, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Сервер вернул не JSON (HTTP ${res.status})`);
  }
}

export function toast(message, kind = 'info', ms = 4200) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .2s';
    setTimeout(() => el.remove(), 220);
  }, ms);
}

// ---------------------------------------------------------------------------
// Model keys
// ---------------------------------------------------------------------------

const HOST_SUFFIX = '@provider=';

export function splitModelKey(key) {
  const at = key.lastIndexOf(HOST_SUFFIX);
  if (at === -1) return { id: key, host: '' };
  return { id: key.slice(0, at), host: key.slice(at + HOST_SUFFIX.length) };
}

export const modelKey = (id, host) => (host ? `${id}${HOST_SUFFIX}${host}` : id);

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Finds the limits the provider reports for one host (case-insensitive). */
export function pickHostEntry(details, host) {
  const wanted = String(host || '').trim().toLowerCase();
  if (!wanted || !details) return null;
  return (details.hosts || []).find((h) => String(h.name).toLowerCase() === wanted) || null;
}

/** Empty input means "no manual value" — the API may fill it again. */
export function setManualLimit(target, field, value) {
  if (!target.manual) target.manual = {};
  target.manual[field] = value !== null && value !== undefined && String(value).trim() !== '';
}

export const isManualLimit = (manual, field) => Boolean(manual && manual[field]);

/** Parses a limit input: positive digits only, anything else is rejected. */
export function parseLimitInput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { value: null, error: null };
  if (!/^\d+$/.test(text)) return { value: null, error: 'целое число' };
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return { value: null, error: 'положительное число' };
  return { value, error: null };
}

/** One editable limit cell: value, manual marker and a reset-to-API button. */
export function limitCellHtml(cell, model, field) {
  const value = model[field];
  const manual = isManualLimit(model.manual, field);
  const empty = value === null || value === undefined;
  const title = manual ? 'Заполнено вручную' : value ? `Из API: ${value}` : 'Из API не получено';
  return `<div class="limit-cell ${manual ? 'manual' : ''} ${empty ? 'fillable' : ''}" data-cell="${cell}">
    <input class="mini-input" data-act="${cell}" value="${value ?? ''}" placeholder="auto"
      inputmode="numeric" spellcheck="false" title="${title}" />
    <span class="reset" data-act="${cell}-reset" title="${manual ? 'Сбросить к значению из API' : 'Подставить значение из API'}">↺</span>
  </div>`;
}

/** Updates the manual styling of one limit cell without rebuilding the row. */
export function applyLimitCellState(tr, cell, model, field) {
  const box = tr.querySelector(`[data-cell="${cell}"]`);
  if (!box) return;
  const manual = isManualLimit(model.manual, field);
  const value = model[field];
  box.classList.toggle('manual', manual);
  // An empty field can be filled from the API, so keep the button reachable.
  box.classList.toggle('fillable', value === null || value === undefined);
  const input = box.querySelector('input');
  if (input) input.title = manual ? 'Заполнено вручную' : value ? `Из API: ${value}` : 'Из API не получено';
}

// ---------------------------------------------------------------------------
// Styling helpers
// ---------------------------------------------------------------------------

const AVATAR_CLASSES = ['a1', 'a2', 'a3', 'a4'];

export function avatarClass(id) {
  let sum = 0;
  for (const ch of String(id)) sum += ch.charCodeAt(0);
  return AVATAR_CLASSES[sum % AVATAR_CLASSES.length];
}

/** "deepseek/deepseek-v4.1-flash-1017: контекст 1M → 900k" style summary of a limit change. */
export const describeLimitChange = (field, from, to) => `${field === 'context' ? 'контекст' : 'выход'} ${fmtNum(from)} → ${fmtNum(to)}`;

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

// Drawer and modal can be open at once, so the focus to restore is a stack.
const focusStack = [];

const rememberFocus = () => focusStack.push(document.activeElement instanceof HTMLElement ? document.activeElement : null);

function restoreFocus() {
  const el = focusStack.pop();
  if (el && el.isConnected) el.focus();
}

/** Focuses the first thing worth typing in, else the primary button. */
function focusFirst(root) {
  const target = root.querySelector('input, textarea, select, button.primary, button');
  target?.focus();
}

export function openModal(title, html) {
  rememberFocus();
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  $('#modal').classList.add('on');
  $('#modalScrim').classList.add('on');
  focusFirst($('#modalBody'));
}

export function closeModal() {
  const wasOpen = $('#modal').classList.contains('on');
  $('#modal').classList.remove('on');
  $('#modalScrim').classList.remove('on');
  if (wasOpen) restoreFocus();
}

// ---------------------------------------------------------------------------
// Model drawer shell
// ---------------------------------------------------------------------------

export function openDrawer() {
  rememberFocus();
  $('#drawer').classList.add('on');
  $('#scrim').classList.add('on');
}

export function closeDrawer() {
  const wasOpen = $('#drawer').classList.contains('on');
  $('#drawer').classList.remove('on');
  $('#scrim').classList.remove('on');
  if (wasOpen) restoreFocus();
}
