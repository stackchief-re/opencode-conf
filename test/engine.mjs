// Checks for the JSONC engine. Run: bin\node.exe test\engine.mjs
//
// The engine edits the file the user keeps on disk, so every case here is about
// text that must survive: comments, key order, indentation, EOL, BOM.

import { parseWithStyle, patchText, formatText } from '../lib/jsonc.mjs';

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`);
};

const config = `{
  "$schema": "https://opencode.ai/config.json",
  // Providers live here
  "provider": {
    "openrouter": {
      "name": "OpenRouter",
      "options": {
        "baseURL": "https://openrouter.ai/api/v1",
        "headers": { "HTTP-Referer": "https://example.com" }
      },
      "models": {
        "anthropic/claude-sonnet-4": {
          "name": "Claude Sonnet 4",
          "limit": { "context": 200000, "output": 64000 }
        },
        // cheap one
        "deepseek/deepseek-chat": {
          "name": "DeepSeek Chat",
          "limit": { "context": 128000, "output": 8192 }
        }
      }
    }
  },
  "model": "openrouter/anthropic/claude-sonnet-4"
}
`;

const data = () => parseWithStyle(config).data;
const clone = (v) => JSON.parse(JSON.stringify(v));

// --- parsing and style ------------------------------------------------------

check('parses JSONC', data().provider.openrouter.models['deepseek/deepseek-chat'].name === 'DeepSeek Chat');
check('style: two spaces', parseWithStyle(config).style.indent === '  ');
check('style: LF', parseWithStyle(config).style.eol === '\n');
check('style: final newline', parseWithStyle(config).style.finalNewline === true);
check('style: tabs', parseWithStyle('{\n\t"a": 1\n}\n').style.indent === '\t');
check('style: CRLF', parseWithStyle('{\r\n  "a": 1\r\n}\r\n').style.eol === '\r\n');
check('style: BOM', parseWithStyle('\uFEFF{\n  "a": 1\n}\n').style.bom === true);
check('trailing comma accepted', parseWithStyle('{\n  "a": 1,\n}\n').data.a === 1);

const bad = (text) => {
  try {
    parseWithStyle(text);
    return null;
  } catch (err) {
    return err;
  }
};
const syntaxError = bad('{"a": }');
check('syntax error reported', syntaxError && typeof syntaxError.pos === 'number', syntaxError?.message);
check('syntax error position', bad('{"a": }')?.pos === 6);
check('empty text is invalid', Boolean(bad('')));

// --- no-op ------------------------------------------------------------------

const noop = patchText(config, data());
check('no-op keeps every byte', noop.changed === false && noop.raw === config);

// --- edits ------------------------------------------------------------------

const apply = (fn) => {
  const next = clone(data());
  fn(next);
  return patchText(config, next).raw;
};

const added = apply((d) => {
  d.provider.openrouter.models['openai/gpt-5'] = { name: 'GPT-5' };
});
check('add model keeps comments', added.includes('// cheap one') && added.includes('// Providers live here'));
check('add model keeps key order', added.indexOf('deepseek/deepseek-chat') < added.indexOf('openai/gpt-5'));
check('add model is valid', parseWithStyle(added).data.provider.openrouter.models['openai/gpt-5'].name === 'GPT-5');

const inserted = apply((d) => {
  d.provider.openrouter.models = { 'openai/gpt-5': { name: 'GPT-5' }, ...d.provider.openrouter.models };
});
check('new key goes first', inserted.indexOf('openai/gpt-5') < inserted.indexOf('anthropic/claude-sonnet-4'));

const renamed = apply((d) => {
  const models = d.provider.openrouter.models;
  const next = {};
  for (const [key, value] of Object.entries(models)) {
    next[key === 'anthropic/claude-sonnet-4' ? 'anthropic/claude-sonnet-4-2025' : key] = value;
  }
  d.provider.openrouter.models = next;
});
check('rename rewrites only the key', renamed.includes('"anthropic/claude-sonnet-4-2025": {'));
check('rename keeps the value text', renamed.includes('"limit": { "context": 200000, "output": 64000 }'));
check('rename keeps position', renamed.indexOf('claude-sonnet-4-2025') < renamed.indexOf('deepseek/deepseek-chat'));

const removed = apply((d) => {
  delete d.provider.openrouter.models['deepseek/deepseek-chat'];
});
check('delete model removes its comment', !removed.includes('// cheap one'));
check('delete model keeps the rest', removed.includes('claude-sonnet-4') && removed.includes('// Providers live here'));

const emptied = apply((d) => {
  d.provider.openrouter.models = {};
});
check('emptied object stays on one line', emptied.includes('"models": {}'), emptied);

const limit = apply((d) => {
  d.provider.openrouter.models['anthropic/claude-sonnet-4'].limit.context = 250000;
});
check('changed number is inline', limit.includes('"context": 250000, "output": 64000'));
check('changed number touches one line', limit.split('\n').length === config.split('\n').length);

const root = apply((d) => {
  d.theme = 'opencode';
});
check('root key appended last', root.trimEnd().endsWith('}') && root.includes('"theme": "opencode"'));

const crlf = config.replace(/\n/g, '\r\n');
const crlfData = clone(parseWithStyle(crlf).data);
crlfData.theme = 'x';
const crlfOut = patchText(crlf, crlfData).raw;
check('CRLF preserved', !/[^\r]\n/.test(crlfOut));

const bom = '\uFEFF' + config;
const bomData = clone(parseWithStyle(bom).data);
bomData.theme = 'x';
check('BOM preserved', patchText(bom, bomData).raw.startsWith('\uFEFF'));

const tabs = config.replace(/^ +/gm, (m) => '\t'.repeat(m.length / 2));
const tabsData = clone(parseWithStyle(tabs).data);
tabsData.theme = 'x';
check('tabs preserved', patchText(tabs, tabsData).raw.includes('\n\t"theme"'));

const arr = apply((d) => {
  d.instructions = ['be brief', 'use russian'];
});
check('new array is valid', JSON.stringify(parseWithStyle(arr).data.instructions) === '["be brief","use russian"]');

// --- formatting -------------------------------------------------------------

const formatted = formatText(config);
check('format keeps comments', formatted.includes('// Providers live here') && formatted.includes('// cheap one'));
check('format keeps keys', formatted.includes('"deepseek/deepseek-chat"'));
check('format keeps style', formatText(tabs).includes('\n\t"provider"'));

console.log(`\n${failed ? `${failed} failed` : 'all passed'}`);
process.exit(failed ? 1 : 0);
