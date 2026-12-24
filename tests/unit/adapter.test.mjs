import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceReadPlan, normalizeSource, assembleBatch, normalizeAndValidate, readCell } from '../../src/sync/adapter.mjs';
import { fixtures, addPc, addVh1, put, get, swapRows, formula, errorCell, EMPLOYEE_ID } from '../../demo/fixtures/sheets.mjs';

function batch(fixture, context) { return assembleBatch([normalizeSource(fixture.pc), normalizeSource(fixture.vh1)], context); }
function has(result, code) { return result.issues.some(issue => issue.code === code); }
function assertValid(result) { assert.equal(result.can_apply, true, JSON.stringify(result.issues)); }

test('empty source envelopes remain present without checkbox/template/slot students', () => {
  const f = fixtures();
  put(f.pc, 'K21', 6, 1, formula('', '=IF(COUNTA(C6:F6)=0;"";"K21001")'));
  const result = batch(f);
  assertValid(result);
  assert.equal(result.envelopes.length, 2);
  assert.deepEqual(result.normalized.customers, []);
});

test('reads all Kcourse tabs, ignores dashboard/copy, covers tail outside buffer', () => {
  const f = fixtures();
  const pc = sourceReadPlan(f.pc.metadata, f.pc.source);
  const vh1 = sourceReadPlan(f.vh1.metadata, f.vh1.source);
  assert.equal(pc.roles.length, 2);
  assert.equal(vh1.roles.length, 6);
  assert.match(vh1.roles.find(role => role.role === 'roster').range, /L1100$/);
  assert.match(vh1.roles.find(role => role.role === 'stage4').range, /T1100$/);
});

test('FALSE checkboxes are template noise; TRUE checkbox on an unidentified row is reported as incomplete', () => {
  const f = fixtures();
  assertValid(batch(f));
  put(f.pc, 'K21', 6, 8, true);
  const result = batch(f);
  assert.equal(result.can_apply, false);
  assert.equal(has(result, 'MISSING_CUSTOMER_CODE'), true);
  assert.equal(has(result, 'INCOMPLETE_CUSTOMER'), true);
});

test('explicit internal note cells do not create customers, while raw evidence remains intact', () => {
  const f = fixtures();
  f.config.mapping.internal_note_cells = [
    {source_id:f.pc.source.source_id,sheet_id:21,row:1002,field:'J',expected_text:'Đóng tiền'},
    {source_id:f.pc.source.source_id,sheet_id:22,row:288,field:'G',expected_text:'`'},
  ];
  put(f.pc,'K21',1002,9,'Đóng tiền');put(f.pc,'K22',288,6,'`');
  put(f.pc,'K22',288,8,false);put(f.pc,'K22',288,9,false);
  const before=JSON.stringify(f.pc.grid),result=batch(f);
  assertValid(result);assert.equal(result.normalized.customers.length,0);
  assert.equal(JSON.stringify(f.pc.grid),before);assert.equal(result.envelopes[0].raw.grid,f.pc.grid);
});

test('note exemptions cannot hide customers, other cells, changed content, formulas or checked results', () => {
  const make=()=>{const f=fixtures();f.config.mapping.internal_note_cells=[{source_id:f.pc.source.source_id,sheet_id:21,row:1002,field:'J',expected_text:'Đóng tiền'}];put(f.pc,'K21',1002,9,'Đóng tiền');return f;};
  let f=make();put(f.pc,'K21',1002,2,'Khách mới');assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();put(f.pc,'K21',1002,5,'Tên Zalo');assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();put(f.pc,'K21',1002,8,true);assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();put(f.pc,'K21',1002,9,'Đã đổi ghi chú');assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();put(f.pc,'K21',1003,9,'Đóng tiền');assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();put(f.pc,'K22',1002,9,'Đóng tiền');assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();put(f.pc,'K21',1002,9,formula('Đóng tiền'));assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();put(f.pc,'K21',1002,9,errorCell());assert.equal(has(batch(f),'MISSING_CUSTOMER_CODE'),true);
  f=make();f.config.mapping.internal_note_cells[0].field='B';assert.equal(has(batch(f),'INVALID_INTERNAL_NOTE_CONFIG'),true);
});

