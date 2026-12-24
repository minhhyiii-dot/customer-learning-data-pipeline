import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSource, assembleBatch, cohortIdentityGroup } from '../../src/sync/adapter.mjs';
import { fixtures, addPc, addVh1, put, EMPLOYEE_ID } from '../../demo/fixtures/sheets.mjs';

const run = (f, context = {}) => assembleBatch([normalizeSource(f.pc), normalizeSource(f.vh1)], context);

test('same code across cohorts merges despite changed contacts, notes and manager', () => {
  const f = fixtures();
  addPc(f.pc, { title: 'K21', code: 'K21001', name: 'Nguyễn Minh', phone: '001111', owner: 'mentor minh' });
  addPc(f.pc, { title: 'K22', code: 'K21001', name: '  NGUYỄN   MINH ', phone: '002222' });
  put(f.pc, 'K21', 6, 7, 'Hoãn lịch'); put(f.pc, 'K22', 6, 7, 'Đăng ký mới');
  const result = run(f);
  assert.equal(result.can_apply, true, JSON.stringify(result.issues));
  assert.equal(result.normalized.customers.length, 1);
  const c = result.normalized.customers[0];
  assert.equal(c.customer_code, 'K21001'); assert.equal(c.cohort_code, 'K22');
  assert.equal(c.phone_raw, '002222'); assert.equal(c.owner_employee_id, EMPLOYEE_ID);
  assert.deepEqual(c.cohort_notes.map(n => n.cohort_code), ['K22', 'K21']);
  f.pc.metadata.sheets.reverse(); f.pc.grid.sheets.reverse();
  assert.deepEqual(run(f).normalized, result.normalized);
});

test('cohort ordering is numeric, not lexical', () => {
  const f = fixtures();
  for (const s of f.pc.metadata.sheets) if (s.properties.title === 'K21') s.properties.title = 'K9'; else if (s.properties.title === 'K22') s.properties.title = 'K10';
  for (const s of f.pc.grid.sheets) if (s.properties.title === 'K21') s.properties.title = 'K9'; else if (s.properties.title === 'K22') s.properties.title = 'K10';
  f.pc.covered_ranges = ["'K9'!A1:L1100", "'K10'!A1:L1100"];
  addPc(f.pc, { title: 'K9', code: 'K9001' }); addPc(f.pc, { title: 'K10', code: 'K9001' });
  assert.equal(run(f).normalized.customers[0].cohort_code, 'K10');
});

test('conflicting identity excludes only that code including VH1 learning', () => {
  const f = fixtures();
  addPc(f.pc, { title: 'K21', code: 'K21001', name: 'Anh Minh' });
  addPc(f.pc, { title: 'K22', code: 'K21001', name: 'Nguyễn Minh' });
  addVh1(f.vh1, { code: 'K21001' }); put(f.vh1, 'CHANG_1', 7, 8, 'Đạt');
  addPc(f.pc, { title: 'K22', row: 7, code: 'K22002', name: 'Khách khác' });
  const result = run(f);
  assert.equal(result.can_apply, true);
  assert.deepEqual(result.normalized.customers.map(c => c.customer_code), ['K22002']);
  for (const field of ['weekly_progress', 'stage_assessments', 'vh1_enrollments', 'name_pairs']) assert(!result.normalized[field].some(r => r.customer_code === 'K21001'));
  const pc = result.envelopes.find(e => e.source.program_code === 'PHO_CAP');
  assert.equal(pc.normalized.pc_cohort_groups.find(g => g.customer_code === 'K21001').rows.length, 2);
  assert.deepEqual(pc.normalized.skipped_customer_codes, ['K21001']);
});

test('approved identity needs matching group and valid observation; rejected/old approval stays excluded', () => {
  const f = fixtures(); addPc(f.pc, { title: 'K21', name: 'Anh Minh' }); addPc(f.pc, { title: 'K22', name: 'Nguyễn Minh' });
  const group = run(f).envelopes[0].normalized.pc_cohort_groups[0];
  const context = { memory_rows: [{ id: 1, entry_kind: 'cohort_identity_proposal', state: 'approved',
    context_json: JSON.stringify({ customer_code: 'K21001', observed_run_id: 'observed', identity_group: group.identity_group }) }],
    cohort_identity_valid_observations: [{ customer_code: 'K21001', observed_run_id: 'observed' }] };
  assert.equal(run(f, context).normalized.customers.length, 1);
  context.cohort_identity_valid_observations = []; assert.equal(run(f, context).normalized.customers.length, 0);
  context.cohort_identity_valid_observations = [{ customer_code: 'K21001', observed_run_id: 'observed' }];
  context.memory_rows[0].state = 'rejected'; assert.equal(run(f, context).normalized.customers.length, 0);
});

test('duplicate inside one cohort remains blocking', () => {
  const f = fixtures(); addPc(f.pc); addPc(f.pc, { row: 7 });
  const result = run(f); assert.equal(result.can_apply, false);
  assert(result.issues.some(i => i.code === 'DUPLICATE_CUSTOMER_CODE'));
});

test('loss of highest cohort preserves PC data and reports while valid VH1 can continue', () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const result = run(f, { pc_enrollments: [{ customer_code: 'K21001', cohort_code: 'K22' }, { customer_code: 'K21999', cohort_code: 'K21' }] });
  assert.equal(result.can_apply, true);
  assert.equal(result.envelopes[0].normalized.customers.length, 0);
  assert.equal(result.envelopes[1].normalized.customers.length, 1);
  assert(result.issues.some(i => i.code === 'PC_COHORT_ROW_MISSING'));
  assert(result.issues.some(i => i.code === 'PC_CUSTOMER_ROW_MISSING'));
});

test('identity key ignores row/contact edits but retains accents and cohort identity', () => {
  const a = [{ source_sheet_id: 1, source_row: 6, cohort_code: 'K21', full_name: 'Nam', phone_raw: '01' }];
  assert.deepEqual(cohortIdentityGroup(a), cohortIdentityGroup([{ ...a[0], source_row: 99, phone_raw: '02' }]));
  assert.notDeepEqual(cohortIdentityGroup(a), cohortIdentityGroup([{ ...a[0], full_name: 'Năm' }]));
});

test('an incomplete row in a multi-cohort identity group awaits review without blocking another customer', () => {
  const f=fixtures(); addPc(f.pc); addPc(f.pc,{title:'K22',name:null,phone:null});
  addPc(f.pc,{row:7,code:'K21002'}); const result=run(f);
  assert.equal(result.can_apply,true); assert.equal(result.normalized.customers.length,1);
  assert.equal(result.normalized.customers[0].customer_code,'K21002');
});
