// JSONC engine: parse, detect the file style, patch the text, format it.
//
// Built on jsonc-parser — the scanner/parser VS Code uses (vendored, see
// ./vendor/jsonc). It reports an offset for every node, so an edit rewrites only
// the bytes it must: comments, key order, indentation, EOL and BOM of the rest
// of the file stay exactly as they were.
//
//   parseWithStyle(text) -> { data, style }        // throws { message, pos }
//   patchText(text, data) -> { raw, changed }      // minimal edit to reach `data`
//   formatText(text) -> text                       // re-indent, comments survive

import {
  parseTree,
  getNodeValue,
  findNodeAtLocation,
  printParseErrorCode,
  modify,
  applyEdits,
  format as formatEdits,
} from './vendor/jsonc/main.js';

const BOM = '\uFEFF';
const bomOf = (text) => (text.startsWith(BOM) ? BOM : '');
const bodyOf = (text) => (text.startsWith(BOM) ? text.slice(1) : text);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

// ---------------------------------------------------------------------------
// Style
// ---------------------------------------------------------------------------

/**
 * Indentation (a tab or N spaces), line endings, final newline and BOM of the
 * file. Comment lines are skipped: a `//   - item` must not vote for 3 spaces.
 */
export function detectStyle(text) {
  const indents = [];
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (inBlock) {
      if (!trimmed.includes('*/')) continue;
      inBlock = false;
    }
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true;
      continue;
    }
    const indent = line.match(/^(\t+| +)\S/);
    if (indent) indents.push(indent[1]);
  }

  let indent = '  ';
  if (indents.length) {
    const tabs = indents.filter((s) => s[0] === '\t').length;
    if (tabs >= indents.length / 2) indent = '\t';
    // One level is the smallest indentation present; deeper lines only add to it.
    else indent = ' '.repeat(Math.min(Math.max(Math.min(...indents.map((s) => s.length)), 1), 8));
  }

  return {
    indent,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
    finalNewline: text.endsWith('\n'),
    bom: text.startsWith(BOM),
  };
}

/** Formatting options in the shape jsonc-parser expects. */
const fmtOf = (style) => ({
  tabSize: style.indent === '\t' ? 1 : style.indent.length,
  insertSpaces: style.indent !== '\t',
  eol: style.eol,
});

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parses JSONC (comments, trailing commas) and reports the file style.
 * Throws an Error with `pos` set to the offset of the first syntax error.
 */
export function parseWithStyle(text) {
  const errors = [];
  const tree = parseTree(bodyOf(text), errors, { allowTrailingComma: true });
  if (errors.length) {
    const first = errors[0];
    const error = new Error(`${printParseErrorCode(first.error)} (position ${first.offset})`);
    error.pos = first.offset;
    throw error;
  }
  return { data: getNodeValue(tree), style: detectStyle(text) };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Re-indents the whole document. Comments and key order survive. */
export function formatText(text) {
  const body = bodyOf(text);
  return bomOf(text) + applyEdits(body, formatEdits(body, undefined, fmtOf(detectStyle(text))));
}

// ---------------------------------------------------------------------------
// Patching
// ---------------------------------------------------------------------------

/** "One key renamed in place": same count, one gone, one added at the same slot. */
function findRename(oldValue, newValue) {
  const oldKeys = Object.keys(oldValue);
  const newKeys = Object.keys(newValue);
  if (!oldKeys.length || oldKeys.length !== newKeys.length) return null;
  const added = newKeys.filter((k) => !(k in oldValue));
  const removed = oldKeys.filter((k) => !(k in newValue));
  if (added.length !== 1 || removed.length !== 1) return null;
  const projected = oldKeys.map((k) => (k === removed[0] ? added[0] : k));
  return projected.every((k, i) => k === newKeys[i]) ? { from: removed[0], to: added[0] } : null;
}

/**
 * Collects the minimal set of changes that turn `oldValue` into `newValue`.
 * Each change is a path plus the new value (undefined = delete), applied to the
 * text one at a time, so every step sees the offsets of the current document.
 */
function collectChanges(oldValue, newValue, path, changes) {
  if (deepEqual(oldValue, newValue)) return;

  if (isObj(oldValue) && isObj(newValue)) {
    const rename = findRename(oldValue, newValue);
    if (rename) changes.push({ path, rename });

    // An emptied object is replaced as a whole: deleting key by key would keep
    // the blank lines that used to separate the keys.
    if (Object.keys(oldValue).length && !Object.keys(newValue).length) {
      changes.push({ path, value: {} });
      return;
    }

    for (const key of Object.keys(oldValue)) {
      if (!(key in newValue) && key !== rename?.from) changes.push({ path: [...path, key], value: undefined });
    }

    // New keys are inserted in the order the caller gave them.
    const order = Object.keys(newValue);
    for (const key of order) {
      const oldKey = rename && key === rename.to ? rename.from : key;
      if (!(oldKey in oldValue)) changes.push({ path: [...path, key], value: newValue[key], order });
      else collectChanges(oldValue[oldKey], newValue[key], [...path, key], changes);
    }
    return;
  }

  // Same-length arrays are diffed element by element, so untouched items and
  // their comments are not rewritten.
  if (Array.isArray(oldValue) && Array.isArray(newValue) && oldValue.length === newValue.length) {
    for (let i = 0; i < oldValue.length; i++) collectChanges(oldValue[i], newValue[i], [...path, i], changes);
    return;
  }

  changes.push({ path, value: newValue });
}

/** Renames a key by rewriting only its text, so the value keeps its formatting. */
function renameKey(text, path, { from, to }) {
  const valueNode = findNodeAtLocation(parseTree(text), [...path, from]);
  const keyNode = valueNode?.parent?.children?.[0];
  if (!keyNode) return text;
  return text.slice(0, keyNode.offset) + JSON.stringify(to) + text.slice(keyNode.offset + keyNode.length);
}

function applyChange(text, change, style) {
  if (change.rename) return renameKey(text, change.path, change.rename);

  const options = { formattingOptions: fmtOf(style) };
  if (change.order) {
    const key = change.path[change.path.length - 1];
    options.getInsertionIndex = (existing) => {
      for (let i = change.order.indexOf(key) + 1; i < change.order.length; i++) {
        const at = existing.indexOf(change.order[i]);
        if (at !== -1) return at;
      }
      return existing.length;
    };
  }
  return applyEdits(text, modify(text, change.path, change.value, options));
}

/**
 * Returns `text` with the smallest set of edits that turns it into `newData`.
 * @param {string} text source JSONC
 * @param {*} newData desired value
 */
export function patchText(text, newData) {
  const style = detectStyle(text);
  const changes = [];
  collectChanges(parseWithStyle(text).data, newData, [], changes);

  let body = bodyOf(text);
  for (const change of changes) body = applyChange(body, change, style);

  const raw = bomOf(text) + body;
  return { raw, changed: raw !== text };
}