test('slot 1, 201, 1000 produce eight weeks, three assessments and a nullable graduation/style', () => {
  const f = fixtures();
  for (const slot of [1, 201, 1000]) addVh1(f.vh1, { slot, code: `K21${String(slot).padStart(4, '0')}` });
  const result = batch(f);
  assertValid(result);
  assert.equal(result.normalized.customers.length, 3);
  assert.equal(result.normalized.weekly_progress.length, 24);
  assert.equal(result.normalized.stage_assessments.length, 9);
  assert.equal(result.normalized.vh1_enrollments.length, 3);
  assert.ok(result.normalized.weekly_progress.every(row => row.result_code === null));
  assert.ok(result.normalized.stage_assessments.every(row => row.stage_number <= 3));
});

test('sorting whole roster and stage rows preserves names, CP and results by immutable slot', () => {
  const f = fixtures();
  addVh1(f.vh1, { slot: 1, code: 'K21001', name: 'Nguyễn Nam' });
  addVh1(f.vh1, { slot: 2, code: 'K21002', name: 'Nguyễn Lan' });
  put(f.vh1, 'CHANG_1', 7, 8, 'Đạt');
  put(f.vh1, 'CHANG_1', 7, 9, 'HPG');
  put(f.vh1, 'CHANG_1', 8, 8, 'Chưa đạt');
  put(f.vh1, 'CHANG_1', 8, 9, 'MBB');
  swapRows(f.vh1, 'DANH_SACH_GOC', 17, 18);
  swapRows(f.vh1, 'CHANG_1', 7, 8);
  const result = batch(f);
  assertValid(result);
  assert.equal(result.normalized.weekly_progress.find(row => row.customer_code === 'K21001' && row.week_number === 1).trade_note_raw, 'HPG');
  assert.equal(result.normalized.weekly_progress.find(row => row.customer_code === 'K21002' && row.week_number === 1).result_code, 'not_passed');
});

test('name differences are review warnings, case/whitespace only is equal, pair union captured in both envelopes', () => {
  const f = fixtures();
  addPc(f.pc, { code: ' k21001 ', name: ' NAM   NGUYỄN ' });
  addVh1(f.vh1, { code: 'K21001', name: 'Nam Nguyễn' });
  addPc(f.pc, { code: 'K21002', name: null, phone: null, zalo: 'Chị Tình', row: 7 });
  let result = batch(f);
  assertValid(result);
  assert.equal(has(result, 'NAME_REVIEW_REQUIRED'), false);
  assert.equal(result.normalized.name_pairs.length, 2);
  assert.deepEqual(result.envelopes[0].normalized.name_pairs, result.envelopes[1].normalized.name_pairs);
  put(f.vh1, 'DANH_SACH_GOC', 17, 3, 'Nguyễn Văn Nam');
  for (let stage = 1; stage <= 4; stage++) put(f.vh1, `CHANG_${stage}`, 7, 3, formula('Nguyễn Văn Nam'));
  result = batch(f);
  assertValid(result);
  assert.equal(has(result, 'NAME_REVIEW_REQUIRED'), true);
});

test('raw phone/STK leading zeros and mixed VH1 contact remain text without guessed phone/Zalo', () => {
  const f = fixtures();
  addPc(f.pc);
  addVh1(f.vh1, { contact: 'Zalo: Mẹ bé Bông / 0901234567' });
  put(f.pc, 'K21', 6, 3, { userEnteredValue: { numberValue: 912345678 }, effectiveValue: { numberValue: 912345678 }, formattedValue: '0912345678' });
  const result = batch(f);
  assertValid(result);
  const pc = result.envelopes[0].normalized.customers[0];
  const vh1 = result.envelopes[1].normalized.customers[0];
  assert.equal(pc.phone_raw, '0912345678');
  assert.equal(vh1.account_ref_raw, '0001');
  assert.equal(vh1.contact_raw, 'Zalo: Mẹ bé Bông / 0901234567');
  assert.equal(vh1.phone_raw, null);
  assert.equal(vh1.zalo_ref_raw, null);
  assert.equal(readCell({ effectiveValue: { numberValue: 912345678 } }).text, '912345678');
});

