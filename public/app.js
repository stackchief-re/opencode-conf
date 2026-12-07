import {
  $, $$, esc, fmtNum, plural, debounce, mapLimit, toast, api, avatarClass, describeLimitChange, limitCellHtml,
  applyLimitCellState, splitModelKey, modelKey, pickHostEntry, parseLimitInput, setManualLimit, isManualLimit,
  openModal, closeModal, openDrawer, closeDrawer,
} from './js/ui.js';
import {
  S, F, D, on, emit, loadState, save, discard, reload, mutate, loadTemplate, saveTemplate, restoreTemplate, hasUnsaved,
} from './js/api.js';

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * One redraw path for both a full reload and an edit.
 *
 * `panes: false` keeps the panes as they are, because rebuilding them while a
 * field is focused would lose the caret. `forceRaw` pushes S.raw into the text
 * area; it is off for edits, where the text area may be the field being typed in.
 */
function redraw({ panes = true, forceRaw = false } = {}) {
  renderChrome();
  renderSummary();
  updateStatus();
  renderSidebar();
  renderRootList();
  renderFetcherHostList();
  renderDrawerHostList();
  renderTemplateTabInfo();
  if (panes) {
    renderProviderPane();
    renderFetcherSources();
    renderFetcherTable();
  }
  if (forceRaw) syncRawEditor(true);
  else if (S.tab === 'raw') syncRawEditor();
}

// ---------------------------------------------------------------------------
// Chrome: header, summary, status, disk banner
// ---------------------------------------------------------------------------

function renderSummary() {
  const providers = Object.keys(S.data?.provider || {});
  const models = providers.reduce((n, id) => n + Object.keys(S.data.provider[id]?.models || {}).length, 0);
  $('#cntProviders').textContent = providers.length;
  const chip = $('#summary');
  chip.classList.toggle('warn', Boolean(S.parseError));
  chip.innerHTML = S.parseError
    ? '<i></i> конфиг не парсится'
    : `<i></i> ${providers.length} ${plural(providers.length, 'провайдер', 'провайдера', 'провайдеров')} · ${models} ${plural(models, 'модель', 'модели', 'моделей')}`;
}

function updateStatus() {
  const el = $('#status');
  const dirty = S.raw !== S.savedRaw || S.rawDraftDirty;
  if (S.parseError) {
    el.className = 'status error';
    el.innerHTML = '<i></i> Ошибка в JSON';
  } else if (dirty) {
    el.className = 'status dirty';
    el.innerHTML = '<i></i> Есть несохранённые изменения';
  } else {
    el.className = 'status saved';
    el.innerHTML = '<i></i> Файл сохранён';
  }
  const file = S.path ? S.path.split(/[\\/]/).pop() : '';
  document.title = `${dirty ? '• ' : ''}${file || 'Редактор конфига OpenCode'}`;
  $('#btnSave').disabled = S.rawInvalid;
  $('#btnDiscard').disabled = !hasUnsaved();
}

function renderChrome() {
  $('#filePath').textContent = S.path;
  $('#filePath').title = S.path;
  if (S.templatePath) {
    $('#tplPath').textContent = S.templatePath.split(/[\\/]/).pop();
    $('#tplPath').title = S.templatePath;
  }
}

let diskBannerHash = null;

/** Shows the banner only once per external change, so polling cannot spam. */
function showDiskBanner(hash) {
  if (diskBannerHash === hash) return;
  diskBannerHash = hash;
  $('#diskBar').classList.remove('hidden');
}

function hideDiskBanner() {
  diskBannerHash = null;
  $('#diskBar').classList.add('hidden');
}

// The config can be edited by OpenCode itself while this page is open.
// A cheap hash poll keeps the conflict from being a surprise at save time.
async function pollDisk() {
  try {
    const r = await api('/api/hash');
    if (!r.ok) return;
    if (r.hash !== S.hash) showDiskBanner(r.hash);
    else hideDiskBanner();
  } catch {
    // The server may be restarting; the next tick will pick it up.
  }
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

function renderSidebar() {
  const list = $('#provList');
  const providers = Object.entries(S.data?.provider || {});
  if (!providers.length) {
    list.innerHTML = `<div class="empty" style="padding:18px;font-size:12px">Провайдеров нет</div>`;
    return;
  }
  list.innerHTML = providers
    .map(([id, pv]) => {
      const count = Object.keys(pv?.models || {}).length;
      const hasKey = Boolean(pv?.options?.apiKey);
      return `<div class="prov ${id === S.activeProvider ? 'active' : ''}" data-id="${esc(id)}" data-search="${esc(`${id} ${pv?.name || ''}`.toLowerCase())}">
        <div class="avatar ${avatarClass(id)}">${esc(id.slice(0, 2))}</div>
        <div class="prov-body">
          <b>${esc(id)}</b>
          <small>${count} ${plural(count, 'модель', 'модели', 'моделей')} · ${esc(shortPkg(pv?.npm))}</small>
        </div>
        <span class="keydot ${hasKey ? '' : 'off'}" title="${hasKey ? 'Ключ задан' : 'Ключ не задан'}"></span>
      </div>`;
    })
    .join('');
  $$('#provList .prov').forEach((el) => {
    el.addEventListener('click', () => {
      S.activeProvider = el.dataset.id;
      S.activeRoot = null;
      renderSidebar();
      renderRootList();
      renderProviderPane();
    });
  });
  applyProviderFilter();
}

/** Top-level config keys other than `provider`, so things like `permissions` are reachable. */
const rootKeys = () => Object.keys(S.data || {}).filter((k) => k !== 'provider');

function describeValue(v) {
  if (Array.isArray(v)) return `${v.length} ${plural(v.length, 'элемент', 'элемента', 'элементов')}`;
  if (v && typeof v === 'object') return `${Object.keys(v).length} ${plural(Object.keys(v).length, 'ключ', 'ключа', 'ключей')}`;
  if (typeof v === 'string') return 'строка';
  if (typeof v === 'number') return 'число';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return 'null';
}

function renderRootList() {
  const list = $('#rootList');
  const keys = rootKeys();
  if (!keys.length) {
    list.innerHTML = `<div class="empty" style="padding:8px;font-size:11.5px">Только provider</div>`;
    return;
  }
  list.innerHTML = keys
    .map(
      (k) => `<div class="root ${k === S.activeRoot ? 'active' : ''}" data-key="${esc(k)}">
        <span class="k">${esc(k)}</span>
        <span class="kind">${esc(describeValue(S.data[k]))}</span>
      </div>`,
    )
    .join('');
  $$('#rootList .root').forEach((el) => {
    el.addEventListener('click', () => {
      S.activeRoot = el.dataset.key;
      S.activeProvider = null;
      renderSidebar();
      renderRootList();
      renderProviderPane();
    });
  });
}

/**
 * Adds a top-level key. Keys other than `provider` are edited as raw JSON, so
 * this is the only way to create one from the UI.
 */
function addRootKey() {
  const existing = Object.keys(S.data || {});
  openModal(
    'Новый ключ верхнего уровня',
    `<div class="modal-note">Ключ добавляется в конец конфига. Значение — любой JSON: строка, число, объект, массив.</div>
     <div style="padding:14px 18px;display:flex;flex-direction:column;gap:12px">
       <div class="field">
         <label>Имя ключа</label>
         <input class="input mono" id="rkName" placeholder="model" spellcheck="false" />
       </div>
       <div class="field">
         <label>Значение (JSON)</label>
         <textarea class="input code" id="rkValue" spellcheck="false" placeholder='"anthropic/claude-sonnet-4"'></textarea>
         <div class="hint" id="rkHint">Например: <code>"anthropic/claude-sonnet-4"</code> — строка, <code>{ "edit": "allow" }</code> — объект.</div>
       </div>
     </div>
     <div class="modal-actions">
       <button class="btn" id="rkCancel">Отмена</button>
       <button class="btn primary" id="rkAdd">Добавить</button>
     </div>`,
  );

  const nameEl = $('#rkName');
  const valueEl = $('#rkValue');
  const hint = $('#rkHint');

  const fail = (message) => {
    hint.textContent = message;
    hint.classList.add('bad-hint');
  };

  const submit = async () => {
    const name = nameEl.value.trim();
    if (!name) return fail('Укажите имя ключа.');
    if (existing.includes(name)) return fail(`Ключ «${name}» уже есть — откройте его в списке слева.`);
    let value;
    try {
      value = JSON.parse(valueEl.value.trim());
    } catch (err) {
      return fail(`Некорректный JSON: ${err.message}`);
    }
    if (!(await mutate((d) => (d[name] = value), { render: false }))) return;
    closeModal();
    S.activeRoot = name;
    S.activeProvider = null;
    emit();
    toast(`Ключ «${name}» добавлен`, 'ok');
  };

  $('#rkCancel').addEventListener('click', closeModal);
  $('#rkAdd').addEventListener('click', submit);
  nameEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    valueEl.focus();
  });
  valueEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    }
  });
}

