import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseWithStyle, patchText, formatText } from './lib/jsonc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** `--name value` or `--name=value` from the command line, or null. */
function arg(name) {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === `--${name}`) return args[i + 1] ?? '';
    if (args[i].startsWith(`--${name}=`)) return args[i].slice(name.length + 3);
  }
  return null;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`
  OpenCode config editor

  Usage: node server.mjs [options]

  Options:
    --port <n>     port to listen on (default 7801, or env PORT)
    --config <p>   file to edit (default env OPENCODE_CONFIG, else
                   ~/.config/opencode/opencode.jsonc)
    --no-open      do not open the browser

  Environment:
    PORT, OPENCODE_CONFIG, OPENCODE_CONFIG_DIR,
    OPENCODE_EDITOR_NO_OPEN=1 (same as --no-open)
`);
  process.exit(0);
}

const PORT = Number(process.env.PORT) || Number(arg('port')) || 7801;
const OPENCODE_HOME = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), '.config', 'opencode');
const CONFIG_PATH = arg('config') || process.env.OPENCODE_CONFIG || path.join(OPENCODE_HOME, 'opencode.jsonc');
const OPEN_BROWSER = arg('no-open') === null && process.env.OPENCODE_EDITOR_NO_OPEN !== '1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const TEMPLATE_PATH = path.join(__dirname, 'lib', 'default-template.jsonc');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8' });
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const hash = (text) => crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16);