test('formula customer codes use computed values; missing PC codes and code-only rows still block', () => {
  const f = fixtures();
  addPc(f.pc);
  put(f.pc, 'K21', 6, 1, formula('K21001', '="K21"&TEXT(ROW()-5,"000")'));
  assertValid(batch(f));
  assert.equal(batch(f).normalized.customers[0].customer_code, 'K21001');
  assert.equal(has(batch(f), 'FORMULA_CUSTOMER_CODE'), false);
  put(f.pc, 'K21', 6, 1, '');
  assert.equal(has(batch(f), 'MISSING_CUSTOMER_CODE'), true);
  put(f.pc, 'K21', 6, 1, 'K21001');
  put(f.pc, 'K21', 6, 2, '');
  put(f.pc, 'K21', 6, 3, '');
  assert.equal(has(batch(f), 'INCOMPLETE_CUSTOMER'), true);
});

test('VH1 missing code skips only that slot and all four stages, retains raw and accepts a later code', () => {
  const f = fixtures();
  addPc(f.pc, { code: 'K21002' });
  put(f.pc, 'K21', 6, 1, formula('K21002', '=ROW()'));
  addVh1(f.vh1, { code: '', name: 'Chưa có mã', slot: 1 });
  addVh1(f.vh1, { code: 'K21002', name: 'Nguyễn Minh', slot: 2 });
  for (let stage = 1; stage <= 4; stage++) {
    put(f.vh1, `CHANG_${stage}`, 7, 8, 'Đạt');
    put(f.vh1, `CHANG_${stage}`, 7, 9, 'HPG chưa có mã');
  }
  put(f.vh1, 'CHANG_4', 7, 15, 'Đạt');
  const rawBefore = JSON.stringify(f.vh1.grid);
  const result = batch(f, { baseline_bindings: [
    { source_id: f.vh1.source.source_id, slot: 'SL001', customer_code: 'K21001' },
  ] });
  assertValid(result);
  assert.deepEqual(result.issues.filter(i => i.code === 'MISSING_CUSTOMER_CODE')
    .map(({severity,row,slot,row_skipped})=>({severity,row,slot,row_skipped})),
  [{severity:'warning',row:17,slot:'SL001',row_skipped:true}]);
  assert.ok(result.normalized.customers.every(r=>r.customer_code==='K21002'));
  assert.equal(result.normalized.weekly_progress.length, 8);
  assert.equal(result.normalized.stage_assessments.length, 3);
  assert.equal(result.normalized.vh1_enrollments.length, 1);
  assert.ok(result.normalized.weekly_progress.every(r=>r.slot==='SL002'));
  assert.equal(JSON.stringify(f.vh1.grid), rawBefore);
  addVh1(f.vh1, { code: 'K21001', name: 'Chưa có mã', slot: 1 });
  const next = batch(f);
  assertValid(next);
  assert.equal(has(next, 'MISSING_CUSTOMER_CODE'), false);
  assert.equal(next.normalized.vh1_enrollments.length, 2);
  assert.equal(next.normalized.weekly_progress.find(r=>r.customer_code==='K21001' && r.week_number===1).trade_note_raw, 'HPG chưa có mã');
});

test('formula customer codes still block on effective errors and duplicates', () => {
  const f=fixtures();addPc(f.pc);put(f.pc,'K21',6,1,formula('K21001','=ROW()'));
  addPc(f.pc,{title:'K21',row:7,code:'K21001'});
  assert.equal(batch(f).can_apply,false);assert.equal(has(batch(f),'DUPLICATE_CUSTOMER_CODE'),true);
  const g=fixtures();addVh1(g.vh1);put(g.vh1,'DANH_SACH_GOC',17,1,errorCell());
  assert.equal(batch(g).can_apply,false);assert.equal(has(batch(g),'CELL_ERROR'),true);
  assert.equal(batch(g).issues.some(i=>i.row_skipped),false);
});