const shortPkg = (npm) => (npm ? String(npm).replace(/^@ai-sdk\//, '').replace(/^@/, '') : 'без npm');

function applyProviderFilter() {
  const q = ($('#provSearch').value || '').trim().toLowerCase();
  $$('#provList .prov').forEach((el) => el.classList.toggle('hidden', Boolean(q) && !el.dataset.search.includes(q)));
}

function renderProviderPane() {
  const pane = $('#provPane');
  if (S.activeRoot) return renderRootPane(pane);
  const pv = S.activeProvider ? S.data?.provider?.[S.activeProvider] : null;
  if (!pv) {
    pane.innerHTML = `<div class="wrap"><div class="empty" style="margin-top:40px">
      В конфиге пока нет ни одного провайдера.<br><br>
      <button class="btn primary sm" id="emptyAdd">+ Создать провайдера</button>
    </div></div>`;
    $('#emptyAdd').addEventListener('click', addProvider);
    return;
  }

  const id = S.activeProvider;
  const models = Object.entries(pv.models || {});
  const opts = pv.options || {};

  pane.innerHTML = `
    <div class="wrap">
    <div class="pane-head">
      <div class="avatar ${avatarClass(id)}" style="width:38px;height:38px;border-radius:10px;font-size:13px">${esc(id.slice(0, 2))}</div>
      <div class="prov-title">
        <h1><span id="pvTitle">${esc(pv.name || id)}</span> <span class="id-chip">${esc(id)}</span></h1>
        <p id="pvMeta">${esc(pv.npm || 'npm не задан')} · ${models.length} ${plural(models.length, 'модель', 'модели', 'моделей')}</p>
      </div>
      <div class="prov-actions">
        <button class="btn sm danger" id="pvDelete">Удалить провайдера</button>
      </div>
    </div>

    <div class="card">
      <div class="card-body">
        <div class="fields">
          <div class="field">
            <label>ID провайдера <span class="hint">ключ в объекте provider</span></label>
            <input class="input mono" id="pvId" value="${esc(id)}" spellcheck="false" />
          </div>
          <div class="field">
            <label>Название</label>
            <input class="input" id="pvName" value="${esc(pv.name || '')}" placeholder="Например, Polza AI" />
          </div>
          <div class="field">
            <label>npm-пакет</label>
            <input class="input mono" id="pvNpm" value="${esc(pv.npm || '')}" placeholder="@ai-sdk/openai-compatible" spellcheck="false" />
          </div>
          <div class="field">
            <label>baseURL</label>
            <input class="input mono" id="pvBase" value="${esc(opts.baseURL || '')}" placeholder="https://api.example.com/v1" spellcheck="false" />
          </div>
          <div class="field wide">
            <label>API key</label>
            <input class="input mono" id="pvKey" value="${esc(opts.apiKey || '')}" placeholder="ключ провайдера" spellcheck="false" autocomplete="off" />
            <div class="hint">Ключ хранится в файле в открытом виде — это локальный конфиг.</div>
          </div>
        </div>
      </div>
    </div>

    <div class="models-head">
      <h2>Модели</h2><span class="count" id="modelCount">${models.length}</span>
      <div class="spacer"></div>
      <div class="search" style="width:200px;height:30px">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg>
        <input id="modelSearch" placeholder="Поиск модели…" />
      </div>
      <button class="btn sm" id="btnAddModel">+ Добавить модель</button>
    </div>

    <div id="modelRows">
      ${
        models.length
          ? models
              .map(([key, m]) => {
                const { id: mid, host } = splitModelKey(key);
                // An empty key is legal JSON but invisible in the list and useless to
                // OpenCode, so it gets a label instead of a blank row.
                const emptyId = !mid.trim();
                return `<div class="model" data-key="${esc(key)}" data-search="${esc(`${key} ${m?.name || ''}`.toLowerCase())}">
          <div class="m-main">
            <div class="m-name">${emptyId ? '<span class="chip r">пустой id</span>' : esc(m?.name || mid)}</div>
            <div class="m-id">${emptyId ? 'ключ модели в конфиге — пустая строка' : esc(mid)}${host ? ` <span class="host">@provider=${esc(host)}</span>` : ''}</div>
          </div>
          <div class="chips">
            <span class="chip">${fmtNum(m?.limit?.context)} ctx</span>
            <span class="chip">${fmtNum(m?.limit?.output)} out</span>
          </div>
          <div class="row-actions">
            <button class="icon-btn" data-act="fetch" title="Зафетчить лимиты из API">↻</button>
            <button class="icon-btn" data-act="dup" title="Дублировать">⧉</button>
            <button class="icon-btn del" data-act="del" title="Удалить">✕</button>
          </div>
        </div>`;
              })
              .join('')
          : `<div class="empty">Моделей пока нет. Добавьте вручную или загрузите список во вкладке «Fetcher моделей».</div>`
      }
    </div>
    </div>
  `;

  bindProviderFields(id);
  bindModelRows(id);

  $('#btnAddModel').addEventListener('click', () => openModelDrawer(id, null));
  $('#pvDelete').addEventListener('click', () => deleteProvider(id));
  $('#modelSearch').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    $$('#modelRows .model').forEach((el) => el.classList.toggle('hidden', Boolean(q) && !el.dataset.search.includes(q)));
  });
}

/**
 * Editor for a top-level config key (`permissions`, `$schema`, `model`, …).
 * Everything outside `provider` is shown as JSON so nothing stays invisible.
 */