async function readConfigText() {
  try {
    return await fsp.readFile(CONFIG_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '{ "$schema": "https://opencode.ai/config.json" }\n';
    throw err;
  }
}

async function readTemplateText() {
  try {
    return await fsp.readFile(TEMPLATE_PATH, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const text = `{\n  "$schema": "https://opencode.ai/config.json",\n  "provider": {}\n}\n`;
    await fsp.mkdir(path.dirname(TEMPLATE_PATH), { recursive: true });
    await fsp.writeFile(TEMPLATE_PATH, text, 'utf8');
    return text;
  }
}

async function writeConfig(text) {
  await fsp.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  await fsp.writeFile(CONFIG_PATH, text, 'utf8');
}

function stateOf(text) {
  try {
    const parsed = parseWithStyle(text);
    return { data: parsed.data, style: parsed.style, parseError: null };
  } catch (err) {
    return { data: null, style: null, parseError: { message: err.message, pos: err.pos ?? null } };
  }
}

/** Text plus hash plus parse state — the shape every read endpoint returns. */
async function currentState() {
  const text = await readConfigText();
  return { raw: text, hash: hash(text), ...stateOf(text) };
}

// ---------------------------------------------------------------------------
// Provider models
// ---------------------------------------------------------------------------

/** Splits a model id like "vendor/model@provider=host". */
function splitModelId(rawId) {
  const id = String(rawId);
  const at = id.lastIndexOf('@provider=');
  if (at === -1) return { id, hostedBy: '' };
  return { id: id.slice(0, at), hostedBy: id.slice(at + '@provider='.length) };
}

/** Positive number or null — keeps API payloads from leaking zeros/strings into limits. */
function positive(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** First key of `obj` holding a usable positive number. */
const pick = (obj, keys) => keys.map((k) => positive(obj?.[k])).find((v) => v !== null);

const CONTEXT_KEYS = ['context_length', 'context_window', 'contextWindow', 'max_context_tokens', 'max_input_tokens'];
const OUTPUT_KEYS = ['max_completion_tokens', 'max_output_tokens', 'max_tokens'];

/** Context/output limits, falling back to the aggregate `top_provider` block. */
function limitsOf(json) {
  return {
    context: positive(pick(json, CONTEXT_KEYS) ?? json?.top_provider?.context_length),
    output: positive(pick(json, OUTPUT_KEYS) ?? json?.top_provider?.max_completion_tokens),
  };
}

/** Normalizes a model list from various [OI]-compatible APIs. */
function normalizeModels(payload) {
  const list = [payload, payload?.data, payload?.models, payload?.result?.data].find(Array.isArray);
  if (!list) throw new Error('Response does not look like a model list (no data[] array)');
  return list
    .map((m) => {
      if (typeof m === 'string') {
        const { id, hostedBy } = splitModelId(m);
        return { id, rawId: m, hostedBy, name: null, context: null, output: null };
      }
      const rawId = m?.id || m?.name || m?.model;
      if (!rawId) return null;
      const { id, hostedBy } = splitModelId(rawId);
      return {
        id,
        rawId: String(rawId),
        hostedBy: hostedBy || m.top_provider?.name || '',
        name: m.name || m.display_name || null,
        ...limitsOf(m),
      };
    })
    .filter(Boolean);
}

/**
 * One HTTP call with a timeout; returns the raw text plus a parsed body when possible.
 * GETs are retried once on a network error or a transient 5xx — provider endpoints
 * are flaky, and a retry saves the user from clicking the button again.
 */
async function requestJson(url, { method = 'GET', apiKey, headers, body, timeoutMs = 30000 } = {}) {
  const attempts = method === 'GET' ? 2 : 1;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const result = await requestOnce(url, { method, apiKey, headers, body, timeoutMs });
      if (attempt < attempts && [502, 503, 504].includes(result.status)) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      return result;
    } catch (err) {
      lastError = err;
      // A timeout already cost the full budget; retrying it would double the wait.
      if (attempt < attempts && !err.isTimeout) await new Promise((resolve) => setTimeout(resolve, 400));
      else break;
    }
  }
  throw lastError;
}

async function requestOnce(url, { method, apiKey, headers, body, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(headers && typeof headers === 'object' ? headers : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    // The timeout covers the body too: a provider can stall mid-stream.
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { url, status: res.status, ok: res.ok, text, json, elapsedMs: Date.now() - started };
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeout = new Error(`Request to ${url} timed out after ${Math.round(timeoutMs / 1000)}s`);
      timeout.isTimeout = true;
      throw timeout;
    }
    throw new Error(`Cannot reach ${url}: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

const errorDetail = ({ text, json }) => json?.error?.message || json?.message || json?.detail || text.slice(0, 400);

async function fetchModels({ baseURL, apiKey, headers }) {
  if (!baseURL) throw new Error('Provider baseURL is not set');
  const url = baseURL.replace(/\/+$/, '') + '/models';
  const response = await requestJson(url, { apiKey, headers });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}: ${errorDetail(response)}`);
  if (!response.json) throw new Error(`Response from ${url} is not JSON`);
  return { url, models: normalizeModels(response.json) };
}

/**
 * Fetches limits for one model, per host when the provider exposes them.
 *
 * Model ids are not portable between providers: polza uses `vendor/model`,
 * plusvibe only knows the short id. So the exact id is tried first and the
 * short form (last path segment) second.
 */
async function fetchModelDetails({ baseURL, apiKey, headers, model }) {
  if (!baseURL) throw new Error('Provider baseURL is not set');
  if (!model) throw new Error('Model id is not set');
  const root = baseURL.replace(/\/+$/, '');
  const id = String(model).trim();
  const short = id.split('/').pop();
  const candidates = short && short !== id ? [id, short] : [id];

  let last = null;
  for (const candidate of candidates) {
    const url = `${root}/models/${encodeURIComponent(candidate)}`;
    const response = await requestJson(url, { apiKey, headers });
    if (response.ok && response.json) {
      const json = Array.isArray(response.json) ? response.json[0] ?? {} : response.json;
      // polza returns `providers[]`, one entry per host; plusvibe only `top_provider`.
      const hosts = Array.isArray(json.providers)
        ? json.providers
            .map((p) => ({
              name: String(p?.name || p?.id || p?.slug || '').trim(),
              context: positive(p?.context_length ?? p?.context_window ?? p?.max_input_tokens),
              output: positive(p?.max_completion_tokens ?? p?.max_output_tokens ?? p?.max_tokens),
            }))
            .filter((h) => h.name)
        : [];
      return {
        url,
        requestedId: candidate,
        ...limitsOf(json),
        topHost: json.top_provider?.name ? String(json.top_provider.name) : '',
        hosts,
      };
    }
    last = { url, ...response };
    if (response.status !== 404) break;
  }
  throw new Error(`HTTP ${last.status} from ${last.url}: ${errorDetail(last)}`);
}

/** Minimal request to /chat/completions to check whether a host actually serves a model. */
async function probeHostedBy({ baseURL, apiKey, model, hostedBy }) {
  if (!baseURL) throw new Error('Provider baseURL is not set');
  if (!model) throw new Error('Model id is not set');
  const url = baseURL.replace(/\/+$/, '') + '/chat/completions';
  const body = {
    model: hostedBy ? `${model}@provider=${hostedBy}` : model,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    stream: false,
  };
  const response = await requestJson(url, { method: 'POST', apiKey, body, timeoutMs: 60000 });
  const { json, text, ok, status, elapsedMs } = response;
  const noProviders = json?.error?.metadata?.reason === 'noProvidersFiltered' || /noProvidersFiltered/.test(text);
  return {
    url,
    sentModel: body.model,
    status,
    ok,
    elapsedMs,
    reason: noProviders ? 'noProvidersFiltered' : null,
    error: json?.error?.message || json?.message || json?.detail || (!ok ? text.slice(0, 300) : null),
  };
}

/** Resolves baseURL/apiKey/headers for a request, falling back to the provider stored in the config. */
async function resolveProvider(body = {}) {
  let { baseURL, apiKey, headers } = body;
  if (body.providerId) {
    const prov = parseWithStyle(await readConfigText()).data?.provider?.[body.providerId];
    if (!prov) throw new Error(`Provider "${body.providerId}" is not defined in the config`);
    baseURL = baseURL || prov.options?.baseURL;
    apiKey = apiKey || (typeof prov.options?.apiKey === 'string' ? prov.options.apiKey : '');
    headers = headers || prov.options?.headers;
  }
  return { baseURL, apiKey, headers };
}

/** Runs `fn` and answers { ok: true, ...result } or { ok: false, error }. */
async function attempt(res, fn) {
  try {
    return sendJson(res, 200, { ok: true, ...(await fn()) });
  } catch (err) {
    return sendJson(res, 200, { ok: false, error: err.message });
  }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const p = url.pathname;
  const post = req.method === 'POST';

  if (req.method === 'GET' && p === '/api/state') {
    const state = await currentState();
    const stat = await fsp.stat(CONFIG_PATH).catch(() => null);
    return sendJson(res, 200, {
      ok: true,
      path: CONFIG_PATH,
      exists: Boolean(stat),
      ...state,
      mtime: stat ? stat.mtimeMs : null,
      size: stat ? stat.size : null,
      template: await readTemplateText(),
      templatePath: TEMPLATE_PATH,
    });
  }

  // Cheap enough for the 2s disk poll; the hash is the one /api/save compares against.
  if (req.method === 'GET' && p === '/api/hash') {
    const text = await readConfigText();
    return sendJson(res, 200, { ok: true, hash: hash(text) });
  }

  if (post && p === '/api/validate') {
    const { raw = '' } = await readBody(req);
    return sendJson(res, 200, { ok: true, ...stateOf(String(raw)) });
  }

  if (post && p === '/api/patch') {
    const { raw = '', data } = await readBody(req);
    if (!data || typeof data !== 'object') return sendJson(res, 400, { ok: false, error: 'No new config value was provided' });
    return attempt(res, () => {
      const patched = patchText(String(raw), data);
      const state = stateOf(patched.raw);
      if (state.parseError) throw new Error(`The edit made the file invalid: ${state.parseError.message}`);
      return { changed: patched.changed, raw: patched.raw, ...state };
    });
  }

  if (post && p === '/api/format') {
    const { raw = '' } = await readBody(req);
    return attempt(res, () => ({ raw: formatText(String(raw)) }));
  }

  if (post && p === '/api/save') {
    const body = await readBody(req);
    const incoming = typeof body.raw === 'string' ? body.raw : null;
    if (incoming === null) return sendJson(res, 400, { ok: false, error: 'Nothing to save' });

    const state = stateOf(incoming);
    if (state.parseError) {
      return sendJson(res, 200, { ok: false, error: `File not saved: it is invalid — ${state.parseError.message}` });
    }

    const currentHash = hash(await readConfigText());
    if (!body.force && body.baseHash && body.baseHash !== currentHash) {
      return sendJson(res, 409, { ok: false, conflict: true, error: 'The file on disk changed since it was loaded' });
    }

    const finalText = /[\r\n]$/.test(incoming) ? incoming : incoming + (state.style?.eol || '\n');
    await writeConfig(finalText);
    return sendJson(res, 200, { ok: true, ...(await currentState()), savedAt: new Date().toISOString() });
  }

  if (post && p === '/api/fetch-models') {
    const body = await readBody(req);
    return attempt(res, async () => fetchModels(await resolveProvider(body)));
  }

  if (post && p === '/api/model-details') {
    const body = await readBody(req);
    return attempt(res, async () => fetchModelDetails({ ...(await resolveProvider(body)), model: body.model }));
  }

  if (post && p === '/api/probe-hosted-by') {
    const body = await readBody(req);
    return attempt(res, async () => probeHostedBy({ ...(await resolveProvider(body)), model: body.model, hostedBy: body.hostedBy }));
  }

  if (p === '/api/template' && !post) {
    return sendJson(res, 200, { ok: true, path: TEMPLATE_PATH, raw: await readTemplateText() });
  }

  if (post && p === '/api/template') {
    const { raw = '' } = await readBody(req);
    const state = stateOf(String(raw));
    if (state.parseError) return sendJson(res, 200, { ok: false, error: `Template is invalid: ${state.parseError.message}` });
    await fsp.mkdir(path.dirname(TEMPLATE_PATH), { recursive: true });
    await fsp.writeFile(TEMPLATE_PATH, String(raw), 'utf8');
    return sendJson(res, 200, { ok: true, raw: await readTemplateText() });
  }

  if (post && p === '/api/template/restore') {
    const body = await readBody(req);
    const currentHash = hash(await readConfigText());
    if (body.baseHash && body.baseHash !== currentHash) {
      return sendJson(res, 409, { ok: false, conflict: true, error: 'The config changed on disk since it was loaded' });
    }
    return attempt(res, async () => {
      const text = await readTemplateText();
      const state = stateOf(text);
      if (state.parseError) throw new Error(`Template is invalid: ${state.parseError.message}`);
      await writeConfig(text);
      return { ...(await currentState()) };
    });
  }

  return sendJson(res, 404, { ok: false, error: 'Unknown route' });
}

// ---------------------------------------------------------------------------
// Static files + server
// ---------------------------------------------------------------------------

function serveStatic(res, pathname) {
  let rel;
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return send(res, 400, 'Bad request');
  }
  const file = path.join(PUBLIC_DIR, rel);
  // `path.join` normalizes `..`, so a relative path escaping PUBLIC_DIR is the check.
  const inside = path.relative(PUBLIC_DIR, file);
  if (inside.startsWith('..') || path.isAbsolute(inside)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const headers = { 'Content-Type': type };
    if (type.startsWith('text/html')) {
      headers['Content-Security-Policy'] =
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    }
    send(res, 200, data, headers);
  });
}