test('v2 merges repeated PC customer codes across cohorts; v1 retains its original blocking rule', () => {
  const f = fixtures();
  addPc(f.pc);
  addVh1(f.vh1);
  assertValid(batch(f));
  addPc(f.pc, { title: 'K22', code: ' k21001 ' });
  const result = batch(f);
  assertValid(result);
  assert.equal(result.envelopes[0].normalized.customers.length, 1);
  assert.equal(result.envelopes[0].normalized.customers[0].cohort_code, 'K22');
  f.config.mapping.version = 'pc-vh1-v1';
  assert.equal(batch(f).can_apply, false);
  assert.equal(has(batch(f), 'DUPLICATE_CUSTOMER_CODE'), true);
});

test('slot duplicates, formula slots, missing slots and baseline slot reuse block', () => {
  const f = fixtures();
  addVh1(f.vh1);
  const original = get(f.vh1, 'CHANG_1', 8, 15);
  put(f.vh1, 'CHANG_1', 8, 15, 'SL001');
  assert.equal(has(batch(f), 'DUPLICATE_SLOT'), true);
  put(f.vh1, 'CHANG_1', 8, 15, formula('SL002'));
  assert.equal(has(batch(f), 'INVALID_SLOT'), true);
  put(f.vh1, 'CHANG_1', 8, 15, '');
  assert.equal(has(batch(f), 'INVALID_SLOT'), true);
  put(f.vh1, 'CHANG_1', 8, 15, original);
  const result = batch(f, { baseline_bindings: [{ source_id: f.vh1.source.source_id, slot: 'SL001', customer_code: 'K21999' }] });
  assert.equal(has(result, 'REUSED_SLOT'), true);
});

test('stage lookup mismatch and effective errors block; formula source raw is not discarded', () => {
  const f = fixtures();
  addVh1(f.vh1);
  put(f.vh1, 'CHANG_2', 7, 1, formula('K21999'));
  assert.equal(has(batch(f), 'STAGE_CODE_MISMATCH'), true);
  put(f.vh1, 'CHANG_2', 7, 1, errorCell('N_A', 'Customer slot not found'));
  const result = batch(f);
  assert.equal(has(result, 'CELL_ERROR'), true);
  assert.equal(result.can_apply, false);
  assert.equal(result.envelopes[1].raw.grid, f.vh1.grid);
});

test('SQL context baselines block moving a bound customer to another technical slot', () => {
  const f = fixtures();
  addVh1(f.vh1, { slot: 2 });
  const result = batch(f, { baselines: { slot_bindings: [{ source_id: f.vh1.source.source_id,
    slot: 'SL001', customer_code: 'K21001' }] } });
  assert.equal(has(result, 'MOVED_CUSTOMER_SLOT'), true);
  assert.equal(result.can_apply, false);
});

test('baseline indexes keep the first source, slot and code match on invalid duplicate inputs', () => {
  const f = fixtures();
  addVh1(f.vh1);
  const pc = normalizeSource(f.pc);
  const vh1 = normalizeSource(f.vh1);
  const customer = vh1.normalized.customers[0];
  const first = { ...vh1, normalized: { ...vh1.normalized, customers: [
    customer,
    { ...customer, customer_code: 'K21999' },
    { ...customer, slot: 'SL999' },
  ] } };
  const second = { ...vh1, normalized: { ...vh1.normalized, customers: [
    { ...customer, customer_code: 'K21998' },
    { ...customer, slot: 'SL998' },
  ] } };
  const context = { baseline_bindings: [{ source_id: vh1.source.source_id, slot: customer.slot,
    customer_code: customer.customer_code }] };
  const guardIssues = envelopes => assembleBatch(envelopes, context).issues
    .filter(issue => ['REUSED_SLOT', 'MOVED_CUSTOMER_SLOT'].includes(issue.code));
  assert.deepEqual(guardIssues([pc, first, second]), []);
  assert.deepEqual(guardIssues([pc, { ...first, normalized: { ...first.normalized, customers: [] } }, second]), []);
  assert.deepEqual(guardIssues([pc, second, first]).map(issue => [issue.code, issue.slot, issue.customer_code]), [
    ['REUSED_SLOT', 'SL001', 'K21998'],
    ['MOVED_CUSTOMER_SLOT', 'SL998', 'K21001'],
  ]);
});

