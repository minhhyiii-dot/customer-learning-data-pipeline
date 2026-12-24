import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncConfig } from '../../src/sync/config.mjs';
import { normalizeAndValidate, normalizeSource } from '../../src/sync/adapter.mjs';
import { buildWorkflows } from '../../src/sync/build-workflows.mjs';
import { fixtures, addPc, put, EMPLOYEE_ID } from '../../demo/fixtures/sheets.mjs';

test('new config and generated workflow use L for the Phocap manager', async () => {
  assert.equal(createSyncConfig().mapping.pc_owner_column_index, 11);
  const { main } = await buildWorkflows();
  assert.match(main.nodes.find(n => n.name === '1. Request').parameters.jsCode, /"pc_owner_column_index":11/);
});

test('L manager resolves across cohorts while K checkboxes stay booleans', () => {
  const f = fixtures({ pcOwnerColumn: 11 });
  addPc(f.pc, { owner: 'Mentor Minh' });
  addPc(f.pc, { title: 'K22', owner: 'Mentor Minh' });
  put(f.pc, 'K21', 6, 10, true);
  const result = normalizeAndValidate([f.pc, f.vh1], {}, f.config);
  assert.equal(result.can_apply, true);
  assert.equal(result.normalized.customers.length, 1);
  assert.equal(result.normalized.customers[0].owner_employee_id, EMPLOYEE_ID);
  assert.equal(result.normalized.customers[0].cohort_code, 'K22');
  assert.equal(result.envelopes[0].raw.grid.sheets[0].data[0].rowData[5].values[10].effectiveValue.boolValue, true);
});

test('historical captures without the column field continue to read K', () => {
  const f = fixtures();
  delete f.config.mapping.pc_owner_column_index;
  addPc(f.pc, { owner: 'Mentor Minh' });
  const result = normalizeAndValidate([f.pc, f.vh1], {}, f.config);
  assert.equal(result.can_apply, true);
  assert.equal(result.normalized.customers[0].owner_employee_id, EMPLOYEE_ID);
});

test('L still requires the correct header and a confirmed employee alias', () => {
  const f = fixtures({ pcOwnerColumn: 11 });
  addPc(f.pc, { owner: 'Unconfirmed manager' });
  let source = normalizeSource(f.pc);
  assert(source.issues.some(i => i.code === 'UNKNOWN_EMPLOYEE' && i.field === 'L'));
  put(f.pc, 'K21', 5, 11, 'Ngày nhận data');
  source = normalizeSource(f.pc);
  assert(source.issues.some(i => i.code === 'HEADER_MISMATCH' && i.field === 'L'));
});

test('unsupported owner-column configuration blocks the batch', () => {
  const f = fixtures();
  f.config.mapping.pc_owner_column_index = 12;
  assert.equal(normalizeAndValidate([f.pc, f.vh1], {}, f.config).can_apply, false);
});