function renderRootPane(pane) {
  const key = S.activeRoot;
  const value = S.data?.[key];

  pane.innerHTML = `
    <div class="wrap">
      <div class="pane-head">
        <div class="prov-title">
          <h1><span class="mono">${esc(key)}</span></h1>
          <p>Ключ верхнего уровня. Значение редактируется как JSON и сохраняется в файл как есть.</p>
        </div>
        <div class="prov-actions">
          <button class="btn sm danger" id="rootDelete">Удалить ключ</button>
        </div>
      </div>

      <div class="card">
        <div class="card-body">
          <div class="field">
            <label>Значение</label>
            <textarea class="input code tall" id="rootJson" spellcheck="false">${esc(JSON.stringify(value, null, 2) ?? 'null')}</textarea>
            <div class="hint" id="rootHint">${esc(describeValue(value))} · JSON-значение любой формы.</div>
          </div>
          <div class="brow-actions">
            <button class="btn primary sm" id="rootSave">Сохранить значение</button>
            <button class="btn sm" id="rootRevert">Вернуть как в файле</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const ta = $('#rootJson');
  const hint = $('#rootHint');

  const validate = () => {
    try {
      JSON.parse(ta.value);
      hint.textContent = 'JSON корректен.';
      hint.classList.remove('bad-hint');
      return true;
    } catch (err) {
      hint.textContent = `Некорректный JSON: ${err.message}`;
      hint.classList.add('bad-hint');
      return false;
    }
  };
  ta.addEventListener('input', validate);

  $('#rootSave').addEventListener('click', async () => {
    if (!validate()) return;
    const parsed = JSON.parse(ta.value);
    if (await mutate((d) => (d[key] = parsed))) toast(`Ключ «${key}» сохранён`, 'ok');
  });

  $('#rootRevert').addEventListener('click', () => {
    ta.value = JSON.stringify(S.data?.[key], null, 2) ?? 'null';
    validate();
  });

  $('#rootDelete').addEventListener('click', async () => {
    if (!confirm(`Удалить ключ «${key}» из конфига?`)) return;
    if (!(await mutate((d) => delete d[key], { render: false }))) return;
    S.activeRoot = null;
    S.activeProvider = Object.keys(S.data.provider || {})[0] || null;
    emit();
    toast(`Ключ «${key}» удалён`, 'ok');
  });
}

function bindProviderFields(id) {
  const setField = async (field, value) => {
    await mutate((d) => {
      const pv = d.provider[id];
      if (!pv) return;
      if (field === 'name' || field === 'npm') {
        if (value) pv[field] = value;
        else delete pv[field];
        return;
      }
      pv.options = pv.options && typeof pv.options === 'object' ? pv.options : {};
      if (value) pv.options[field] = value;
      else delete pv.options[field];
      if (!Object.keys(pv.options).length) delete pv.options;
    }, { render: false });
    // The pane header follows the fields without a full rebuild, so the caret stays.
    const pv = S.data?.provider?.[id];
    if (!pv) return;
    const title = $('#pvTitle');
    if (title) title.textContent = pv.name || id;
    const meta = $('#pvMeta');
    if (meta) {
      const count = Object.keys(pv.models || {}).length;
      meta.textContent = `${pv.npm || 'npm не задан'} · ${count} ${plural(count, 'модель', 'модели', 'моделей')}`;
    }
  };

  const bind = (sel, field) => {
    const el = $(sel);
    if (!el) return;
    const debounced = debounce((v) => setField(field, v), 350);
    el.addEventListener('input', (e) => debounced(e.target.value));
    el.addEventListener('blur', (e) => setField(field, e.target.value));
  };

  bind('#pvName', 'name');
  bind('#pvNpm', 'npm');
  bind('#pvBase', 'baseURL');
  bind('#pvKey', 'apiKey');

  const idInput = $('#pvId');
  idInput.addEventListener('change', () => renameProvider(id, idInput.value));
  idInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') idInput.blur();
  });
}

function bindModelRows(providerId) {
  $$('#modelRows .model').forEach((row) => {
    const key = row.dataset.key;
    row.addEventListener('click', () => openModelDrawer(providerId, key));
    row.querySelectorAll('[data-act]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (btn.dataset.act === 'del') {
          if (!confirm(`Удалить модель?\n\n${key}`)) return;
          if (await mutate((d) => delete d.provider[providerId].models[key])) toast('Модель удалена', 'ok');
        } else if (btn.dataset.act === 'fetch') {
          await fetchModelLimits(providerId, key, btn);
        } else {
          openModelDrawer(providerId, key, { duplicate: true });
        }
      });
    });
  });
}

/**
 * Pulls fresh limits for a model that is already in the config and writes them.
 * The API answer wins over the stored value — the click is an explicit request.
 */
async function fetchModelLimits(providerId, key, btn) {
  const { id, host } = splitModelKey(key);
  if (!id.trim()) return toast('У модели пустой id — запрашивать нечего', 'error');
  btn.disabled = true;
  try {
    const r = await api('/api/model-details', { providerId, model: id });
    if (!r.ok) return toast(r.error, 'error', 7000);
    const entry = pickHostEntry(r, host);
    const context = (entry ? entry.context : null) ?? r.context;
    const output = (entry ? entry.output : null) ?? r.output;
    if (!context && !output) return toast(`${id}: провайдер не сообщает лимиты`, 'warn', 6000);

    const current = S.data?.provider?.[providerId]?.models?.[key]?.limit || {};
    if ((context ?? current.context) === current.context && (output ?? current.output) === current.output) {
      return toast(`${id}: лимиты уже совпадают с API`, 'ok');
    }
    const changes = [
      context && context !== current.context ? describeLimitChange('context', current.context, context) : null,
      output && output !== current.output ? describeLimitChange('output', current.output, output) : null,
    ].filter(Boolean);
    const ok = await mutate((d) => {
      const model = d.provider[providerId]?.models?.[key];
      if (!model) throw new Error('Модель не найдена в конфиге');
      model.limit = { ...(model.limit || {}), ...(context ? { context } : {}), ...(output ? { output } : {}) };
    });
    if (ok) toast(`${id}: ${changes.join(', ')}`, 'ok');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Providers: operations
// ---------------------------------------------------------------------------

async function renameProvider(oldId, rawNewId) {
  const newId = String(rawNewId || '').trim();
  if (!newId || newId === oldId) return renderProviderPane();
  if (!/^[\w.\-:@/]+$/.test(newId)) {
    toast('В id провайдера допустимы буквы, цифры и символы . _ - : @ /', 'error');
    return renderProviderPane();
  }
  if (S.data.provider[newId]) {
    toast(`Провайдер «${newId}» уже существует`, 'error');
    return renderProviderPane();
  }
  if (!(await mutate((d) => {
    d.provider[newId] = d.provider[oldId];
    delete d.provider[oldId];
  }, { render: false }))) return;
  S.activeProvider = newId;
  emit();
  toast(`Провайдер переименован в «${newId}»`, 'ok');
}

async function deleteProvider(id) {
  const count = Object.keys(S.data.provider[id]?.models || {}).length;
  if (!confirm(`Удалить провайдера «${id}»${count ? ` и его ${count} ${plural(count, 'модель', 'модели', 'моделей')}` : ''}?`)) return;
  if (!(await mutate((d) => delete d.provider[id], { render: false }))) return;
  S.activeProvider = Object.keys(S.data.provider || {})[0] || null;
  emit();
  toast('Провайдер удалён', 'ok');
}

async function addProvider() {
  const providers = S.data.provider || (S.data.provider = {});
  let id = 'new-provider';
  for (let n = 2; providers[id]; n++) id = `new-provider-${n}`;
  if (!(await mutate((d) => {
    d.provider[id] = { npm: '@ai-sdk/openai-compatible', name: 'Новый провайдер', options: { baseURL: '', apiKey: '' }, models: {} };
  }, { render: false }))) return;
  S.activeProvider = id;
  emit();
  $('#pvBase')?.focus();
  toast('Провайдер создан — заполните baseURL и ключ', 'ok');
}

// ---------------------------------------------------------------------------
// Model drawer
// ---------------------------------------------------------------------------

function openModelDrawer(providerId, key, opts = {}) {
  const model = key ? S.data?.provider?.[providerId]?.models?.[key] || {} : {};
  const parsed = splitModelKey(key || '');
  D.providerId = providerId;
  D.originalKey = key || '';
  D.isNew = !key;
  D.hosts = new Set();
  // Manual flags are decided by comparing the stored limits with the API below:
  // the config carries no metadata, so "differs from the API" is the only honest signal.
  D.manual = { context: false, output: false };
  // Field values at the moment the drawer opened, so a stray Escape cannot throw
  // away typed input without asking.
  D.snapshot = null;

  const { name, limit, ...extras } = model;
  const extrasText = Object.keys(extras).length ? JSON.stringify(extras, null, 2) : '';

  $('#dTitle').textContent = opts.duplicate ? 'Копия модели' : key ? 'Модель' : 'Новая модель';
  $('#dProv').textContent = providerId;
  $('#dDelete').classList.toggle('hidden', !key);
  $('#dBody').innerHTML = `
    <div class="group">
      <h4>Идентификатор</h4>
      <div class="field">
        <label>ID модели</label>
        <input class="input mono" id="mId" value="${esc(parsed.id)}" placeholder="deepseek/deepseek-v4.1-flash-1017" spellcheck="false" />
        <div class="hint" id="mIdHint">Формат по умолчанию: <code>vendor/model</code>. Короткий id (<code>deepseek-v4.1-flash-1017</code>) тоже принимается.</div>
      </div>
      <div class="two">
        <div class="field">
          <label>Хостер <span class="host">@provider=</span></label>
          <input class="input mono" id="mHost" list="drawerHostList" value="${esc(parsed.host)}" placeholder="не задан" spellcheck="false" />
        </div>
        <div class="field">
          <label>Название в списке</label>
          <input class="input" id="mName" value="${esc(name || '')}" placeholder="DeepSeek V4.1 Flash" />
        </div>
      </div>
      <div class="field">
        <label>Итоговый ключ в конфиге</label>
        <div class="preview" id="mPreview"></div>
      </div>
    </div>

    <div class="group">
      <div class="group-head">
        <h4>Лимиты</h4>
        <div class="spacer"></div>
        <button class="btn sm ghost" id="mFetch" title="Запросить лимиты у провайдера и заполнить поля заново">↻ Зафетчить</button>
      </div>
      <div class="two">
        <div class="field">
          <label>Контекст, токенов <span class="manual-tag hidden" id="mCtxTag">вручную</span></label>
          <div class="limit-cell" id="mCtxCell">
            <input class="input mono" id="mCtx" value="${limit?.context ?? ''}" placeholder="auto" inputmode="numeric" />
            <span class="reset" id="mCtxReset" title="Сбросить к значению из API">↺</span>
          </div>
        </div>
        <div class="field">
          <label>Выход, токенов <span class="manual-tag hidden" id="mOutTag">вручную</span></label>
          <div class="limit-cell" id="mOutCell">
            <input class="input mono" id="mOut" value="${limit?.output ?? ''}" placeholder="auto" inputmode="numeric" />
            <span class="reset" id="mOutReset" title="Сбросить к значению из API">↺</span>
          </div>
        </div>
      </div>
      <div class="hint" id="mLimitHint">Лимиты подтягиваются из API по id модели и хостеру.</div>
    </div>

    <div class="group">
      <h4>Прочие поля модели</h4>
      <div class="field">
        <label>JSON-объект</label>
        <textarea class="input code" id="mExtras" spellcheck="false" placeholder="{ &quot;cost&quot;: { &quot;input&quot;: 0.27, &quot;output&quot;: 1.1 } }">${esc(extrasText)}</textarea>
        <div class="hint">Всё, чего нет в форме: cost, capabilities, options и т.п. Попадает в конфиг как есть.</div>
      </div>
    </div>
  `;

  const updatePreview = () => {
    const id = $('#mId').value.trim();
    $('#mPreview').textContent = id ? modelKey(id, $('#mHost').value.trim()) : '—';
    $('#mIdHint').innerHTML = !id
      ? 'Формат по умолчанию: <code>vendor/model</code>. Короткий id тоже принимается.'
      : id.includes('/')
        ? 'Канонический формат <code>vendor/model</code>.'
        : 'Короткий id без <code>vendor/</code> — сохранится как есть, провайдер его принимает.';
  };
  const syncLimitsDebounced = debounce(() => syncDrawerLimits(providerId), 500);
  for (const sel of ['#mId', '#mHost']) {
    $(sel).addEventListener('input', () => {
      updatePreview();
      syncLimitsDebounced();
    });
  }

  // Typing a limit makes it manual; clearing it hands the field back to the API.
  for (const [sel, field] of [['#mCtx', 'context'], ['#mOut', 'output']]) {
    const input = $(sel);
    input.addEventListener('input', () => {
      const parsedInput = parseLimitInput(input.value);
      input.classList.toggle('bad', Boolean(parsedInput.error));
      setManualLimit(D, field, input.value);
      applyDrawerLimitState(field);
    });
    input.addEventListener('blur', () => {
      const parsedInput = parseLimitInput(input.value);
      if (parsedInput.error) {
        toast(`Некорректное значение: нужно ${parsedInput.error}`, 'error');
        input.value = '';
      } else {
        input.value = parsedInput.value ?? '';
        input.classList.remove('bad');
        setManualLimit(D, field, input.value);
        applyDrawerLimitState(field);
      }
      // An emptied field is no longer manual: let the API fill it again.
      if (parsedInput.value === null) syncDrawerLimits(D.providerId);
    });
    $(field === 'context' ? '#mCtxReset' : '#mOutReset').addEventListener('click', () => {
      input.value = '';
      setManualLimit(D, field, null);
      applyDrawerLimitState(field);
      syncDrawerLimits(providerId);
    });
  }

  applyDrawerLimitState('context');
  applyDrawerLimitState('output');

  // Explicit refetch: the fields are rewritten even if they were filled by hand.
  $('#mFetch').addEventListener('click', async () => {
    if (!$('#mId').value.trim()) return toast('Сначала укажите id модели', 'error');
    const btn = $('#mFetch');
    btn.disabled = true;
    btn.textContent = 'Фетчу…';
    try {
      await syncDrawerLimits(providerId, { force: true });
    } finally {
      btn.disabled = false;
      btn.textContent = '↻ Зафетчить';
    }
  });

  renderDrawerHostList();
  updatePreview();
  // Show what the API knows about this model/host, without touching the fields.
  if (key) syncDrawerLimits(providerId, { apply: false });

  D.snapshot = drawerSnapshot();
  openDrawer();
  setTimeout(() => $('#mId').focus(), 120);
}

/** Current drawer field values, used to detect unsaved typing. */
const drawerSnapshot = () => ['#mId', '#mHost', '#mName', '#mCtx', '#mOut', '#mExtras'].map((sel) => $(sel)?.value ?? '').join('\u0000');

/** Closes the drawer, asking first when the form no longer matches what was opened. */
function closeDrawerGuarded() {
  if (!$('#drawer').classList.contains('on')) return;
  if (D.snapshot !== null && drawerSnapshot() !== D.snapshot) {
    if (!confirm('Закрыть без сохранения? Введённые значения модели будут потеряны.')) return;
  }
  D.snapshot = null;
  closeDrawer();
}

/** Reflects the manual state of one drawer limit field in the UI. */
function applyDrawerLimitState(field) {
  const isContext = field === 'context';
  const cell = $(isContext ? '#mCtxCell' : '#mOutCell');
  const input = $(isContext ? '#mCtx' : '#mOut');
  const manual = isManualLimit(D.manual, field);
  cell.classList.toggle('manual', manual);
  $(isContext ? '#mCtxTag' : '#mOutTag').classList.toggle('hidden', !manual);
  cell.classList.toggle('fillable', !input.value.trim());
}

/** Marks every non-empty drawer limit as manual (used when the API has no answer). */
function markUnresolvedLimitsManual() {
  for (const [field, sel] of [['context', '#mCtx'], ['output', '#mOut']]) {
    D.manual[field] = $(sel).value.trim() !== '';
    applyDrawerLimitState(field);
  }
}

/**
 * Refreshes the limit fields from the API for the current id + host.
 *
 * The host decides which limits apply, so switching the host rewrites them —
 * unless the field was filled in by hand, which always wins. With `apply: false`
 * only the hint is updated, so opening a model never silently changes limits.
 * With `force: true` (the «Зафетчить» button) manual values are overwritten too.
 */
async function syncDrawerLimits(providerId, { apply = true, force = false } = {}) {
  const hint = $('#mLimitHint');
  if (!hint) return;
  const id = $('#mId').value.trim();
  const host = $('#mHost').value.trim();
  if (!id) {
    hint.textContent = 'Лимиты подтягиваются из API по id модели и хостеру.';
    return;
  }

  const details = await api('/api/model-details', { providerId, model: id }).catch(() => null);
  if (!details?.ok) {
    // No API data means the values cannot have come from the API: protect them.
    markUnresolvedLimitsManual();
    hint.textContent = 'Не удалось получить данные модели из API — лимиты считаю введёнными вручную.';
    return;
  }

  for (const h of details.hosts || []) D.hosts.add(h.name);
  renderDrawerHostList();

  const entry = pickHostEntry(details, host);
  if (host && !entry) {
    markUnresolvedLimitsManual();
    const names = (details.hosts || []).map((h) => h.name);
    hint.textContent = names.length
      ? `Хостер «${host}» не найден. Доступные: ${names.slice(0, 6).join(', ')}${names.length > 6 ? ` и ещё ${names.length - 6}` : ''}.`
      : `Провайдер не сообщает хостеров для этой модели — значение «${host}» сохранится как есть.`;
    return;
  }

  const nextContext = (entry ? entry.context : null) ?? details.context;
  const nextOutput = (entry ? entry.output : null) ?? details.output;
  const changed = [];
  const keptManual = [];
  const manualFields = [];

  for (const [field, next, input, label] of [
    ['context', nextContext, $('#mCtx'), 'контекст'],
    ['output', nextOutput, $('#mOut'), 'выход'],
  ]) {
    if (!apply) {
      // Read-only pass (the drawer just opened): mark a field as manual only when
      // the stored value really differs from the API, so the badge stays honest.
      const stored = input.value.trim();
      D.manual[field] = Boolean(stored) && (next === null || String(next) !== stored);
      if (D.manual[field]) manualFields.push(label);
      applyDrawerLimitState(field);
      continue;
    }
    if (force) D.manual[field] = false;
    if (isManualLimit(D.manual, field)) {
      if (next) keptManual.push(label);
    } else if (next) {
      if (input.value.trim() !== String(next)) {
        if (input.value.trim()) changed.push(describeLimitChange(field, input.value.trim(), next));
        input.value = String(next);
      }
    } else if (force && input.value.trim()) {
      // A refetch with no answer from the API keeps the typed value, marked manual.
      D.manual[field] = true;
    }
    applyDrawerLimitState(field);
  }

  let source = 'Провайдер не сообщает лимиты для этой модели';
  if (nextContext || nextOutput) {
    if (entry) source = `Из API для хостера «${entry.name}»`;
    else if (!host && details.hosts?.length) source = 'Хостер не выбран, общие значения модели';
    else source = 'Провайдер не делит лимиты по хостеру, общие значения';
    source += `: ${fmtNum(nextContext)} / ${fmtNum(nextOutput)}`;
  }
  const flagged = keptManual.length ? keptManual : manualFields;
  if (flagged.length) {
    const tail = keptManual.length ? ', из API не подставляю' : ', значение из API не применяю';
    source += `. ${flagged.join(' и ')} ${flagged.length > 1 ? 'заполнены' : 'заполнен'} вручную${tail}`;
  }
  hint.textContent = `${source}.`;

  if (changed.length) toast(`${id}: ${changed.join(', ')}`, 'ok');
  else if (force) toast(`${id}: лимиты уже совпадают с API`, 'ok');
}

async function applyDrawer() {
  const providerId = D.providerId;
  if (!providerId || !S.data?.provider?.[providerId]) return toast('Провайдер не найден', 'error');

  const id = $('#mId').value.trim();
  const host = $('#mHost').value.trim();
  const name = $('#mName').value.trim();
  const ctxRaw = $('#mCtx').value.trim();
  const outRaw = $('#mOut').value.trim();
  const extrasRaw = $('#mExtras').value.trim();

  if (!id) {
    toast('Укажите id модели', 'error');
    return $('#mId').focus();
  }
  for (const [raw, what] of [[ctxRaw, 'Контекст'], [outRaw, 'Выход']]) {
    if (raw && !/^\d+$/.test(raw)) return toast(`${what} должен быть целым числом`, 'error');
  }

  let extras = {};
  if (extrasRaw) {
    try {
      extras = JSON.parse(extrasRaw);
    } catch (err) {
      return toast(`Прочие поля: некорректный JSON — ${err.message}`, 'error');
    }
    if (!extras || typeof extras !== 'object' || Array.isArray(extras)) return toast('Прочие поля должны быть JSON-объектом', 'error');
  }

  const key = modelKey(id, host);
  const models = S.data.provider[providerId].models || {};
  if (key !== D.originalKey && models[key] && !confirm(`Модель «${key}» уже есть у провайдера. Заменить?`)) return;

  const value = { ...extras };
  if (name) value.name = name;
  if (ctxRaw || outRaw) {
    value.limit = {};
    if (ctxRaw) value.limit.context = Number(ctxRaw);
    if (outRaw) value.limit.output = Number(outRaw);
  }

  const ok = await mutate((d) => {
    const pv = d.provider[providerId];
    pv.models = pv.models && typeof pv.models === 'object' ? pv.models : {};
    if (D.originalKey && D.originalKey !== key) delete pv.models[D.originalKey];
    pv.models[key] = value;
  });
  if (!ok) return;
  closeDrawer();
  toast(D.isNew ? 'Модель добавлена' : 'Модель сохранена', 'ok');
}

async function deleteFromDrawer() {
  if (!D.originalKey || !confirm(`Удалить модель?\n\n${D.originalKey}`)) return;
  const { providerId, originalKey: key } = D;
  if (!(await mutate((d) => delete d.provider[providerId].models[key]))) return;
  closeDrawer();
  toast('Модель удалена', 'ok');
}

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

/**
 * Hosts that belong to one provider: the ones its models already use in the config,
 * plus any extra sets passed in (per-session data from the API or typed by the user).
 *
 * Hosts are never shared between providers: plusvibe has no host concept at all,
 * so suggesting polza hosts there would be pure noise.
 */
function hostsFor(providerId, ...extraSets) {
  const hosts = new Set();
  for (const key of Object.keys(S.data?.provider?.[providerId]?.models || {})) {
    const { host } = splitModelKey(key);
    if (host) hosts.add(host);
  }
  for (const set of extraSets) for (const h of set) if (h) hosts.add(h);
  return hosts;
}

function fillHostList(selector, hosts) {
  $(selector).innerHTML = [...hosts].sort().map((h) => `<option value="${esc(h)}"></option>`).join('');
}

/** Suggestions for the model drawer: only the provider being edited. */
function renderDrawerHostList() {
  fillHostList('#drawerHostList', hostsFor(D.providerId || '', D.hosts));
}

/** Suggestions for the fetcher: the source provider, or the destination in manual mode. */
function renderFetcherHostList() {
  const providerId = F.source || fetchTarget() || '';
  // Session hosts only belong to the provider they were read from.
  const session = providerId && F.source === providerId ? [...F.hosts, ...F.models.map((m) => m.host)] : [];
  fillHostList('#hostList', hostsFor(providerId, session));
}

// ---------------------------------------------------------------------------
// Fetcher
// ---------------------------------------------------------------------------

function renderFetcherSources() {
  const providers = Object.keys(S.data?.provider || {});
  const src = $('#fSource');
  const target = $('#fTarget');
  const prevSource = src.value;
  const prevTarget = target.value;
  src.innerHTML =
    `<option value="">— ввести вручную —</option>` +
    providers.map((id) => `<option value="${esc(id)}">${esc(id)} (из конфига)</option>`).join('');
  target.innerHTML = providers.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
  if (providers.includes(prevSource)) {
    src.value = prevSource;
  } else if (!src.value && providers.includes(S.activeProvider)) {
    src.value = S.activeProvider;
    applyFetcherSource();
  } else if (prevSource) {
    // The provider is gone — reset the source and the fields bound to it.
    src.value = '';
    $('#fBase').value = '';
    $('#fKey').value = '';
    F.source = '';
    $('#fStatus').textContent = 'Провайдер, выбранный ранее, больше не существует. Выберите другого или введите baseURL вручную.';
  }
  if (providers.includes(prevTarget)) target.value = prevTarget;
  else if (providers.includes(S.activeProvider)) target.value = S.activeProvider;
  syncFetchTarget();
}

/** Where models go: always the provider they were fetched from. In manual mode — a dropdown. */
const fetchTarget = () => (F.source && S.data?.provider?.[F.source] ? F.source : $('#fTarget').value || '');

function syncFetchTarget() {
  const manual = !F.source;
  const target = fetchTarget();
  $('#fTargetHint').classList.toggle('hidden', manual);
  $('#fTarget').classList.toggle('hidden', !manual);
  if (!manual) $('#fTargetHint').innerHTML = `Добавим в <b>${esc(F.source)}</b>`;
  const add = $('#fAdd');
  if (add) add.textContent = target ? `Добавить в ${target}` : 'Добавить модели';
}

function applyFetcherSource() {
  const id = $('#fSource').value;
  F.source = id;
  // Cached details, fetched rows and session hosts all belong to the previous provider.
  F.details.clear();
  F.hosts.clear();
  F.models = [];
  F.checked.clear();
  const pv = id ? S.data?.provider?.[id] : null;
  if (pv) {
    $('#fBase').value = pv.options?.baseURL || '';
    $('#fKey').value = pv.options?.apiKey || '';
    $('#fStatus').textContent = `Провайдер ${id}: baseURL и ключ взяты из конфига.`;
  }
  syncFetchTarget();
  renderFetcherHostList();
  renderFetcherTable();
}

async function doFetch() {
  const providerId = $('#fSource').value || undefined;
  const baseURL = $('#fBase').value.trim();
  const apiKey = $('#fKey').value.trim();
  if (!providerId && !baseURL) return toast('Укажите baseURL или выберите провайдера из конфига', 'error');

  const btn = $('#fFetch');
  btn.disabled = true;
  btn.textContent = 'Загружаю…';
  $('#fStatus').textContent = 'Запрос списка моделей…';
  try {
    const r = await api('/api/fetch-models', { providerId, baseURL, apiKey });
    if (!r.ok) {
      $('#fStatus').textContent = 'Ошибка: ' + r.error;
      return toast(r.error, 'error', 7000);
    }
    // Hosts are opt-in: the row starts empty and the API suggestion is only a placeholder.
    F.models = r.models.map((m) => ({ ...m, host: '', manual: { context: false, output: false }, invalid: {} }));
    F.details.clear();
    F.hosts.clear();
    F.checked.clear();
    F.filter = '';
    $('#fFilter').value = '';
    $('#fStatus').textContent = `${r.url} → ${r.models.length} ${plural(r.models.length, 'модель', 'модели', 'моделей')}`;
    renderFetcherHostList();
    renderFetcherTable();
  } catch (err) {
    $('#fStatus').textContent = 'Ошибка: ' + err.message;
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Получить модели';
  }
}

const existingModelKeys = (providerId) => new Set(Object.keys(S.data?.provider?.[providerId]?.models || {}));

/** True when the provider already has this model, with or without a host suffix. */
function isInConfig(existing, id, host) {
  if (existing.has(modelKey(id, host))) return true;
  for (const key of existing) if (splitModelKey(key).id === id) return true;
  return false;
}

function renderFetcherTable() {
  const wrap = $('#fetchTable');
  if (!F.models.length) {
    wrap.innerHTML = `<div class="tbl-empty">Список пуст. Нажмите «Получить модели».</div>`;
    $('#fCount').textContent = '—';
    $('#fAdd').disabled = true;
    return;
  }

  const existing = existingModelKeys(fetchTarget());
  const q = F.filter.toLowerCase();
  const rows = F.models.filter((m) => !q || `${m.id} ${m.name || ''}`.toLowerCase().includes(q));

  wrap.innerHTML = `<table>
    <thead><tr>
      <th style="width:38px"></th>
      <th>ID модели</th>
      <th>Название</th>
      <th style="width:110px">Контекст</th>
      <th style="width:100px">Выход</th>
      <th style="width:180px">Хостер</th>
      <th style="width:130px"></th>
    </tr></thead>
    <tbody>
      ${
        rows.length
          ? rows
              .map((m) => {
                const on = F.checked.has(m.rawId);
                const hostTitle = m.hostedBy ? esc(`Провайдер предлагает: ${m.hostedBy}`) : 'Хостер не задан';
                return `<tr class="${on ? 'sel' : ''}" data-raw="${esc(m.rawId)}">
          <td><span class="cbx ${on ? 'on' : ''}" data-act="toggle"></span></td>
          <td class="mid">${esc(m.id)}</td>
          <td>${esc(m.name || '')}</td>
          <td>${limitCellHtml('ctx', m, 'context')}</td>
          <td>${limitCellHtml('out', m, 'output')}</td>
          <td><input class="mini-input" data-act="host" value="${esc(m.host)}" placeholder="${esc(m.hostedBy || 'без хостера')}" title="${hostTitle}" list="hostList" spellcheck="false" /></td>
          <td>${isInConfig(existing, m.id, m.host) ? '<span class="chip g">в конфиге</span>' : '<button class="row-btn" data-act="probe">проверить</button>'}</td>
        </tr>`;
              })
              .join('')
          : `<tr><td colspan="7"><div class="tbl-empty">Ничего не найдено по фильтру</div></td></tr>`
      }
    </tbody>
  </table>`;

  $('#fCount').textContent = `${rows.length} из ${F.models.length}`;
  updateSelBar();

  $$('#fetchTable tr[data-raw]').forEach((tr) => {
    const rawId = tr.dataset.raw;
    const model = F.models.find((m) => m.rawId === rawId);
    if (!model) return;

    tr.querySelector('[data-act="toggle"]').addEventListener('click', () => {
      if (F.checked.has(rawId)) F.checked.delete(rawId);
      else F.checked.add(rawId);
      renderFetcherTable();
    });

    tr.querySelector('[data-act="host"]').addEventListener('input', (e) => {
      model.host = e.target.value.trim();
      updateSelBar();
      if (model.host) F.hosts.add(model.host);
      renderFetcherHostList();
      scheduleFetcherLimits(rawId);
    });

    for (const [cell, field] of [['ctx', 'context'], ['out', 'output']]) {
      const input = tr.querySelector(`[data-act="${cell}"]`);
      input.addEventListener('input', () => {
        const parsed = parseLimitInput(input.value);
        model.invalid[field] = Boolean(parsed.error);
        if (parsed.error) return input.classList.add('bad');
        input.classList.remove('bad');
        model[field] = parsed.value;
        setManualLimit(model, field, parsed.value);
        applyLimitCellState(tr, cell, model, field);
        // Clearing the field hands it back to the API; debounce so typing does not refetch.
        if (parsed.value === null) scheduleFetcherLimits(rawId, 1200);
      });
      input.addEventListener('blur', () => {
        const parsed = parseLimitInput(input.value);
        if (parsed.error) {
          toast(`Некорректное значение: нужно ${parsed.error}`, 'error');
          input.value = model[field] ?? '';
          input.classList.remove('bad');
          return;
        }
        // Normalize the field so "1 000 000" style input cannot linger.
        input.value = parsed.value ?? '';
        applyLimitCellState(tr, cell, model, field);
        if (parsed.value === null) refreshFetcherLimits(rawId, { notify: false });
      });

      tr.querySelector(`[data-act="${cell}-reset"]`).addEventListener('click', (e) => {
        e.stopPropagation();
        setManualLimit(model, field, null);
        input.value = '';
        applyLimitCellState(tr, cell, model, field);
        refreshFetcherLimits(rawId, { notify: false });
      });
    }

    tr.querySelector('[data-act="probe"]')?.addEventListener('click', async (e) => {
      const probe = e.currentTarget;
      probe.textContent = 'проверяю…';
      probe.disabled = true;
      const r = await api('/api/probe-hosted-by', {
        providerId: $('#fSource').value || undefined,
        baseURL: $('#fBase').value.trim(),
        apiKey: $('#fKey').value.trim(),
        model: model.id,
        hostedBy: model.host,
      });
      if (!r.ok) {
        probe.textContent = 'проверить';
        probe.disabled = false;
        return toast(r.error, 'error', 6000);
      }
      if (r.status >= 200 && r.status < 300) {
        probe.outerHTML = `<span class="chip g" title="${esc(r.sentModel)} · ${r.elapsedMs} мс">работает</span>`;
        toast(`${r.sentModel} — OK за ${r.elapsedMs} мс`, 'ok');
      } else if (r.reason === 'noProvidersFiltered') {
        probe.outerHTML = `<span class="chip r">хостера нет</span>`;
        toast(`Хостер «${model.host || '—'}» недоступен для этой модели`, 'warn', 6000);
      } else {
        probe.outerHTML = `<span class="chip r" title="${esc(r.error || '')}">ошибка ${r.status}</span>`;
        toast(r.error || `HTTP ${r.status}`, 'error', 6000);
      }
    });
  });
}

/**
 * Pulls per-host limits for a fetched model and refreshes its row in place.
 * Called whenever the host of a row changes and again right before the models
 * are written to the config, so the config never gets stale context/output.
 * Limits typed by hand are never overwritten.
 */
async function refreshFetcherLimits(rawId, { notify = true } = {}) {
  const model = F.models.find((m) => m.rawId === rawId);
  if (!model?.id) return;
  const providerId = $('#fSource').value || undefined;
  const baseURL = $('#fBase').value.trim();
  const apiKey = $('#fKey').value.trim();
  if (!providerId && !baseURL) return;

  // Limits are fetched once per model and reused: the pre-write pass below asks
  // again for models it has already seen, and the host list never changes
  // between those two calls. `F.details` is cleared whenever a new fetch starts.
  const cacheKey = `${baseURL}|${model.id}`;
  let details = F.details.get(cacheKey);
  if (!details) {
    details = await api('/api/model-details', { providerId, baseURL, apiKey, model: model.id }).catch(() => null);
    if (!details?.ok) return;
    F.details.set(cacheKey, details);
  }

  for (const h of details.hosts || []) F.hosts.add(h.name);
  if (details.hosts?.length) renderFetcherHostList();

  const entry = pickHostEntry(details, model.host);
  if (model.host && !entry && details.hosts?.length) {
    if (notify) toast(`Хостер «${model.host}» не найден у провайдера для модели ${model.id}`, 'warn', 6000);
    return;
  }

  const nextContext = (entry ? entry.context : null) ?? details.context;
  const nextOutput = (entry ? entry.output : null) ?? details.output;
  const changed = [];
  const keptManual = [];

  for (const [field, next, label] of [
    ['context', nextContext, 'контекст'],
    ['output', nextOutput, 'выход'],
  ]) {
    if (isManualLimit(model.manual, field)) {
      if (next) keptManual.push(label);
    } else if (next && next !== model[field]) {
      changed.push(describeLimitChange(field, model[field], next));
      model[field] = next;
    }
  }

  if (!changed.length && !keptManual.length) return;
  refreshFetcherCells(rawId);
  if (!notify) return;
  if (changed.length) toast(`${model.id}: ${changed.join(', ')}`, 'ok');
  if (keptManual.length) toast(`${model.id}: ${keptManual.join(' и ')} ${keptManual.length > 1 ? 'оставлены' : 'оставлен'} вручную`, 'warn', 5000);
}

/** Rewrites the ctx/out cells of a single row without rebuilding the table (keeps input focus). */
function refreshFetcherCells(rawId) {
  const model = F.models.find((m) => m.rawId === rawId);
  if (!model) return;
  for (const tr of $$('#fetchTable tr[data-raw]')) {
    if (tr.dataset.raw !== rawId) continue;
    for (const [cell, field] of [['ctx', 'context'], ['out', 'output']]) {
      const input = tr.querySelector(`[data-cell="${cell}"] input`);
      // Never touch a field the user is editing right now.
      if (input && document.activeElement !== input) input.value = model[field] ?? '';
      applyLimitCellState(tr, cell, model, field);
    }
  }
}

const fetcherLimitTimers = new Map();

function scheduleFetcherLimits(rawId, delay = 500) {
  let run = fetcherLimitTimers.get(rawId);
  if (!run || run.delay !== delay) {
    run = debounce(() => refreshFetcherLimits(rawId), delay);
    run.delay = delay;
    fetcherLimitTimers.set(rawId, run);
  }
  run();
}

function updateSelBar() {
  const n = F.checked.size;
  const target = fetchTarget();
  $('#selCount').textContent = String(n);
  $('#fAdd').disabled = n === 0 || !target;
  $('#fAdd').textContent = target ? `Добавить в ${target}` : 'Добавить модели';
}

async function addFetchedModels() {
  const target = fetchTarget();
  if (!target) return toast('Выберите провайдера, куда добавить модели', 'error');
  const chosen = F.models.filter((m) => F.checked.has(m.rawId));
  if (!chosen.length) return;

  // Refuse to write a row whose limit field currently holds invalid text.
  const invalid = chosen.filter((m) => m.invalid.context || m.invalid.output);
  if (invalid.length) return toast(`Исправьте лимиты: ${invalid.map((m) => m.id).join(', ')}`, 'error', 7000);

  const existing = existingModelKeys(target);
  const conflicts = chosen.filter((m) => isInConfig(existing, m.id, m.host));
  if (conflicts.length) {
    const ok = confirm(`У провайдера «${target}» уже есть ${conflicts.length} ${plural(conflicts.length, 'модель', 'модели', 'моделей')} из выбранных. Заменить их?`);
    if (!ok) return;
  }

  // Limits are per host, so refresh them for the exact hosts being written.
  if ($('#fSource').value || $('#fBase').value.trim()) {
    const statusBefore = $('#fStatus').textContent;
    let done = 0;
    $('#fStatus').textContent = `Уточняю лимиты по хостерам… 0/${chosen.length}`;
    await mapLimit(chosen, 6, async (m) => {
      await refreshFetcherLimits(m.rawId, { notify: false });
      $('#fStatus').textContent = `Уточняю лимиты по хостерам… ${++done}/${chosen.length}`;
    });
    $('#fStatus').textContent = statusBefore;
  }

  if (!(await mutate((d) => {
    const pv = d.provider[target];
    if (!pv) throw new Error(`Провайдер «${target}» не найден`);
    pv.models = pv.models && typeof pv.models === 'object' ? pv.models : {};
    for (const m of chosen) {
      const value = {};
      if (m.name) value.name = m.name;
      if (m.context || m.output) value.limit = { ...(m.context && { context: m.context }), ...(m.output && { output: m.output }) };
      pv.models[modelKey(m.id, m.host)] = value;
    }
  }))) return;

  F.checked.clear();
  S.activeProvider = target;
  renderFetcherTable();
  toast(`Добавлено ${chosen.length} ${plural(chosen.length, 'модель', 'модели', 'моделей')} → ${target}`, 'ok');
}

// ---------------------------------------------------------------------------
// Raw JSONC
// ---------------------------------------------------------------------------

/**
 * A textarea always reports LF, but the file may use CRLF. Converting back
 * before the text reaches the server keeps a Windows config from being
 * silently rewritten with LF line endings.
 */
const withFileEol = (text) => (S.style?.eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text);

/** Indentation unit of the file itself: a tab or its detected number of spaces. */
function indentUnit() {
  const indent = S.style?.indent;
  if (indent === '\t') return '\t';
  return ' '.repeat(Math.max(1, Math.min(8, String(indent || '  ').length)));
}

/** Tab / Shift+Tab over the selection, matching the file's own indentation. */
function indentSelection(ta, outdent) {
  const unit = indentUnit();
  const { value, selectionStart: start, selectionEnd: end } = ta;

  // No selection: one unit at the caret.
  if (start === end && !outdent) {
    ta.value = value.slice(0, start) + unit + value.slice(end);
    ta.selectionStart = ta.selectionEnd = start + unit.length;
    return;
  }
  if (start === end) {
    // Shift+Tab at the caret: drop one unit of the indentation before it.
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const before = value.slice(lineStart, start);
    const spaces = before.match(/ +$/)?.[0].length ?? 0;
    const cut = before.endsWith('\t') ? 1 : Math.min(spaces, unit.length);
    if (!cut) return;
    ta.value = value.slice(0, start - cut) + value.slice(start);
    ta.selectionStart = ta.selectionEnd = start - cut;
    return;
  }

  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const block = value.slice(lineStart, end);
  const width = unit.length || 1;
  const next = block
    .split('\n')
    .map((line) => {
      if (!outdent) return unit + line;
      const m = line.match(/^(\t| +)/);
      return m ? line.slice(Math.min(m[0].length, width)) : line;
    })
    .join('\n');
  ta.value = value.slice(0, lineStart) + next + value.slice(end);
  ta.selectionStart = lineStart;
  ta.selectionEnd = lineStart + next.length;
}

/** Keeps the current line's indentation when Enter starts a new one. */
function autoIndent(ta) {
  const { value, selectionStart: start, selectionEnd: end } = ta;
  if (start !== end) return false;
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const line = value.slice(lineStart, start);
  // Only at the end of the line: indenting in the middle of text is a surprise.
  if (line.trimEnd() !== line) return false;
  const lead = line.match(/^[ \t]*/)[0];
  const deeper = /[{[]\s*$/.test(line) ? indentUnit() : '';
  // LF only: the textarea normalizes CRLF, so offsets would drift.
  const insert = `\n${lead}${deeper}`;
  ta.value = value.slice(0, start) + insert + value.slice(end);
  ta.selectionStart = ta.selectionEnd = start + insert.length;
  return true;
}

function highlightJsonc(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      let j = src[i + 1] === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2);
      j = j === -1 ? n : src[i + 1] === '/' ? j : j + 2;
      out.push(`<span class="c">${esc(src.slice(i, j))}</span>`);
      i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      j++;
      let k = j;
      while (k < n && /\s/.test(src[k])) k++;
      out.push(`<span class="${src[k] === ':' ? 'k' : 's'}">${esc(src.slice(i, j))}</span>`);
      i = j;
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i;
      while (j < n && /[0-9.eE+-]/.test(src[j])) j++;
      out.push(`<span class="n">${esc(src.slice(i, j))}</span>`);
      i = j;
      continue;
    }
    const word = ['false', 'true', 'null'].find((w) => src.startsWith(w, i));
    if (word) {
      out.push(`<span class="b">${word}</span>`);
      i += word.length;
      continue;
    }
    out.push(esc(c));
    i++;
  }
  return out.join('');
}

function syncRawEditor(force = false) {
  const ta = $('#rawInput');
  if (!ta) return;
  // `S.rawDraftDirty` means the text area holds text that has not been validated
  // into S.raw yet; overwriting it here would silently drop the user's typing.
  if (force && !S.rawDraftDirty) ta.value = S.raw;
  // Tabs in the source must not look wider than the surrounding indentation.
  document.documentElement.style.setProperty('--tab', S.style?.indent === '\t' ? '4' : '2');
  updateRawHighlight();
  updateRawValidity();
}

function updateRawHighlight() {
  const text = $('#rawInput').value;
  $('#rawHl').innerHTML = highlightJsonc(text) + '\n';
  $('#rawGutter').textContent = text.split('\n').map((_, i) => i + 1).join('\n');
}

/**
 * Called on every change of the text area: the draft flag and the header state
 * must follow the typing, not only the debounced validation.
 */
function markRawEdited() {
  S.rawDraftDirty = true;
  updateRawHighlight();
  updateStatus();
  validateRawDebounced();
}

function updateRawValidity() {
  const el = $('#rawValid');
  if (S.rawInvalid) {
    el.className = 'valid bad';
    el.innerHTML = `<i></i> ${esc(S.rawError || 'JSON невалиден')}`;
  } else {
    el.className = 'valid';
    const style = S.style || {};
    const indent = style.indent === '\t' ? 'табы' : `${(style.indent || '  ').length} пробела`;
    el.innerHTML = `<i></i> JSONC валиден · отступы: ${esc(indent)} · ${style.eol === '\r\n' ? 'CRLF' : 'LF'}`;
  }
  $('#btnSave').disabled = S.rawInvalid;
}

const validateRawDebounced = debounce(async () => {
  const text = withFileEol($('#rawInput').value);
  try {
    const r = await api('/api/validate', { raw: text });
    if (r.parseError) {
      S.rawInvalid = true;
      S.rawError = `Строка ${text.slice(0, r.parseError.pos).split('\n').length}: ${r.parseError.message}`;
      return updateRawValidity();
    }
    Object.assign(S, { rawInvalid: false, rawError: '', raw: text, data: r.data, style: r.style, parseError: null });
    S.rawDraftDirty = false;
    updateRawValidity();
    // The sidebar and the summary follow the text, but the panes are left alone:
    // a re-render here would steal focus from the editor.
    emit('change', { render: false });
  } catch (err) {
    toast(err.message, 'error');
  }
}, 300);

async function formatRaw() {
  const ta = $('#rawInput');
  const r = await api('/api/format', { raw: withFileEol(ta.value) });
  if (!r.ok) return toast(`Не удалось отформатировать: ${r.error}`, 'error');
  if (r.raw === withFileEol(ta.value)) return toast('Уже отформатировано — изменений нет', 'ok');

  // Formatting rewrites the whole text, so it is confirmed first.
  openModal(
    'Форматирование изменит текст',
    `<div class="modal-note">Отступы выравниваются по стилю файла.
      Комментарии и порядок ключей сохраняются.</div>
     <div class="modal-actions">
       <button class="btn" id="fmtCancel">Отмена</button>
       <button class="btn primary" id="fmtApply">Применить форматирование</button>
     </div>`,
  );
  $('#fmtCancel').addEventListener('click', closeModal);
  $('#fmtApply').addEventListener('click', () => {
    ta.value = r.raw;
    markRawEdited();
    closeModal();
    toast('Форматирование применено — не забудьте сохранить', 'ok');
  });
}

// ---------------------------------------------------------------------------
// Template
// ---------------------------------------------------------------------------

function renderTemplateTabInfo() {
  const providers = Object.keys(S.data?.provider || {}).length;
  const models = Object.values(S.data?.provider || {}).reduce((n, pv) => n + Object.keys(pv?.models || {}).length, 0);
  const when = S.mtime ? new Date(S.mtime).toLocaleString('ru-RU') : '—';
  const size = S.size ? `${(S.size / 1024).toFixed(1)} КБ` : '—';
  $('#curInfo').textContent = `${S.path} · изменён ${when} · ${size}`;
  const indent = S.style?.indent === '\t' ? 'табы' : `${(S.style?.indent || '  ').length} пробела`;
  $('#curChips').innerHTML = [
    `<span class="chip">${providers} ${plural(providers, 'провайдер', 'провайдера', 'провайдеров')}</span>`,
    `<span class="chip">${models} ${plural(models, 'модель', 'модели', 'моделей')}</span>`,
    `<span class="chip">${esc(size)}</span>`,
    `<span class="chip g">${S.style?.eol === '\r\n' ? 'CRLF' : 'LF'}</span>`,
    `<span class="chip">${esc(indent)}</span>`,
  ].join('');
  if (document.activeElement !== $('#tplText')) $('#tplText').value = S.template;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

function switchTab(name) {
  S.tab = name;
  $$('#tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  if (name === 'raw') syncRawEditor(true);
  if (name === 'template') {
    renderTemplateTabInfo();
    loadTemplate()
      .then(renderTemplateTabInfo)
      .catch((err) => toast(err.message, 'error'));
  }
  if (name === 'fetcher') {
    renderFetcherSources();
    renderFetcherTable();
  }
  if (name === 'providers') {
    renderSidebar();
    renderRootList();
    renderProviderPane();
  }
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

/**
 * Light/dark switch. The saved choice wins over the OS setting; without one the
 * app keeps following the system. The colour change is a circle reveal from the
 * switch where View Transitions exist, otherwise a short fade.
 */
function initTheme() {
  const btn = $('#themeToggle');
  const root = document.documentElement;
  const systemDark = matchMedia('(prefers-color-scheme: dark)');

  const saved = () => {
    try {
      return localStorage.getItem('theme');
    } catch {
      return null;
    }
  };

  const sync = () => {
    const dark = root.dataset.theme === 'dark';
    btn.setAttribute('aria-checked', String(dark));
    btn.title = dark ? 'Светлая тема' : 'Тёмная тема';
    btn.setAttribute('aria-label', btn.title);
  };

  const setTheme = (dark, { animate = true, persist = true } = {}) => {
    const next = dark ? 'dark' : 'light';
    if (persist) {
      try {
        localStorage.setItem('theme', next);
      } catch {
        // Storage is blocked; the choice just will not survive a reload.
      }
    }
    if (root.dataset.theme === next) return;
    if (!animate) {
      root.dataset.theme = next;
      sync();
      return;
    }
    if (!document.startViewTransition) {
      root.classList.add('theme-anim');
      root.dataset.theme = next;
      sync();
      setTimeout(() => root.classList.remove('theme-anim'), 300);
      return;
    }
    const box = btn.getBoundingClientRect();
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const far = Math.hypot(Math.max(cx, innerWidth - cx), Math.max(cy, innerHeight - cy));
    root.style.setProperty('--tt-x', `${cx}px`);
    root.style.setProperty('--tt-y', `${cy}px`);
    root.style.setProperty('--tt-r', `${far}px`);
    let transition;
    try {
      transition = document.startViewTransition(() => {
        root.dataset.theme = next;
        sync();
      });
    } catch {
      // A transition can be refused (e.g. while another one runs): switch plainly.
      root.dataset.theme = next;
      sync();
      return;
    }
    transition.finished
      .catch(() => {})
      .finally(() => {
        root.style.removeProperty('--tt-x');
        root.style.removeProperty('--tt-y');
        root.style.removeProperty('--tt-r');
      });
  };

  btn.addEventListener('click', () => setTheme(root.dataset.theme !== 'dark'));
  // Follow the OS only while the user has not picked a side.
  systemDark.addEventListener('change', (event) => {
    if (!saved()) setTheme(event.matches, { persist: false });
  });
  sync();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function bindEvents() {
  $$('#tabs .tab').forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));

  // A save must see the text area's latest text: without the flush, Ctrl+S within
  // the validation debounce would write the previous content.
  const saveNow = async () => {
    if (validateRawDebounced.pending()) await validateRawDebounced.flush();
    await save();
  };

  $('#btnSave').addEventListener('click', saveNow);
  $('#btnDiscard').addEventListener('click', discard);
  $('#btnReload').addEventListener('click', reload);
  $('#btnAddProvider').addEventListener('click', addProvider);
  $('#btnAddRoot').addEventListener('click', addRootKey);
  $('#provSearch').addEventListener('input', applyProviderFilter);

  $('#diskReload').addEventListener('click', reload);
  $('#diskHide').addEventListener('click', hideDiskBanner);

  // fetcher
  $('#fSource').addEventListener('change', applyFetcherSource);
  $('#fFetch').addEventListener('click', doFetch);
  $('#fFilter').addEventListener('input', (e) => {
    F.filter = e.target.value.trim();
    renderFetcherTable();
  });
  $('#fTarget').addEventListener('change', () => {
    renderFetcherHostList();
    renderFetcherTable();
  });
  $('#fClear').addEventListener('click', () => {
    F.checked.clear();
    renderFetcherTable();
  });
  $('#fAdd').addEventListener('click', addFetchedModels);

  // drawer and modal
  $('#dClose').addEventListener('click', closeDrawerGuarded);
  $('#dCancel').addEventListener('click', closeDrawerGuarded);
  $('#dApply').addEventListener('click', applyDrawer);
  $('#dDelete').addEventListener('click', deleteFromDrawer);
  $('#scrim').addEventListener('click', closeDrawerGuarded);
  $('#modalClose').addEventListener('click', closeModal);
  $('#modalScrim').addEventListener('click', closeModal);

  // raw
  const ta = $('#rawInput');
  ta.addEventListener('input', markRawEdited);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      indentSelection(ta, e.shiftKey);
    } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (!autoIndent(ta)) return;
    } else {
      return;
    }
    markRawEdited();
  });
  $('#rawCheck').addEventListener('click', async () => {
    const r = await api('/api/validate', { raw: withFileEol(ta.value) });
    if (r.parseError) toast(`Ошибка: ${r.parseError.message}`, 'error', 7000);
    else toast('JSONC валиден', 'ok');
  });
  $('#rawFormat').addEventListener('click', formatRaw);
  $('#rawSave').addEventListener('click', saveNow);

  // template
  $('#tplSave').addEventListener('click', () => saveTemplate($('#tplText').value));
  $('#tplRestore').addEventListener('click', restoreTemplate);
  $('#curReload').addEventListener('click', reload);
  $('#curCopyPath').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(S.path);
      toast('Путь скопирован', 'ok');
    } catch {
      toast('Не удалось скопировать', 'error');
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveNow();
    }
    if (e.key !== 'Escape') return;
    // Esc in a search field clears it instead of closing whatever is open.
    const field = e.target;
    if (field instanceof HTMLInputElement && field.matches('#provSearch, #modelSearch, #fFilter') && field.value) {
      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    if ($('#modal').classList.contains('on')) closeModal();
    else if ($('#drawer').classList.contains('on')) closeDrawerGuarded();
  });

  window.addEventListener('beforeunload', (e) => {
    if (hasUnsaved()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

(async function main() {
  on('loaded', () => {
    hideDiskBanner();
    S.rawDraftDirty = false;
    redraw({ forceRaw: true });
  });
  on('change', (opts = {}) => redraw({ panes: opts.render !== false }));
  on('saved', () => {
    hideDiskBanner();
    syncRawEditor(true);
    updateStatus();
    renderTemplateTabInfo();
  });

  bindEvents();
  initTheme();
  try {
    await loadState();
  } catch (err) {
    toast(err.message, 'error', 10000);
    $('#status').className = 'status error';
    $('#status').innerHTML = '<i></i> Не удалось загрузить конфиг';
    return;
  }
  switchTab('providers');
  setInterval(pollDisk, 2000);
  // A background tab is throttled to ~1 timer per minute, so check again on return.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollDisk();
  });
})();