test('baseline indexes retain reuse/move issue order, source scope and missing-row retention', () => {
  const f = fixtures();
  addVh1(f.vh1);
  const pc = normalizeSource(f.pc);
  const vh1 = normalizeSource(f.vh1);
  const customer = vh1.normalized.customers[0];
  const sourceId = vh1.source.source_id;
  vh1.normalized.customers = [
    { ...customer, slot: 'SL002', customer_code: 'K21001' },
    { ...customer, slot: 'SL001', customer_code: 'K21002' },
    { ...customer, slot: 'SL001', customer_code: 'K21999' },
    { ...customer, slot: 'SL999', customer_code: 'K21001' },
  ];
  const result = assembleBatch([pc, vh1], { baselines: { slot_bindings: [
    { source_id: sourceId, slot: 'SL001', customer_code: 'K21001' },
    { source_id: sourceId, slot: 'SL002', customer_code: 'K21002' },
    { source_id: sourceId, slot: 'SL003', customer_code: 'K21003' },
    { source_id: 'unknown-source', slot: 'SL001', customer_code: 'K21001' },
    { source_id: pc.source.source_id, slot: 'SL001', customer_code: 'K21001' },
  ] } });
  assert.equal(result.can_apply, false);
  assert.deepEqual(result.issues.filter(issue => ['REUSED_SLOT', 'MOVED_CUSTOMER_SLOT'].includes(issue.code))
    .map(issue => [issue.code, issue.source, issue.slot, issue.customer_code,
      issue.previous_customer_code ?? null, issue.previous_slot ?? null]), [
    ['REUSED_SLOT', sourceId, 'SL001', 'K21002', 'K21001', null],
    ['MOVED_CUSTOMER_SLOT', sourceId, 'SL002', 'K21001', null, 'SL001'],
    ['REUSED_SLOT', sourceId, 'SL002', 'K21001', 'K21002', null],
    ['MOVED_CUSTOMER_SLOT', sourceId, 'SL001', 'K21002', null, 'SL002'],
  ]);
});

test('wrong displayed stage name/STK is a lookup integrity error independent from PC/VH1 name review', () => {
  const f = fixtures();
  addVh1(f.vh1);
  put(f.vh1, 'CHANG_1', 7, 3, formula('Someone else'));
  put(f.vh1, 'CHANG_3', 7, 2, formula('9988'));
  const result = batch(f);
  assert.equal(has(result, 'STAGE_PROFILE_MISMATCH'), true);
  assert.equal(result.can_apply, false);
});

test('weekly/assessment/style/graduation categories map independently; no stage4 assessment', () => {
  const f = fixtures();
  addVh1(f.vh1);
  put(f.vh1, 'CHANG_1', 7, 8, 'Cần hỗ trợ');
  put(f.vh1, 'CHANG_1', 7, 14, 'Đạt');
  put(f.vh1, 'CHANG_4', 7, 14, 'Chưa chọn');
  put(f.vh1, 'CHANG_4', 7, 15, 'Chưa đạt');
  let result = batch(f);
  assertValid(result);
  assert.equal(result.normalized.weekly_progress[0].result_code, 'needs_support');
  assert.equal(result.normalized.stage_assessments[0].result_code, 'passed');
  assert.equal(result.normalized.vh1_enrollments[0].investment_style, null);
  assert.equal(result.normalized.vh1_enrollments[0].graduation_result, 'not_passed');
  put(f.vh1, 'CHANG_4', 7, 14, 'Đạt');
  result = batch(f);
  assert.equal(has(result, 'INVALID_STYLE'), true);
  put(f.vh1, 'CHANG_1', 7, 14, 'Cần hỗ trợ');
  assert.equal(has(batch(f), 'INVALID_RESULT'), true);
});