// ---------------------------------------------------------------------------
// Local-only guard
// ---------------------------------------------------------------------------

// The server holds API keys in the config, so it must only answer its own page:
// a random website can POST to 127.0.0.1 without CORS ever being consulted.
const LOCAL_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);

/** True when the request really targets this server (blocks DNS rebinding). */
const isLocalHost = (host) => LOCAL_HOSTS.has(String(host || '').toLowerCase());

/** True when a browser request comes from the page this server serves. */
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // fetch() from Node, curl and same-origin GETs send no Origin
  try {
    return new URL(origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase();
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  if (!isLocalHost(req.headers.host)) return sendJson(res, 403, { ok: false, error: 'Host is not allowed' });
  if (!isSameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'Cross-origin request is not allowed' });
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(res, url.pathname);
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

/** Opens the editor in the default browser once the port is actually listening. */
function openBrowser(target) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', target]]
      : process.platform === 'darwin'
        ? ['open', [target]]
        : ['xdg-open', [target]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  } catch {
    // No browser integration — the URL is printed in the console anyway.
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use. Start with another one: start.cmd 7802\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, '127.0.0.1', () => {
  const target = `http://127.0.0.1:${PORT}`;
  // Plain ASCII: the Windows console may not render arrows and dashes.
  console.log(`\n  OpenCode config editor -> ${target}`);
  console.log(`  Config:   ${CONFIG_PATH}`);
  console.log('  Ctrl+C to stop\n');
  if (OPEN_BROWSER) openBrowser(target);
});
