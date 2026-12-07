// Data layer: the app state, the calls to the server and the save/edit flow.
// Nothing here touches the DOM except the save button's disabled state.

import { $, api, toast } from './ui.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export const S = {
  path: '',
  raw: '',
  savedRaw: '',
  hash: '',
  data: null,
  style: null,
  parseError: null,
  rawInvalid: false,
  rawError: '',
  // The raw text area holds text that has not been validated into `raw` yet.
  rawDraftDirty: false,
  template: '',
  templatePath: '',
  mtime: null,
  size: null,
  activeProvider: null,
  activeRoot: null,
  tab: 'providers',
};

/** True when anything in the editor differs from the file on disk. */
export const hasUnsaved = () => S.raw !== S.savedRaw || S.rawDraftDirty;

/** Model fetcher: fetched rows, their selection, session hosts, details cache. */
export const F = { source: '', models: [], checked: new Set(), filter: '', hosts: new Set(), details: new Map() };

/** Model drawer: what is being edited and which limits were typed by hand. */
export const D = { providerId: null, originalKey: '', isNew: false, hosts: new Set(), manual: { context: false, output: false }, snapshot: null };

// ---------------------------------------------------------------------------
// Change events
// ---------------------------------------------------------------------------

// Views never call each other's render functions: they announce what changed and
// app.js decides what to redraw, which keeps the module graph acyclic.
const listeners = new Map();

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
}

export function emit(event = 'change', payload) {
  for (const fn of listeners.get(event) || []) {
    try {
      fn(payload);
    } catch (err) {
      console.error(err);
      toast(err.message, 'error');
    }
  }
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export async function loadState() {
  const st = await api('/api/state');
  if (!st.ok) throw new Error(st.error || 'Не удалось прочитать конфиг');
  Object.assign(S, {
    path: st.path,
    raw: st.raw,
    savedRaw: st.raw,
    hash: st.hash,
    data: st.data,
    style: st.style,
    parseError: st.parseError,
    template: st.template,
    templatePath: st.templatePath,
    mtime: st.mtime,
    size: st.size,
    rawInvalid: Boolean(st.parseError),
    rawError: st.parseError?.message || '',
    rawDraftDirty: false,
  });
  const ids = Object.keys(S.data?.provider || {});
  if (!ids.includes(S.activeProvider)) S.activeProvider = ids[0] || null;
  if (S.activeRoot && !(S.activeRoot in (S.data || {}))) S.activeRoot = null;
  emit('loaded');
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

export async function save(force = false) {
  if (S.rawInvalid) {
    toast('В файле ошибка JSON — сначала исправьте её', 'error');
    return;
  }
  const btn = $('#btnSave');
  btn.disabled = true;
  try {
    const r = await api('/api/save', { raw: S.raw, baseHash: S.hash, force });
    if (r.conflict) {
      if (confirm('Файл на диске изменился с момента загрузки.\n\nПерезаписать его своими изменениями?')) return await save(true);
      await loadState();
      toast('Загружено состояние с диска', 'warn');
      return;
    }
    if (!r.ok) {
      toast(r.error, 'error', 7000);
      return;
    }
    Object.assign(S, { raw: r.raw, savedRaw: r.raw, hash: r.hash, mtime: Date.now(), size: new Blob([r.raw]).size, rawDraftDirty: false });
    emit('saved');
    toast('Сохранено', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = S.rawInvalid;
  }
}

export async function discard() {
  if (!hasUnsaved()) return;
  if (!confirm('Отменить все несохранённые изменения?')) return;
  await loadState();
  toast('Изменения отменены', 'warn');
}

export async function reload() {
  if (hasUnsaved() && !confirm('Перечитать файл с диска? Несохранённые изменения будут потеряны.')) return;
  await loadState();
  toast('Файл перечитан', 'ok');
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

/**
 * Applies one edit to the parsed config and patches the source text.
 * `opts.render === false` keeps the current pane markup, so the field being
 * typed in does not lose focus.
 *
 * Edits are serialized: two quick changes (a debounced field plus its blur, or
 * two buttons) would otherwise both patch the same `S.raw` and the later answer
 * would overwrite the earlier one. The queue makes each edit start from the
 * text the previous one produced.
 */
let mutationQueue = Promise.resolve();

export function mutate(fn, opts = {}) {
  const run = mutationQueue.then(() => applyMutation(fn, opts));
  mutationQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function applyMutation(fn, opts) {
  if (!S.data) return false;
  const next = structuredClone(S.data);
  try {
    fn(next);
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
  try {
    const r = await api('/api/patch', { raw: S.raw, data: next });
    if (!r.ok) {
      toast(r.error || 'Не удалось применить правку', 'error', 7000);
      return false;
    }
    Object.assign(S, { raw: r.raw, data: r.data, style: r.style, parseError: null, rawInvalid: false, rawError: '' });
    emit('change', opts);
    return true;
  } catch (err) {
    toast(err.message, 'error', 7000);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Template
// ---------------------------------------------------------------------------

export async function saveTemplate(text) {
  const r = await api('/api/template', { raw: text });
  if (!r.ok) return toast(r.error, 'error');
  S.template = r.raw;
  toast('Шаблон сохранён', 'ok');
}

/** Re-reads the template from disk; it can change outside this page. */
export async function loadTemplate() {
  const r = await api('/api/template');
  if (r.ok && typeof r.raw === 'string') S.template = r.raw;
}

export async function restoreTemplate() {
  if (!confirm('Вернуть конфиг к шаблону?\n\nВсе провайдеры и модели, которых нет в шаблоне, исчезнут. Правки не отменить.')) return;
  const r = await api('/api/template/restore', { baseHash: S.hash });
  if (r.conflict) {
    toast('Файл на диске изменился — перечитайте его и повторите', 'warn', 7000);
    return loadState();
  }
  if (!r.ok) return toast(r.error, 'error');
  toast('Конфиг возвращён к шаблону', 'ok');
  await loadState();
}