test('orphan learning and out-of-buffer data block without deleting or guessing customers', () => {
  const f = fixtures();
  put(f.vh1, 'CHANG_3', 7, 9, 'FPT');
  assert.equal(has(batch(f), 'ORPHAN_STAGE_ROW'), true);
  put(f.vh1, 'DANH_SACH_GOC', 1017, 3, 'Overflow person');
  put(f.vh1, 'CHANG_4', 1007, 15, 'Đạt');
  const result = batch(f);
  assert.equal(has(result, 'BUFFER_OVERFLOW'), true);
  assert.equal(result.can_apply, false);
  assert.equal(result.normalized.customers.length, 0);
});

test('incomplete coverage, missing response tab, changed versions and failed requests block even for empty source', () => {
  const f = fixtures();
  f.pc.covered_ranges.pop();
  assert.equal(has(batch(f), 'INCOMPLETE_COVERAGE'), true);
  f.pc.covered_ranges = sourceReadPlan(f.pc.metadata, f.pc.source).ranges;
  f.vh1.grid.sheets = f.vh1.grid.sheets.filter(sheet => sheet.properties.title !== 'CHANG_2');
  assert.equal(has(batch(f), 'MISSING_GRID_TAB'), true);
  f.pc.versions.after = '42';
  assert.equal(has(batch(f), 'UNSTABLE_SOURCE_VERSION'), true);
  f.pc.read_errors = ['Google access denied'];
  assert.equal(has(batch(f), 'SOURCE_READ_ERROR'), true);
});

test('staff is resolved only through exact confirmed aliases, with mentor matrix integrity', () => {
  const f = fixtures();
  addVh1(f.vh1, { mentor: 'Mentor Minh' });
  addPc(f.pc, { owner: ' MENTOR   MINH ' });
  put(f.vh1, 'DANH_SACH_GOC', 6, 0, 'NS1');
  put(f.vh1, 'DANH_SACH_GOC', 6, 1, 'Mentor Minh');
  put(f.vh1, 'DANH_SACH_GOC', 6, 4, '[NS1] Mentor Minh');
  let result = batch(f);
  assertValid(result);
  assert.ok(result.normalized.weekly_progress.every(row => row.mentor_employee_id === EMPLOYEE_ID));
  put(f.vh1, 'CHANG_1', 7, 6, 'Minh almost same');
  result = batch(f);
  assert.equal(has(result, 'UNKNOWN_EMPLOYEE'), true);
  assert.equal(has(result, 'MENTOR_MATRIX_MISMATCH'), true);
});

test('known staff contact may be blank; unrelated header/layout changes fail rather than shifting columns silently', () => {
  const f = fixtures();
  put(f.vh1, 'DANH_SACH_GOC', 6, 1, 'Mentor Minh');
  assertValid(batch(f));
  put(f.pc, 'K21', 5, 1, 'Email');
  assert.equal(has(batch(f), 'HEADER_MISMATCH'), true);
});

test('n8n wrapper is deterministic, pure and supports raw and already-normalized envelopes', () => {
  const f = fixtures();
  addPc(f.pc);
  addVh1(f.vh1);
  const before = JSON.stringify(f);
  const result = normalizeAndValidate([f.pc, f.vh1], {}, f.config);
  assertValid(result);
  assert.equal(JSON.stringify(f), before);
  assert.deepEqual(normalizeAndValidate(result.envelopes), result);
  assert.deepEqual(normalizeAndValidate([f.pc, f.vh1], {}, f.config), result);
});
