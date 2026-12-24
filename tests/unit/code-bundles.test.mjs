import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { bundleCode, selectCodeBundles } from '../../src/sync/code-bundles.mjs';

const modules = {
  runtime: await fs.readFile(new URL('../../src/sync/runtime-code.mjs', import.meta.url), 'utf8'),
  adapter: (await fs.readFile(new URL('../../src/sync/adapter.mjs', import.meta.url), 'utf8')).replace(/^import \{ resolveContactIdentity \} from '\.\/contact-identity\.mjs';\r?\n/m, ''),
  contact: await fs.readFile(new URL('../../src/sync/contact-identity.mjs', import.meta.url), 'utf8'),
};
const strip = source => source.replace(/^export\s+/gm, '');
const execute = (body, moduleSet = modules, full = false, context = {}) => JSON.parse(JSON.stringify(vm.runInNewContext(
  `(function(){${full ? `${Object.values(moduleSet).map(strip).join('\n')}\n${body}` : bundleCode(body, moduleSet)}})()`, context,
)));

test('pass-through n8n Code carries no helper bundle and preserves its result', () => {
  const body = 'return [{json:$input.first().json}];';
  assert.deepEqual(selectCodeBundles(body, modules), { names: [], source: '', fallback: false });
  assert.equal(bundleCode(body, modules), body);
  const context = { $input: { first: () => ({ json: { status: 'unchanged', nested: [1, 2] } }) } };
  assert.deepEqual(execute(body, modules, false, context), execute(body, modules, true, context));
});

test('runtime helper and its private transitive calls produce the full-bundle result', () => {
  const body = `return errorMail({status:'failed',batch_key:'batch-1',issues:[{code:'read_error',severity:'blocking',message:'Bearer private-token'}]});`;
  assert.deepEqual(selectCodeBundles(body, modules).names, ['runtime']);
  const result = execute(body);
  assert.deepEqual(result, execute(body, modules, true));
  assert.ok(result.message.includes('[redacted]'));
  assert.ok(!result.message.includes('private-token'));
});

test('adapter helper keeps its entire module and no unused runtime module', () => {
  const body = `return sourceReadPlan({spreadsheetId:'sheet-pc',sheets:[{properties:{title:'K21',sheetId:1,gridProperties:{rowCount:1000,columnCount:12}}}]},{spreadsheet_id:'sheet-pc',program_code:'PHO_CAP'});`;
  assert.deepEqual(selectCodeBundles(body, modules).names, ['adapter', 'contact']);
  assert.deepEqual(execute(body), execute(body, modules, true));
  assert.deepEqual(execute(body).ranges, ["'K21'!A1:L1000"]);
});

test('direct private constant/function references retain their declaring module', () => {
  for (const body of ['return ADAPTER_SLOT_COUNT;', 'return nullable("  ");', 'return MEMORY_COLUMNS;']) {
    assert.deepEqual(execute(body), execute(body, modules, true));
  }
  assert.deepEqual(selectCodeBundles('return ADAPTER_SLOT_COUNT;', modules).names, ['adapter', 'contact']);
  assert.deepEqual(selectCodeBundles('return MEMORY_COLUMNS;', modules).names, ['runtime']);
});

test('cross-module dependency closure includes private bindings, without rewriting functions', () => {
  const linked = {
    runtime: 'function formatName(value) { return canonicalName(value) + SUFFIX; }',
    adapter: 'const SUFFIX = "!";\nfunction canonicalName(value) { return String(value).trim().toUpperCase(); }',
  };
  const body = 'return formatName("  lua hoa  ");';
  const selected = selectCodeBundles(body, linked);
  assert.deepEqual(selected.names, ['runtime', 'adapter']);
  assert.equal(selected.fallback, false);
  assert.ok(selected.source.includes(linked.runtime));
  assert.deepEqual(execute(body, linked), execute(body, linked, true));
  assert.equal(execute(body, linked), 'LUA HOA!');
});

test('references in template substitutions retain helpers; substrings do not', () => {
  const body = 'return `Name: ${normalizeLabel("  LÚA HÓA ")}`;';
  assert.deepEqual(selectCodeBundles(body, modules).names, ['adapter', 'contact']);
  assert.deepEqual(execute(body), execute(body, modules, true));
  assert.deepEqual(selectCodeBundles('return "safeIssueExtra normalizeLabelExtra";', modules).names, []);
});

test('unsupported declaration shape conservatively retains both complete modules', () => {
  const ambiguous = { runtime: 'const { value: setting } = {value: 8};', adapter: 'function echo(value) { return value; }' };
  const body = 'return setting;';
  const selected = selectCodeBundles(body, ambiguous);
  assert.equal(selected.fallback, true);
  assert.deepEqual(selected.names, ['runtime', 'adapter']);
  assert.deepEqual(execute(body, ambiguous), execute(body, ambiguous, true));
});

test('nested templates, regex, comments and division do not hide module declarations', () => {
  const tricky = {
    runtime: 'function nested(value) { /* } */ return `${`prefix ${value / 2}`} ${/[{}]/.test("{")}`; }\nfunction tail() { return 9; }',
    adapter: 'const OTHER = 2;',
  };
  assert.deepEqual(selectCodeBundles('return tail();', tricky).names, ['runtime']);
  assert.deepEqual(execute('return nested(4);', tricky), execute('return nested(4);', tricky, true));
});

test('imports are rejected and malformed metadata cannot silently omit dependencies', () => {
  assert.throws(() => selectCodeBundles('return fn();', { runtime: 'import fn from "elsewhere";' }), /import-free/);
  assert.equal(selectCodeBundles('return 1;', { runtime: 'function broken() {' }).fallback, true);
  assert.throws(() => selectCodeBundles(null, modules), /body/);
});
