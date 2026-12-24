import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkflows as buildGeneratedWorkflows, DEFAULT_CONFIG } from '../../src/sync/build-workflows.mjs';
import { fixtures, addPc, addVh1, put, formula } from '../../demo/fixtures/sheets.mjs';
import { checkMemoryRows, planReviewRows, helperDispatchDecision, helperClaim, verifyClaimRows,
  startRequest, nameApplyVerified, approvalDecision, notificationDecision, safeIssue, pendingReviewTasks, sameObservedNames,
  errorMail, notificationRecord, prepareCaptureInput, planCohortIdentityRows, planContactIdentityRows, reviewMail } from '../../src/sync/runtime-code.mjs';

test('capture serializes complete snapshots before crossing the expression VM', () => {
  const envelopes = [
    { raw: { cells: Array.from({ length: 16000 }, (_, i) => ({
      userEnteredValue: { formulaValue: `=IF(A${i + 1}="";"";"Tên có dấu, số 0001")` },
      effectiveValue: { stringValue: 'Tên có dấu, số 0001' }, padding: 'x'.repeat(512),
    })) }, issues: [{ code: 'CELL_ERROR', severity: 'blocking' }] },
    { raw: { cells: [] }, normalized: { customers: [] }, coverage: { complete: false } },
  ];
  const batch = { batch_key: 'fixture-batch', mode: 'apply', envelopes,
    issues: envelopes[0].issues, can_apply: false };
  const prepared = prepareCaptureInput(batch);
  assert(!Object.hasOwn(prepared, 'envelopes'));
  assert.equal(prepared.capture_parameters[0], batch.batch_key);
  assert.deepEqual(JSON.parse(prepared.capture_parameters[1]), envelopes);
  assert.equal(prepared.can_apply, false);
  assert.deepEqual(prepared.issues, batch.issues);
  assert.deepEqual(batch.envelopes, envelopes, 'Source envelope must not be mutated');
});

test('preview retains envelopes and capture fails closed on incomplete input', () => {
  const preview = { mode: 'preview', envelopes: [] };
  assert.equal(prepareCaptureInput(preview), preview);
  assert.throws(() => prepareCaptureInput({ mode: 'apply', envelopes: [] }), /two source envelopes/);
});

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const CONFIG = { ...DEFAULT_CONFIG, readiness_verified: true, apply_enabled: true,
  memory_table_id: 'fixture-memory', name_review_workflow_id: 'fixture-helper', error_workflow_id: 'fixture-error',
  notification_workflow_id: 'fixture-notification', mapping: {...DEFAULT_CONFIG.mapping,version:'pc-vh1-v2'} };
const setOfNodes = (workflow) => new Map(workflow.nodes.map(node => [node.name, node]));
const catalogs = new WeakMap();
async function buildWorkflows(config = {}) {
  const workflows = await buildGeneratedWorkflows(config);
  for (const workflow of Object.values(workflows)) catalogs.set(workflow, workflows);
  return workflows;
}

/** Executes generated Code/IF/Merge nodes against mock IO, rather than inspecting formula strings.
 * This is not a replacement for execution on the installed n8n engine. */
async function execute(workflow, fixture, { trigger = 'Manual preview / apply / recover', input = {},
  versions = {}, gridSnapshots = {}, metadataFailure = false, memoryFailure = false, dbReply = {}, memoryRows = [], initialHistory = new Map(),
  dataTableFailureNodes = [], preserveFailedInputNodes = [], metadataFailureNodes = [], gmailFailure = false, notificationFailure = false,
  postgresFailureNodes = [], gmailReply = { id: 'fixture-message' }, executionLookupReply = { status: 'waiting' },
  executionId = 'fixture-execution' } = {}) {
  const nodes = setOfNodes(workflow); const history = new Map(initialHistory); const queue = [{ name: trigger, items: [{ json: input }], index: 0 }];
  // n8n's named .first()/.all() references default to run 0, not a later
  // invocation of the same node. Keep that distinction while exposing the
  // latest output through history for assertions.
  const firstRuns = new Map(initialHistory);
  const mergeInputs = new Map(); const sideEffects = { postgres: [], google: [], dataTable: [], emails: [], helpers: [], notifications: [] };
  const rows = structuredClone(memoryRows); let nextRowId = rows.reduce((max, row) => Math.max(max, row.id ?? 0), 0) + 1;
  const refs = (name) => ({
    get isExecuted() { return firstRuns.has(name); },
    first: () => firstRuns.get(name)?.[0] ?? (() => { throw new Error(`Node not executed: ${name}`); })(),
    all: () => firstRuns.get(name) ?? [], itemMatching: (index) => history.get(name)?.[index] ?? history.get(name)?.[0],
  });
  function evaluate(expression, json) {
    if (typeof expression !== 'string' || !expression.startsWith('={{')) return expression;
    const body = expression.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
    return new Function('$json', '$', '$execution', `return (${body});`)(json, refs, { id: executionId });
  }
  let count = 0;
  while (queue.length) {
    assert.ok(++count < 400, 'Workflow does not create an unbounded execution loop');
    const current = queue.shift(); const node = nodes.get(current.name); const family = node.type.split('.').at(-1);
    let outputs = [current.items];
    const first = current.items[0]?.json ?? {};
    if (family === 'code') {
      const run = new AsyncFunction('$input', '$', '$execution', '$json', node.parameters.jsCode);
      outputs = [await run({ all: () => current.items, first: () => current.items[0] }, refs, { id: executionId, mode: 'manual' }, first)];
    } else if (family === 'if') {
      const yes = [], no = [];
      for (const item of current.items) (evaluate(node.parameters.conditions.conditions[0].leftValue, item.json) ? yes : no).push(item);
      outputs = [yes, no];
    } else if (family === 'merge') {
      const inputs = mergeInputs.get(node.name) ?? new Map(); inputs.set(current.index, current.items); mergeInputs.set(node.name, inputs);
      if (!inputs.has(0) || !inputs.has(1)) continue;
      outputs = [[...inputs.get(0), ...inputs.get(1)]];
    } else if (family === 'splitInBatches') {
      const state = mergeInputs.get(node.name) ?? { remaining: current.items.slice() };
      mergeInputs.set(node.name, state);
      const batch = state.remaining.splice(0, node.parameters.batchSize);
      outputs = batch.length ? [[], batch] : [current.items, []];
    } else if (family === 'wait') {
      assert.equal(node.parameters.resume, 'timeInterval');
      assert.equal(node.parameters.unit, 'seconds');
      assert(node.parameters.amount >= 2);
    } else if (family === 'httpRequest') {
      const responses = [];
      for (const item of current.items) {
        const url = evaluate(node.parameters.url, item.json); sideEffects.google.push({ name: node.name, method: node.parameters.method, url });
        const source = url.includes(fixture.pc.source.spreadsheet_id) ? fixture.pc : fixture.vh1;
        let body;
        if (url.includes('/drive/v3/files/')) {
          const sequence = versions[source.source.program_code] ?? ['41', '41', '41', '41'];
          const previous = sideEffects.google.filter(request => request.url.includes('/drive/v3/files/') && request.url.includes(source.source.spreadsheet_id)).length - 1;
          body = { id: source.source.spreadsheet_id, version: sequence[previous] ?? sequence.at(-1) };
        } else if (url.includes('includeGridData=true')) {
          const sequence = gridSnapshots[source.source.program_code] ?? [source.grid];
          const previous = sideEffects.google.filter(request => request.url.includes('includeGridData=true') && request.url.includes(source.source.spreadsheet_id)).length - 1;
          body = sequence[previous] ?? sequence.at(-1);
        }
        else if (url.includes('/api/v1/executions/')) body = executionLookupReply;
        else body = source.metadata;
        responses.push({ json: { statusCode: (metadataFailure && node.name.startsWith('PC.1 Metadata')) || metadataFailureNodes.includes(node.name) ? 403 : 200, body } });
      }
      outputs = [responses];
    } else if (family === 'postgres') {
      const query = node.parameters.query; const values = evaluate(node.parameters.options.queryReplacement, first);
      sideEffects.postgres.push({ name: node.name, query, values });
      let result;
      if (query.includes('lean_get_sync_context') || query.includes('lean_get_pc_sync_context')) {
        const context = { receipt: { status: 'not_found' }, baselines: { slot_bindings: [] }, catalog: {}, customers: [], ...dbReply.context, ...dbReply.contextByNode?.[node.name] };
        // Model the SELECT reply contract, not the full underlying routine.
        // Consumer tests must keep working when unneeded context is omitted.
        if (['1. Preview read only context', '1. Read registered context'].includes(node.name)) result = { baselines: context.baselines, pc_enrollments: context.pc_enrollments ?? [], cohort_identity_valid_observations: context.cohort_identity_valid_observations ?? [],contact_customers:context.contact_customers??[],contact_identity_valid_observations:context.contact_identity_valid_observations??[] };
        else if (node.name === '1. Existing receipt and recovery') result = { receipt: context.receipt, baselines: context.baselines };
        else if (node.name === '5. Reconcile after database error') result = { receipt: context.receipt };
        else if (node.name === '6. Read latest review context') result = {
          name_candidates: context.name_candidates ?? [], latest_name_pairs: context.latest_name_pairs ?? [],
          cohort_identity_candidates: context.cohort_identity_candidates ?? [], latest_cohort_groups: context.latest_cohort_groups ?? [], cohort_identity_valid_observations: context.cohort_identity_valid_observations ?? [],
          contact_identity_candidates:context.contact_identity_candidates??[],contact_identity_valid_observations:context.contact_identity_valid_observations??[],
          customers: context.customers.map(({ customer_code, full_name }) => ({ customer_code, full_name })),
        };
        else result = context;
      }
      else if (query.includes('lean_register_sync_batch')) result = { status: 'running', batch_key: values[0], runs: [{ status: 'running' }, { status: 'running' }] };
      else if (query.includes('lean_capture_sync_batch')) result = { status: 'running', batch_key: values[0] };
      else if (query.includes('lean_fail_sync_batch')) result = { status: 'failed', batch_key: values[0], issues: JSON.parse(values[1]) };
      else if (query.includes('lean_apply_sync_batch')) result = { status: 'succeeded', batch_key: values[0], counts: { customers: 1 }, name_candidates: [], ...dbReply.apply };
      else if (query.includes('lean_apply_name_decision')) result = values[1]==='contact_identity_proposal' ? dbReply.contact ?? {status:JSON.parse(values[0]).decision==='reject'?'rejected':'approved'} : values[1]==='cohort_identity_proposal' ? dbReply.identity ?? { status: 'approved' } : dbReply.name ?? { status: 'applied' };
      outputs = postgresFailureNodes.includes(node.name) ? [[], [{ json: { error: 'fixture database response unavailable' } }]] : [[{ json: { result } }]];
    } else if (family === 'dataTable') {
      sideEffects.dataTable.push({ name: node.name, operation: node.parameters.operation });
      if ((memoryFailure && node.name === '4. Read name memory Return All') || dataTableFailureNodes.includes(node.name)) outputs = [[], [{ json: {
        ...(preserveFailedInputNodes.includes(node.name) ? first : {}), error: 'fixture memory unavailable',
      } }]];
      else {
        const returned = [];
        for (const item of current.items) {
          const matches = (row) => (node.parameters.filters?.conditions ?? []).every(condition => String(row[condition.keyName] ?? '') === String(evaluate(condition.keyValue, item.json) ?? ''));
          if (node.parameters.operation === 'get') returned.push(...rows.filter(matches).map(json => ({ json: structuredClone(json) })));
          else {
            const values = Object.fromEntries(Object.entries(node.parameters.columns.value).map(([key, value]) => [key, evaluate(value, item.json)]));
            if (node.parameters.operation === 'insert') { const row = { id: nextRowId++, ...values }; rows.push(row); returned.push({ json: structuredClone(row) }); }
            else for (const row of rows.filter(matches)) { Object.assign(row, values); returned.push({ json: structuredClone(row) }); }
          }
        }
        outputs = [returned.length ? returned : [{ json: {} }]];
      }
    } else if (family === 'gmail') {
      sideEffects.emails.push({ name: node.name, input: first });
      // Approval node pauses this execution instead of pretending a human responded.
      outputs = gmailFailure ? [[], [{ json: { error: 'fixture ambiguous Gmail response' } }]]
        : node.parameters.operation === 'sendAndWait' ? [[]] : [[{ json: gmailReply }]];
    } else if (family === 'executeWorkflow') {
      if (node.name.endsWith('Notify through shared workflow')) {
        if (notificationFailure) {
          outputs = [[], [{ json: { error: 'fixture child execution unavailable' } }]];
        } else {
        const notification = catalogs.get(workflow)?.notification;
        assert.ok(notification, 'Notification child is part of the same generated workflow set');
        const results = [];
        for (const item of current.items) {
          const childId = `${executionId}-notification-${sideEffects.notifications.length + 1}`;
          sideEffects.notifications.push({ input: item.json, execution_id: childId });
          const child = await execute(notification, fixture, { trigger: 'Receive error report', input: item.json,
            memoryRows: rows, executionId: childId, dataTableFailureNodes, gmailFailure, gmailReply });
          rows.splice(0, rows.length, ...child.rows);
          nextRowId = rows.reduce((max, row) => Math.max(max, row.id ?? 0), 0) + 1;
          for (const key of ['postgres', 'google', 'dataTable', 'emails', 'helpers']) sideEffects[key].push(...child.sideEffects[key]);
          results.push(...([...child.history.values()].at(-1) ?? [{ json: {} }]));
        }
        outputs = [results];
        }
      } else {
        sideEffects.helpers.push(...current.items.map(item => item.json)); outputs = [current.items];
      }
    }
    history.set(current.name, outputs[0] ?? []);
    if (!firstRuns.has(current.name)) firstRuns.set(current.name, outputs[0] ?? []);
    for (const [index, items] of outputs.entries()) {
      if (!items.length) continue;
      for (const connection of workflow.connections[current.name]?.main[index] ?? []) queue.push({ name: connection.node, items, index: connection.index });
    }
  }
  return { history, sideEffects, rows };
}

test('all Code nodes compile; workflow references and error outputs resolve', async () => {
  for (const workflow of Object.values(await buildWorkflows())) {
    const nodes = setOfNodes(workflow);
    assert.equal(workflow.active, false);
    assert.equal(nodes.size, workflow.nodes.length);
    for (const [from, connections] of Object.entries(workflow.connections)) {
      assert.ok(nodes.has(from));
      for (const output of connections.main) for (const connection of output) assert.ok(nodes.has(connection.node), `${from} -> ${connection.node}`);
    }
    for (const node of workflow.nodes) {
      if (node.type.endsWith('.code')) assert.doesNotThrow(() => new AsyncFunction('$input', '$', '$execution', '$json', node.parameters.jsCode), node.name);
      if (node.onError === 'continueErrorOutput') assert.ok(workflow.connections[node.name]?.main[1]?.length, `Unwired error output: ${node.name}`);
      if (node.type.endsWith('.dataTable') && node.parameters.operation === 'get') {
        assert.equal(node.parameters.returnAll, true); assert.equal(node.alwaysOutputData, true);
      }
    }
  }
});

test('schedule is daily 23:00 Vietnam, inactive, and main timeout is eight minutes', async () => {
  const { main, nameReview, error } = await buildWorkflows();
  assert.equal(main.settings.timezone, 'Asia/Ho_Chi_Minh'); assert.equal(main.settings.executionTimeout, 480);
  assert.equal(main.nodes.find(node => node.type.endsWith('.scheduleTrigger')).parameters.rule.interval[0].expression, '0 23 * * *');
  assert.equal(error.settings.errorWorkflow, undefined);
  assert.equal(nameReview.settings.executionTimeout, undefined);
});

test('all source requests are GET and read technical formulas/effective values; main Merge inputs are genuine', async () => {
  const { main } = await buildWorkflows();
  const http = main.nodes.filter(node => node.type.endsWith('.httpRequest'));
  assert.ok(http.length > 2); assert.ok(http.every(node => node.parameters.method === 'GET'));
  for (const node of http.filter(node => node.name.includes('Grid values'))) {
    assert.match(node.parameters.url, /userEnteredValue,effectiveValue,formattedValue/);
    assert.match(node.parameters.url, /includeGridData=true/);
  }
  const edges = Object.values(main.connections).flatMap(connection => connection.main.flat()).filter(edge => edge.node === '3. Merge source envelopes');
  assert.ok(edges.some(edge => edge.index === 0)); assert.ok(edges.some(edge => edge.index === 1));
});

test('SQL is parameterized routine-only: atomic apply gets request UUID, never a new payload', async () => {
  const { main, nameReview } = await buildWorkflows();
  for (const node of [...main.nodes, ...nameReview.nodes].filter(node => node.type.endsWith('.postgres'))) {
    assert.match(node.parameters.query, /^SELECT\b/);
    assert.match(node.parameters.query, /public\.lean_/);
    assert.doesNotMatch(node.parameters.query, /\{\{|INSERT|UPDATE|DELETE|BEGIN|COMMIT/);
    if (node.name === '5. Capture immutable envelopes') {
      assert.equal(node.parameters.options.queryReplacement, '={{ $json.capture_parameters }}');
    } else assert.match(node.parameters.options.queryReplacement, /^=\{\{ \[/);
  }
  const apply = main.nodes.find(node => node.name === '5. Atomic apply captured batch');
  assert.equal(apply.parameters.query, 'SELECT public.lean_apply_sync_batch($1::uuid) AS result;');
});

test('one request anchor preserves manual input and schedule creates a fresh apply request', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'recover', schedule_enabled: true,
    recovery_batch_key: '11111111-1111-4111-8111-111111111111', mapping: f.config.mapping });
  const manual = await execute(main, f, { input: { mode: 'preview' } });
  const manualRequest = manual.history.get('1. Request')[0].json;
  assert.equal(manualRequest.trigger_kind, 'manual'); assert.equal(manualRequest.mode, 'preview');
  assert.equal(manual.sideEffects.postgres.some(call => call.query.includes('lean_register_sync_batch')), false);
  const scheduled = await execute(main, f, { trigger: '23:00 Vietnam', input: { mode: 'recover', recovery_batch_key: '11111111-1111-4111-8111-111111111111' } });
  const scheduledRequest = scheduled.history.get('1. Request')[0].json;
  assert.equal(scheduledRequest.trigger_kind, 'schedule'); assert.equal(scheduledRequest.mode, 'apply');
  assert.notEqual(scheduledRequest.batch_key, manualRequest.batch_key);
  assert.notEqual(scheduledRequest.batch_key, '11111111-1111-4111-8111-111111111111');
  assert.equal(scheduled.sideEffects.postgres.filter(call => call.query.includes('lean_register_sync_batch')).length, 1);
  assert.equal(scheduled.sideEffects.postgres.filter(call => call.query.includes('lean_apply_sync_batch')).length, 1);
  assert.equal(scheduled.sideEffects.emails.length, 0);
});

test('generated request anchor rejects disabled or incomplete modes before any external call', async () => {
  const f = fixtures();
  for (const [overrides, execution, message] of [
    [{ readiness_verified: false }, {}, /Preflight/],
    [{ schedule_enabled: false }, { trigger: '23:00 Vietnam' }, /Schedule/],
    [{ apply_enabled: false, manual_mode: 'apply' }, {}, /Apply/],
    [{ manual_mode: 'apply', memory_table_id: '' }, {}, /Data Table/],
    [{ manual_mode: 'recover', recovery_batch_key: '' }, {}, /Recovery/],
    [{}, { input: { mode: 'invalid' } }, /Invalid execution mode/],
  ]) {
    const { main } = await buildWorkflows({ ...CONFIG, ...overrides, mapping: f.config.mapping });
    await assert.rejects(execute(main, f, execution), message);
  }
});

test('generated preview executes valid fixture through both readers and adapter without any write or mail', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'preview', mapping: f.config.mapping });
  const result = await execute(main, f);
  const preview = result.history.get('4. Preview result — no side effects')?.[0]?.json;
  assert.equal(preview.can_apply, true, JSON.stringify(preview.issues)); assert.equal(preview.counts.customers, 1);
  assert.equal(preview.envelopes.length, 2);
  assert.equal(result.sideEffects.postgres.length, 1);
  assert.match(result.sideEffects.postgres[0].query, /lean_get_sync_context\(NULL/);
  assert.ok(result.sideEffects.dataTable.every(call => call.operation === 'get')); assert.deepEqual(result.sideEffects.emails, []);
});

test('source changed once is reread completely once; stable replacement reaches valid preview', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'preview', mapping: f.config.mapping });
  const result = await execute(main, f, { versions: { PHO_CAP: ['41', '42', '42', '42'] } });
  assert.equal(result.history.get('4. Preview result — no side effects')[0].json.can_apply, true);
  assert.equal(result.sideEffects.google.filter(request => request.url.includes('includeGridData=true')).length, 3);
  assert.ok(result.history.has('PC.2 Metadata'));
});

test('unstable first snapshot does not leak discarded customer validation into the stable replacement', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const discarded = structuredClone(f.pc); put(discarded, 'K21', 6, 1, '');
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'preview', mapping: f.config.mapping });
  const result = await execute(main, f, { versions: { PHO_CAP: ['41', '42', '42', '42'] },
    gridSnapshots: { PHO_CAP: [discarded.grid, f.pc.grid] } });
  const preview = result.history.get('4. Preview result — no side effects')[0].json;
  assert.equal(preview.can_apply, true, JSON.stringify(preview.issues));
  assert.equal(preview.counts.customers, 1);
  assert.equal(preview.issues.some(issue => issue.code === 'MISSING_CUSTOMER_CODE'), false);
  const first = result.history.get('PC.1 Source envelope')[0].json;
  assert.equal(first.needs_retry, true);
  assert.equal(first.discarded_for_retry, true); assert.equal(first.envelope.coverage.complete, false);
  assert.deepEqual(first.envelope.normalized.customers, [], 'Discarded snapshot is not normalized into publishable customers');
  assert.deepEqual(first.envelope.raw.grid, discarded.grid);
  assert.deepEqual(first.envelope.raw.versions, { before: '41', after: '42' });
  const final = preview.envelopes.find(envelope => envelope.source.program_code === 'PHO_CAP');
  assert.equal(final.coverage.complete, true); assert.equal(final.normalized.customers.length, 1);
  assert.deepEqual(final.raw.grid, f.pc.grid);
  assert.deepEqual(final.raw.versions, { before: '42', after: '42' });
  assert.equal(result.sideEffects.google.filter(request => request.url.includes('includeGridData=true')).length, 3);
});

test('invalid stable replacement blocks and an unstable first read with an IO error is never treated as discardable', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const invalid = structuredClone(f.pc); put(invalid, 'K21', 6, 1, '');
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'preview', mapping: f.config.mapping });
  const replaced = await execute(main, f, { versions: { PHO_CAP: ['41', '42', '42', '42'] },
    gridSnapshots: { PHO_CAP: [f.pc.grid, invalid.grid] } });
  const invalidPreview = replaced.history.get('4. Preview result — no side effects')[0].json;
  assert.equal(invalidPreview.can_apply, false);
  assert.ok(invalidPreview.issues.some(issue => issue.code === 'MISSING_CUSTOMER_CODE'));
  const failedRead = await execute(main, f, { versions: { PHO_CAP: ['41', '42'] }, metadataFailureNodes: ['PC.1 Grid values'] });
  const failedPreview = failedRead.history.get('4. Preview result — no side effects')[0].json;
  assert.equal(failedPreview.can_apply, false);
  assert.ok(failedPreview.issues.some(issue => issue.code === 'SOURCE_READ_ERROR' && issue.message.includes('403')));
  assert.equal(failedRead.history.has('PC.2 Metadata'), false);
  assert.equal(failedRead.history.get('PC.1 Source envelope')[0].json.needs_retry, false);
});

test('projected baseline context still blocks reused slots in preview and uncaptured recovery', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const baselines = { slot_bindings: [{ source_id: f.vh1.source.source_id, slot: 'SL001', customer_code: 'K21999' }] };
  const { main: previewFlow } = await buildWorkflows({ ...CONFIG, manual_mode: 'preview', mapping: f.config.mapping });
  const preview = await execute(previewFlow, f, { dbReply: { context: { baselines } } });
  assert.deepEqual(Object.keys(preview.history.get('1. Preview read only context')[0].json.result), ['baselines','pc_enrollments','cohort_identity_valid_observations','contact_customers','contact_identity_valid_observations']);
  assert.ok(preview.history.get('4. Preview result — no side effects')[0].json.issues.some(issue => issue.code === 'REUSED_SLOT'));
  const key = '11111111-1111-4111-8111-111111111111';
  const { main: recover } = await buildWorkflows({ ...CONFIG, manual_mode: 'recover', recovery_batch_key: key, mapping: f.config.mapping });
  const recovery = await execute(recover, f, { dbReply: { context: { baselines,
    receipt: { status: 'running', runs: [{ snapshot_hash: null }, { snapshot_hash: null }] } } } });
  const recoveredContext = recovery.history.get('1. Existing receipt and recovery')[0].json.result;
  assert.deepEqual(Object.keys(recoveredContext).sort(), ['baselines', 'receipt']);
  assert.equal(recovery.sideEffects.postgres.some(call => call.query.includes('lean_register_sync_batch')), false);
  assert.equal(recovery.sideEffects.postgres.some(call => call.query.includes('lean_apply_sync_batch')), false);
  assert.ok(recovery.history.get('6. Receipt report')[0].json.issues.some(issue => issue.code === 'REUSED_SLOT'));
  assert.equal(recovery.history.get('1. Request')[0].json.batch_key, key);
});

test('source changed twice blocks batch; retry does not loop forever', async () => {
  const f = fixtures(); const { main } = await buildWorkflows({ ...CONFIG, mapping: f.config.mapping });
  const result = await execute(main, f, { versions: { PHO_CAP: ['41', '42', '42', '43'] } });
  const preview = result.history.get('4. Preview result — no side effects')[0].json;
  assert.equal(preview.can_apply, false); assert.ok(preview.issues.some(issue => issue.code==='UNSTABLE_SOURCE_VERSION'));
  assert.equal(result.sideEffects.google.filter(request => request.url.includes('includeGridData=true')).length, 3);
});

test('metadata read error stays one source envelope and blocks instead of silently becoming empty customers', async () => {
  const f = fixtures(); const { main } = await buildWorkflows({ ...CONFIG, mapping: f.config.mapping });
  const result = await execute(main, f, { metadataFailure: true });
  const preview = result.history.get('4. Preview result — no side effects')[0].json;
  assert.equal(preview.can_apply, false); assert.equal(preview.envelopes.length, 2);
  assert.ok(preview.issues.some(issue => issue.code === 'pc_metadata'));
});

test('reread layout failure still yields one envelope per source and one Merge predecessor per input', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'preview', mapping: f.config.mapping });
  const result = await execute(main, f, { versions: { PHO_CAP: ['41', '42', '42', '42'] }, metadataFailureNodes: ['PC.2 Metadata'] });
  const preview = result.history.get('4. Preview result — no side effects')[0].json;
  assert.equal(preview.can_apply, false); assert.equal(preview.envelopes.length, 2);
  assert.ok(preview.issues.some(issue => issue.code === 'pc_metadata'));
  assert.ok(result.history.has('PC.2 Layout error envelope'));
  for (const index of [0, 1]) {
    const parents = Object.entries(main.connections).flatMap(([name, output]) => output.main.flat()
      .filter(edge => edge.node === '3. Merge source envelopes' && edge.index === index).map(() => name));
    assert.deepEqual(parents, [`${index === 0 ? 'PC' : 'VH1'}. Complete source envelope`]);
  }
});

test('PC occupied row missing customer code captures evidence then fails entire batch with no apply', async () => {
  const f = fixtures(); addPc(f.pc, { code: null }); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'apply', mapping: f.config.mapping });
  const result = await execute(main, f);
  assert.ok(result.sideEffects.postgres.some(call => call.query.includes('lean_capture_sync_batch')));
  assert.ok(result.sideEffects.postgres.some(call => call.query.includes('lean_fail_sync_batch')));
  assert.ok(!result.sideEffects.postgres.some(call => call.query.includes('lean_apply_sync_batch')));
  assert.equal(result.sideEffects.dataTable.filter(call => call.operation !== 'get').length, 0);
  assert.equal(result.sideEffects.emails.length, 0);
});

test('formula PC code and skipped VH1 row reach atomic apply and send one skipped-row notice', async () => {
  const f=fixtures();addPc(f.pc);put(f.pc,'K21',6,1,formula('K21001','=ROW()'));
  addVh1(f.vh1,{code:'',slot:1});addVh1(f.vh1,{code:'K21001',slot:2});
  put(f.vh1,'CHANG_1',7,8,'Đạt');put(f.vh1,'CHANG_4',7,15,'Đạt');
  const issue={code:'MISSING_CUSTOMER_CODE',severity:'warning',row_skipped:true,
    source:f.vh1.source.source_id,tab:'DANH_SACH_GOC',row:17,slot:'SL001',field:'B',message:'Bỏ qua dòng VH1 thiếu mã'};
  const { main }=await buildWorkflows({...CONFIG,emails_enabled:true,manual_mode:'apply',mapping:f.config.mapping});
  const result=await execute(main,f,{dbReply:{apply:{issues:[issue]}}});
  assert.equal(result.sideEffects.postgres.filter(c=>c.query.includes('lean_apply_sync_batch')).length,1);
  assert.equal(result.sideEffects.postgres.filter(c=>c.query.includes('lean_fail_sync_batch')).length,0);
  const capture=result.sideEffects.postgres.find(c=>c.query.includes('lean_capture_sync_batch'));
  const vh=JSON.parse(capture.values[1]).find(e=>e.source.program_code==='VH1');
  assert.equal(vh.normalized.customers.length,1);
  assert.ok(vh.normalized.weekly_progress.every(w=>w.slot==='SL002'));
  assert.equal(result.sideEffects.emails.length,1);
  assert.match(result.sideEffects.emails[0].input.mail.message,/Trạng thái: succeeded/);
  assert.match(result.sideEffects.emails[0].input.mail.message,/row=17/);
  assert.equal(result.history.get('6. Receipt report')[0].json.committed,true);
});

test('Data Table read failure blocks business apply even if both source fixtures are valid', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'apply', mapping: f.config.mapping });
  const result = await execute(main, f, { memoryFailure: true });
  assert.ok(result.sideEffects.postgres.some(call => call.query.includes('lean_fail_sync_batch')));
  assert.ok(!result.sideEffects.postgres.some(call => call.query.includes('lean_apply_sync_batch')));
});

test('successful generated batch captures both normalized snapshots before one atomic business apply', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'apply', mapping: f.config.mapping });
  const result = await execute(main, f);
  const calls = result.sideEffects.postgres;
  const captured = calls.find(call => call.query.includes('lean_capture_sync_batch'));
  const envelopes = JSON.parse(captured.values[1]);
  assert.equal(envelopes.length, 2); assert.deepEqual(envelopes[0].normalized.name_pairs, envelopes[1].normalized.name_pairs);
  assert.equal(calls.filter(call => call.query.includes('lean_apply_sync_batch')).length, 1);
  assert.ok(calls.findIndex(call => call.query.includes('lean_register_sync_batch')) < calls.findIndex(call => call.query.includes('lean_capture_sync_batch')));
  assert.equal(result.history.get('6. Receipt report')[0].json.committed, true);
  assert.equal(result.sideEffects.emails.length, 0);
});

test('captured recovery applies immutable request without registering or reading Sheets again', async () => {
  const f = fixtures(); const key = '11111111-1111-4111-8111-111111111111';
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'recover', recovery_batch_key: key, mapping: f.config.mapping });
  const result = await execute(main, f, { dbReply: { context: { receipt: { status: 'running',
    runs: [{ snapshot_hash: 'pc-captured' }, { snapshot_hash: 'vh1-captured' }] } } } });
  assert.equal(result.sideEffects.google.length, 0);
  assert.equal(result.sideEffects.postgres.some(call => call.query.includes('lean_register_sync_batch')), false);
  assert.equal(result.sideEffects.postgres.some(call => call.query.includes('lean_capture_sync_batch')), false);
  const applied = result.sideEffects.postgres.filter(call => call.query.includes('lean_apply_sync_batch'));
  assert.equal(applied.length, 1); assert.deepEqual(applied[0].values, [key]);
  assert.equal(result.history.get('6. Receipt report')[0].json.committed, true);
});

test('receipt-only reconciliation after lost apply response preserves committed result and never re-applies', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'apply', mapping: f.config.mapping });
  const result = await execute(main, f, { postgresFailureNodes: ['5. Atomic apply captured batch'],
    dbReply: { contextByNode: { '5. Reconcile after database error': { receipt: { status: 'succeeded', counts: { customers: 1 } } } } } });
  const context = result.history.get('5. Reconcile after database error')[0].json.result;
  assert.deepEqual(Object.keys(context), ['receipt']);
  assert.equal(result.history.get('6. Receipt report')[0].json.committed, true);
  assert.equal(result.sideEffects.postgres.filter(call => call.query.includes('lean_apply_sync_batch')).length, 1);
  assert.equal(result.sideEffects.postgres.some(call => call.query.includes('lean_fail_sync_batch')), false);
  assert.equal(result.sideEffects.emails.length, 0);
});

test('empty and more than 50 Data Table rows retain all review states and flag duplicate keys', () => {
  assert.deepEqual(checkMemoryRows([{}]).rows, []);
  const rows = Array.from({ length: 70 }, (_, index) => ({ id: index + 1, entry_key: `customer:K21${index}`, context_json: '{}' }));
  assert.equal(checkMemoryRows(rows).rows.length, 70);
  assert.equal(checkMemoryRows([...rows, { ...rows[0], id: 100 }]).can_apply, false);
});

test('proposal creation deduplicates pair and never resets pending or terminal state', () => {
  const candidate = { customer_code: 'K21001', proposal_key: 'pair1', observed_run_id: 'run1' };
  const first = planReviewRows([candidate], [], CONFIG, 'batch'); assert.equal(first.inserts.length, 2);
  const rows = first.inserts.map((row, index) => ({ id: index + 1, ...row }));
  assert.equal(planReviewRows([candidate], rows, CONFIG, 'batch').inserts.length, 0);
  rows[1].state = 'rejected'; const rejected = planReviewRows([candidate], rows, CONFIG, 'batch');
  assert.equal(rejected.inserts.length, 0); assert.equal(rejected.dispatch.length, 0); assert.equal(rows[1].state, 'rejected');
});

test('recovery queries active helper and holds uncertain delivery instead of resending', () => {
  const row = { state: 'dispatching', helper_execution_id: '12' };
  assert.equal(helperDispatchDecision(row, { status: 'waiting' }).action, 'hold');
  assert.equal(helperDispatchDecision(row, { status: 'error' }).action, 'hold');
  assert.equal(helperDispatchDecision(row, null, true).action, 'hold');
  assert.equal(helperDispatchDecision({ state: 'created', helper_execution_id: '' }, null).action, 'dispatch');
  assert.equal(helperDispatchDecision({ state: 'approved_pending_apply' }, null).action, 'apply');
});

test('helper persists its execution ID before Gmail and each proposal has an independent waiting execution', async () => {
  const f = fixtures();
  const row = { id: 7, entry_key: 'proposal:K21001:pair1', entry_kind: 'proposal', customer_code: 'K21001', state: 'created', helper_execution_id: '',
    context_json: JSON.stringify({ customer_code: 'K21001', proposal_key: 'pair1', observed_run_id: 'run', attempt_id: 'attempt', candidate_name: 'Nguyễn Minh', batch_key: 'batch' }) };
  const { nameReview } = await buildWorkflows({ ...CONFIG, emails_enabled: true });
  const result = await execute(nameReview, f, { trigger: 'Receive one proposal', input: row, memoryRows: [row] });
  assert.equal(result.rows[0].state, 'dispatching'); assert.equal(result.rows[0].helper_execution_id, 'fixture-execution');
  assert.equal(result.sideEffects.emails.length, 1); assert.equal(result.sideEffects.postgres.length, 0);
  const mail = nameReview.nodes.find(node => node.name === 'Send name approval and wait');
  assert.match(mail.parameters.approvalOptions.values.approveLabel, /mail.approve_label/);
  assert.match(mail.parameters.approvalOptions.values.disapproveLabel, /mail.disapprove_label/);
  assert.equal(result.sideEffects.emails[0].input.mail.subject, '[Lua Hoa] Duyệt tên khách K21001');
});

test('helper cannot claim terminal proposal or another execution claim', () => {
  const row = { id: 1, entry_kind: 'proposal', state: 'rejected', helper_execution_id: '1', context_json: '{}' };
  assert.equal(helperClaim(row, '2', { emails_enabled: true }).can_claim, false);
  assert.equal(verifyClaimRows([{ id: 1, state: 'dispatching', helper_execution_id: '1' }], 1, '2'), false);
  assert.equal(verifyClaimRows([{ id: 1 }, { id: 1 }], 1, '2'), false);
});

test('two current proposals dispatch two independent helpers after one business commit', async () => {
  const f=fixtures(); addPc(f.pc); addVh1(f.vh1);
  const candidates=['K21001','K21002'].map((customer_code,index)=>({customer_code,proposal_key:`pair${index}`,observed_run_id:'run',candidate_name:`Full ${index}`,expected_db_name:`Short ${index}`,pc_name:`Short ${index}`,vh1_name:`Full ${index}`}));
  const {main}=await buildWorkflows({...CONFIG,manual_mode:'apply',emails_enabled:true,mapping:f.config.mapping});
  const result=await execute(main,f,{dbReply:{context:{name_candidates:candidates,latest_name_pairs:candidates}}});
  assert.equal(result.sideEffects.helpers.length,2);
  assert.equal(result.rows.filter(row=>row.entry_kind==='proposal').length,2);
  assert.equal(result.sideEffects.emails.length,0);
  const dispatch=main.nodes.find(node=>node.type.endsWith('.executeWorkflow'));
  assert.equal(dispatch.parameters.mode,'each');assert.equal(dispatch.parameters.options.waitForSubWorkflow,false);
});

test('approve persists pending state before SQL and marks applied only after actual fullname verification', async () => {
  const f=fixtures();const proposal={customer_code:'K21001',proposal_key:'pair',observed_run_id:'run',attempt_id:'attempt',candidate_name:'Nguyễn Minh',batch_key:'batch'};
  const row={id:7,entry_key:'proposal:K21001:pair',entry_kind:'proposal',customer_code:'K21001',state:'created',helper_execution_id:'',context_json:JSON.stringify(proposal)};
  const {nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true});
  const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
  const resumed=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:true}},memoryRows:waiting.rows,initialHistory:waiting.history,
    dbReply:{context:{customers:[{customer_code:'K21001',full_name:'Nguyễn Minh'}]},name:{status:'applied'}}});
  assert.equal(resumed.rows[0].state,'applied');
  assert.equal(resumed.sideEffects.postgres.filter(call=>call.query.includes('lean_apply_name_decision')).length,1);
  const persisted=resumed.history.get('Verify persisted decision belongs to attempt')[0].json;
  assert.equal(persisted.stored,true);assert.equal(persisted.decision_state,'approved_pending_apply');
});

test('reject after wait changes only the proposal state, and stale approval never marks applied', async () => {
  const f=fixtures();const proposal={customer_code:'K21001',proposal_key:'pair',observed_run_id:'run',attempt_id:'attempt',candidate_name:'Nam',batch_key:'batch'};
  const row={id:7,entry_key:'proposal:K21001:pair',entry_kind:'proposal',customer_code:'K21001',state:'created',helper_execution_id:'',context_json:JSON.stringify(proposal)};
  const {nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true});
  const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
  const rejected=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:false}},memoryRows:waiting.rows,initialHistory:waiting.history});
  assert.equal(rejected.rows[0].state,'rejected');assert.equal(rejected.sideEffects.postgres.length,0);
  assert.equal(rejected.history.get('Helper failure remains recoverable')[0].json.status,'rejected');
  assert.deepEqual(rejected.history.get('Helper failure remains recoverable')[0].json.issues,[]);
  assert.equal(rejected.sideEffects.emails.length,0);
  const stale=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:true}},memoryRows:waiting.rows,initialHistory:waiting.history,
    dbReply:{name:{status:'stale'},context:{customers:[{customer_code:'K21001',full_name:'Other'}]}}});
  assert.equal(stale.rows[0].state,'stale');
});

test('approval or rejection whose conditional save matches no row reports not recorded and preserves the current proposal', async () => {
  const f = fixtures(); const proposal = { customer_code: 'K21001', proposal_key: 'pair', observed_run_id: 'run',
    attempt_id: 'attempt', candidate_name: 'Nguyễn Minh', batch_key: 'batch-stale-decision' };
  const row = { id: 7, entry_key: 'proposal:K21001:pair', entry_kind: 'proposal', customer_code: 'K21001',
    state: 'created', helper_execution_id: '', context_json: JSON.stringify(proposal) };
  const { nameReview } = await buildWorkflows({ ...CONFIG, emails_enabled: true });
  const waiting = await execute(nameReview, f, { trigger: 'Receive one proposal', input: row, memoryRows: [row] });
  for (const approved of [true, false]) {
    const current = { ...waiting.rows[0], state: 'stale' };
    const result = await execute(nameReview, f, { trigger: 'Persist received approval decision', input: { data: { approved } },
      memoryRows: [current], initialHistory: waiting.history });
    const report = result.history.get('Helper failure remains recoverable')[0].json;
    assert.equal(report.status, 'name_decision_not_recorded');
    assert.equal(report.batch_key, proposal.batch_key); assert.equal(report.execution_id, 'fixture-execution');
    assert.ok(report.issues.some(issue => issue.code === 'approval_decision_not_recorded' && issue.severity === 'blocking'));
    assert.equal(result.history.get('Verify persisted decision belongs to attempt')[0].json.stored, false);
    assert.equal(result.rows.find(item => item.entry_kind === 'proposal').state, 'stale');
    assert.equal(result.sideEffects.postgres.length, 0);
    assert.equal(result.sideEffects.emails.length, 1, 'The unresolved click emits one error notice, not another approval');
    assert.equal(result.sideEffects.emails[0].name, 'Notify Send one error email');
  }
});

test('callback cannot overwrite another helper owner and malformed approval stays recoverable', async () => {
  const f = fixtures(); const proposal = { customer_code: 'K21001', proposal_key: 'pair', observed_run_id: 'run',
    attempt_id: 'attempt', candidate_name: 'Nam', batch_key: 'batch-owner-decision' };
  const row = { id: 7, entry_key: 'proposal:K21001:pair', entry_kind: 'proposal', customer_code: 'K21001',
    state: 'created', helper_execution_id: '', context_json: JSON.stringify(proposal) };
  const { nameReview } = await buildWorkflows({ ...CONFIG, emails_enabled: true });
  const waiting = await execute(nameReview, f, { trigger: 'Receive one proposal', input: row, memoryRows: [row] });
  const changedOwner = { ...waiting.rows[0], helper_execution_id: 'other-helper' };
  const lost = await execute(nameReview, f, { trigger: 'Persist received approval decision', input: { data: { approved: true } },
    memoryRows: [changedOwner], initialHistory: waiting.history });
  const preserved = lost.rows.find(item => item.entry_kind === 'proposal');
  assert.equal(preserved.state, 'dispatching'); assert.equal(preserved.helper_execution_id, 'other-helper');
  assert.equal(lost.history.get('Helper failure remains recoverable')[0].json.status, 'name_decision_not_recorded');
  assert.equal(lost.sideEffects.postgres.length, 0);
  const unknown = await execute(nameReview, f, { trigger: 'Persist received approval decision', input: {},
    memoryRows: waiting.rows, initialHistory: waiting.history });
  assert.equal(unknown.rows.find(item => item.entry_kind === 'proposal').state, 'delivery_unknown');
  assert.ok(unknown.history.get('Helper failure remains recoverable')[0].json.issues.some(issue => issue.code === 'approval_response_unknown'));
  assert.equal(unknown.sideEffects.postgres.length, 0);
  assert.equal(unknown.sideEffects.emails.length, 1);
});

test('decision-save transport error preserves an unknown outcome instead of claiming verified non-persistence', async () => {
  const f = fixtures(); const proposal = { customer_code: 'K21001', proposal_key: 'pair', observed_run_id: 'run',
    attempt_id: 'attempt', candidate_name: 'Nam', batch_key: 'batch-decision-save-error' };
  const row = { id: 7, entry_key: 'proposal:K21001:pair', entry_kind: 'proposal', customer_code: 'K21001',
    state: 'created', helper_execution_id: '', context_json: JSON.stringify(proposal) };
  const { nameReview } = await buildWorkflows({ ...CONFIG, emails_enabled: true });
  const waiting = await execute(nameReview, f, { trigger: 'Receive one proposal', input: row, memoryRows: [row] });
  for (const approved of [true, false]) {
    const result = await execute(nameReview, f, { trigger: 'Persist received approval decision', input: { data: { approved } },
      memoryRows: waiting.rows, initialHistory: waiting.history, dataTableFailureNodes: ['Save decision before SQL apply'],
      preserveFailedInputNodes: ['Save decision before SQL apply'] });
    const report = result.history.get('Helper failure remains recoverable')[0].json;
    assert.equal(report.decision, approved ? 'approve' : 'reject'); assert.equal(report.stored, undefined);
    assert.equal(report.status, 'helper_requires_reconciliation');
    assert.ok(report.issues.some(issue => issue.code === 'name_helper_error'));
    assert.equal(report.issues.some(issue => issue.code === 'approval_decision_not_recorded'), false);
    assert.equal(result.history.has('Verify persisted decision belongs to attempt'), false);
    assert.equal(result.sideEffects.postgres.length, 0); assert.equal(result.sideEffects.emails.length, 1);
  }
});

test('manual reissue adds a distinct attempt while preserving stale history; obsolete sources never dispatch', () => {
  const candidate={customer_code:'K21001',proposal_key:'pair',observed_run_id:'run',candidate_name:'Nam',expected_db_name:'Old',pc_name:'Short',vh1_name:'Nam'};
  const stale={id:3,entry_key:'proposal:K21001:pair',entry_kind:'proposal',customer_code:'K21001',state:'stale',helper_execution_id:'12',reissue_requested:true,context_json:JSON.stringify({...candidate,attempt_id:'old-attempt'})};
  const planned=planReviewRows([candidate],[stale],CONFIG,'batch',[candidate],[{customer_code:'K21001',full_name:'Manual name'}]);
  const reissue=planned.inserts.find(row=>row.entry_kind==='proposal');
  assert.match(reissue.entry_key,/:reissue:old-attempt$/);assert.equal(JSON.parse(reissue.context_json).expected_db_name,'Manual name');
  assert.equal(stale.state,'stale');assert.notEqual(JSON.parse(reissue.context_json).attempt_id,'old-attempt');
  assert.equal(planReviewRows([candidate],[stale,{...reissue,id:4}],CONFIG,'batch',[candidate]).inserts.filter(row=>row.entry_kind==='proposal').length,0);
  const waiting={...stale,state:'waiting'};
  assert.equal(sameObservedNames(candidate,[{...candidate,vh1_name:null}]),false);
  assert.equal(pendingReviewTasks([waiting],[{...candidate,vh1_name:'Different'}]).tasks[0].obsolete,true);
});

test('reissue follows the newest attempt and supports repeated failures without resetting history', () => {
  const candidate={customer_code:'K21001',proposal_key:'pair',observed_run_id:'run',candidate_name:'Nam',expected_db_name:'Old',pc_name:'Short',vh1_name:'Nam'};
  const original={id:3,entry_key:'proposal:K21001:pair',entry_kind:'proposal',customer_code:'K21001',state:'stale',helper_execution_id:'12',reissue_requested:true,context_json:JSON.stringify({...candidate,attempt_id:'original'})};
  const first=planReviewRows([candidate],[original],CONFIG,'batch1',[candidate]).inserts.find(row=>row.entry_kind==='proposal');
  const child={...first,id:4};
  assert.equal(planReviewRows([candidate],[original,child],CONFIG,'batch2',[candidate]).inserts.filter(row=>row.entry_kind==='proposal').length,0,
    'An old reissue request must not replace a current pending attempt');
  child.state='delivery_unknown';child.reissue_requested=true;
  const second=planReviewRows([candidate],[original,child],CONFIG,'batch2',[candidate]).inserts.find(row=>row.entry_kind==='proposal');
  assert.ok(second);assert.notEqual(second.entry_key,first.entry_key);
  assert.equal(JSON.parse(second.context_json).supersedes_row_id,child.id);
  const grandchild={...second,id:5,state:'stale',reissue_requested:true};
  const third=planReviewRows([candidate],[original,child,grandchild],CONFIG,'batch3',[candidate]).inserts.find(row=>row.entry_kind==='proposal');
  assert.ok(third);assert.equal(JSON.parse(third.context_json).supersedes_row_id,grandchild.id);
  assert.equal(new Set([original.entry_key,first.entry_key,second.entry_key,third.entry_key]).size,4);
  assert.equal(original.state,'stale');assert.equal(child.state,'delivery_unknown');assert.equal(grandchild.state,'stale');
});

test('disabled helper apply neither claims/sends nor applies an approved recovery', async () => {
  const f=fixtures();const proposal={customer_code:'K21001',proposal_key:'pair',observed_run_id:'run',attempt_id:'attempt',candidate_name:'Nam',batch_key:'batch'};
  const {nameReview}=await buildWorkflows({...CONFIG,apply_enabled:false,emails_enabled:true});
  for(const state of ['created','approved_pending_apply']){
    const row={id:7,entry_key:'proposal:K21001:pair',entry_kind:'proposal',customer_code:'K21001',state,helper_execution_id:state==='created'?'':'old-helper',context_json:JSON.stringify(proposal)};
    const result=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
    assert.deepEqual(result.sideEffects.postgres,[]);assert.deepEqual(result.sideEffects.dataTable,[]);assert.deepEqual(result.sideEffects.emails,[]);
    assert.equal(result.rows[0].state,state);
    assert.equal(result.history.get('Name application disabled — preserve decision')[0].json.status,'name_apply_disabled');
  }
});

test('approval callback persists pending approval when apply is disabled and resumes without another email', async () => {
  const f=fixtures();const proposal={customer_code:'K21001',proposal_key:'pair',observed_run_id:'run',attempt_id:'attempt',candidate_name:'Nam',batch_key:'batch'};
  const row={id:7,entry_key:'proposal:K21001:pair',entry_kind:'proposal',customer_code:'K21001',state:'created',helper_execution_id:'',context_json:JSON.stringify(proposal)};
  const {nameReview:enabled}=await buildWorkflows({...CONFIG,emails_enabled:true});
  const waiting=await execute(enabled,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
  const {nameReview:disabled}=await buildWorkflows({...CONFIG,apply_enabled:false,emails_enabled:true});
  const resumed=await execute(disabled,f,{trigger:'Persist received approval decision',input:{data:{approved:true}},memoryRows:waiting.rows,initialHistory:waiting.history});
  assert.equal(resumed.rows[0].state,'approved_pending_apply');assert.deepEqual(resumed.sideEffects.postgres,[]);assert.deepEqual(resumed.sideEffects.emails,[]);
  const {nameReview:recovery}=await buildWorkflows({...CONFIG,emails_enabled:false});
  const recovered=await execute(recovery,f,{trigger:'Receive one proposal',input:resumed.rows[0],memoryRows:resumed.rows,
    dbReply:{context:{customers:[{customer_code:'K21001',full_name:'Nam'}]},name:{status:'applied'}}});
  assert.equal(recovered.rows[0].state,'applied');assert.deepEqual(recovered.sideEffects.emails,[]);
  assert.equal(recovered.sideEffects.postgres.filter(call=>call.query.includes('lean_apply_name_decision')).length,1);
});

test('blocking batch sends one error aggregate; terminal recovery does not duplicate the notification', async () => {
  const f=fixtures();addPc(f.pc,{code:null});
  const {main}=await buildWorkflows({...CONFIG,manual_mode:'apply',emails_enabled:true,mapping:f.config.mapping});
  const failed=await execute(main,f);assert.equal(failed.sideEffects.emails.length,1);
  const report=failed.history.get('6. Receipt report')[0].json;
  assert.equal(failed.rows.find(row=>row.entry_kind==='notification').state,'sent');
  const {main:recover}=await buildWorkflows({...CONFIG,manual_mode:'recover',emails_enabled:true,recovery_batch_key:report.batch_key,mapping:f.config.mapping});
  const recovered=await execute(recover,f,{memoryRows:failed.rows,dbReply:{context:{receipt:report}}});
  assert.equal(recovered.sideEffects.google.length,0);assert.equal(recovered.sideEffects.emails.length,0);
});

test('one shared notifier serves all three call sites; parent failure is terminal and never recursive', async () => {
  const workflows = await buildWorkflows(CONFIG);
  const calls = Object.values(workflows).flatMap(w => w.nodes).filter(n => n.name.endsWith('Notify through shared workflow'));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(n => n.parameters.mode === 'each' && n.parameters.options.waitForSubWorkflow === true));
  assert.equal(workflows.notification.settings.errorWorkflow, undefined);
  assert.equal(Object.values(workflows).flatMap(w => w.nodes).filter(n => n.type.endsWith('.gmail') && n.parameters.operation === 'send').length, 1);
  for (const w of Object.values(workflows)) for (const node of w.nodes.filter(n => n.name.endsWith('Notification failure recorded'))) {
    assert.equal(w.connections[node.name], undefined);
  }
  const f = fixtures(); addPc(f.pc, { code: null });
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'apply', emails_enabled: true, mapping: f.config.mapping });
  const failed = await execute(main, f, { notificationFailure: true });
  assert.equal(failed.history.get('6. Receipt report')[0].json.status, 'failed');
  assert.equal(failed.history.get('6. Notification failure recorded')[0].json.status, 'notification_unavailable');
  assert.equal(failed.sideEffects.emails.length, 0);
});

test('unexpected-error handler passes the known batch directly to notifier and never guesses an unknown batch', async () => {
  const f = fixtures(); const { error } = await buildWorkflows({ ...CONFIG, emails_enabled: true });
  const request = { batch_key: '11111111-1111-4111-8111-111111111111' };
  const input = { execution: { id: 'failed-main-7', error: { message: 'fixture unexpected failure' } } };
  const known = await execute(error, f, { trigger: 'Unexpected automatic execution error', input,
    executionLookupReply: { data: { resultData: { runData: { '1. Request': [{ data: { main: [[{ json: request }]] } }] } } } } });
  assert.equal(known.sideEffects.notifications.length, 1);
  assert.equal(known.sideEffects.notifications[0].input.batch_key, request.batch_key);
  assert.equal(known.sideEffects.notifications[0].input.execution_id, 'failed-main-7');
  assert.equal(known.sideEffects.emails.length, 1); assert.equal(known.sideEffects.postgres.length, 0);
  const unknown = await execute(error, f, { trigger: 'Unexpected automatic execution error', input });
  assert.equal(unknown.sideEffects.notifications.length, 0); assert.equal(unknown.sideEffects.emails.length, 0);
  assert.equal(unknown.history.get('Unknown batch requires manual inspection')[0].json.batch_key, null);
});

test('postcommit failure invokes isolated notifier with current issues and original execution ID', async () => {
  const f = fixtures(); addPc(f.pc); addVh1(f.vh1);
  const { main } = await buildWorkflows({ ...CONFIG, manual_mode: 'apply', emails_enabled: true, mapping: f.config.mapping });
  const result = await execute(main, f, { dataTableFailureNodes: ['6. Read memory after commit'], executionId: 'parent-92' });
  assert.equal(result.history.get('6. Receipt report')[0].json.committed, true);
  assert.equal(result.sideEffects.postgres.filter(call => call.query.includes('lean_apply_sync_batch')).length, 1);
  assert.equal(result.sideEffects.notifications.length, 2);
  assert.notEqual(result.sideEffects.notifications[0].execution_id, result.sideEffects.notifications[1].execution_id);
  assert.equal(result.sideEffects.notifications[0].input.issues.length, 0);
  assert.equal(result.sideEffects.notifications[1].input.issues[0].code, 'reporting_error');
  assert.equal(result.sideEffects.emails.length, 1);
  assert.match(result.sideEffects.emails[0].input.mail.message, /parent-92/);
  const row = result.rows.find(row => row.entry_kind === 'notification');
  assert.equal(row.helper_execution_id, result.sideEffects.notifications[1].execution_id);
  assert.equal(row.state, 'sent');
  assert.equal(result.sideEffects.postgres.some(call => call.query.includes('lean_fail_sync_batch')), false);
});

test('shared notifier holds uncertain Gmail delivery and does not resend on recovery', async () => {
  const { notification } = await buildWorkflows({ ...CONFIG, emails_enabled: true });
  const f = fixtures();
  const report = { batch_key: 'batch-mail', execution_id: 'original-main', status: 'failed', issues: [safeIssue('fixture', 'Source invalid')] };
  const first = await execute(notification, f, { trigger: 'Receive error report', input: report, gmailFailure: true, executionId: 'child-1' });
  assert.equal(first.sideEffects.emails.length, 1);
  assert.equal(first.rows[0].state, 'delivery_unknown');
  assert.equal(first.rows[0].helper_execution_id, 'child-1');
  const retry = await execute(notification, f, { trigger: 'Receive error report', input: report, memoryRows: first.rows, executionId: 'child-2' });
  assert.equal(retry.sideEffects.emails.length, 0); assert.equal(retry.rows.length, 1);
  assert.equal(retry.rows[0].state, 'delivery_unknown');
});

test('shared notifier treats a successful HTTP response without a Gmail message ID as uncertain and retains owner guard', async () => {
  const { notification } = await buildWorkflows({ ...CONFIG, emails_enabled: true }); const f = fixtures();
  const report = { batch_key: 'batch-no-id', status: 'failed', issues: [safeIssue('fixture', 'Source invalid')] };
  const result = await execute(notification, f, { trigger: 'Receive error report', input: report, gmailReply: {}, executionId: 'child-no-id' });
  assert.equal(result.sideEffects.emails.length, 1);
  const row = result.rows.find(item => item.entry_key === 'notification:batch-no-id');
  assert.equal(row.state, 'delivery_unknown'); assert.equal(row.helper_execution_id, 'child-no-id');
  const deliveryUpdates = result.sideEffects.dataTable.filter(call => call.name === 'Notify Save mail delivery state');
  assert.equal(deliveryUpdates.length, 1);
  const update = notification.nodes.find(node => node.name === 'Notify Save mail delivery state');
  assert.deepEqual(update.parameters.filters.conditions.map(filter => filter.keyName).sort(), ['helper_execution_id', 'id', 'state']);
  const retry = await execute(notification, f, { trigger: 'Receive error report', input: report, memoryRows: result.rows, executionId: 'child-after-no-id' });
  assert.equal(retry.sideEffects.emails.length, 0); assert.equal(retry.rows[0].state, 'delivery_unknown');
});

test('shared notifier Data Table failure terminates without email; disabled email has no memory writes', async () => {
  const f = fixtures(); const report = { batch_key: 'batch-memory', issues: [safeIssue('fixture', 'Source invalid')] };
  const { notification } = await buildWorkflows({ ...CONFIG, emails_enabled: true });
  const failure = await execute(notification, f, { trigger: 'Receive error report', input: report, dataTableFailureNodes: ['Notify Notification lookup'] });
  assert.equal(failure.history.get('Notify Notification failure recorded')[0].json.status, 'notification_unavailable');
  assert.equal(failure.sideEffects.emails.length, 0); assert.equal(failure.rows.length, 0);
  const { notification: disabled } = await buildWorkflows(CONFIG);
  const result = await execute(disabled, f, { trigger: 'Receive error report', input: report });
  assert.equal(result.sideEffects.emails.length, 0); assert.equal(result.rows.length, 0);
  assert.ok(result.sideEffects.dataTable.every(call => call.operation === 'get'));
});

test('name verification requires SQL accepted status and the actual expected DB name', () => {
  const proposal = { customer_code: 'K21001', candidate_name: 'Nam' };
  assert.equal(nameApplyVerified({ status: 'applied' }, { customers: [{ customer_code: 'K21001', full_name: 'Nam' }] }, proposal), true);
  assert.equal(nameApplyVerified({ status: 'applied' }, { customers: [{ customer_code: 'K21001', full_name: 'Lan' }] }, proposal), false);
  assert.equal(nameApplyVerified({ status: 'stale' }, { customers: [{ customer_code: 'K21001', full_name: 'Nam' }] }, proposal), false);
  assert.equal(approvalDecision({ data: { approved: true } }), 'approve'); assert.equal(approvalDecision({ data: { approved: false } }), 'reject');
});

test('notification dedup does not resend sending/uncertain/terminal delivery; secrets are redacted', () => {
  const issues = [{ severity: 'blocking', message: 'error' }]; const config = { emails_enabled: true };
  assert.equal(notificationDecision([], 'batch', config, issues), 'create');
  for (const state of ['prepared', 'sending', 'sent', 'delivery_unknown']) assert.equal(notificationDecision([{ entry_key: 'notification:batch', state }], 'batch', config, issues), 'skip');
  assert.equal(notificationDecision([], 'batch', config, [{ severity: 'warning' }]), 'skip');
  const skipped={severity:'warning',code:'MISSING_CUSTOMER_CODE',row_skipped:true};
  assert.equal(notificationDecision([], 'batch', config, [skipped]), 'create');
  assert.equal(notificationDecision([{entry_key:'notification:batch',state:'sent'}], 'batch', config, [skipped]), 'skip');
  assert.equal(JSON.parse(notificationRecord('batch',[skipped],'succeeded').context_json).issues[0].row_skipped,true);
  assert.doesNotMatch(safeIssue('x', 'password=secret Bearer token123 postgresql://user:secret@host/db').message, /token123|user:secret|password=secret/);
});

test('aggregate error mail and durable notification retain source coordinates and paired run IDs', () => {
  const issue = { code: 'missing_customer_code', severity: 'blocking', message: 'Thiếu mã khách',
    source: 'fixture-source', tab: 'K99', row: 52, field: 'B', slot: 'SL001' };
  const mail = errorMail({ batch_key: 'fixture-batch', execution_id: '123', status: 'failed', issues: [issue],
    mapping: { sources: [{ source_id: 'fixture-source', program_code: 'PHO_CAP', spreadsheet_id: 'fixture-sheet' }] },
    runs: [{ sync_run_id: 'fixture-run-pc', source_id: 'fixture-source', status: 'failed' },
      { sync_run_id: 'fixture-run-vh1', source_id: 'fixture-vh1', status: 'failed' }] });
  for (const value of ['fixture-batch', '123', 'fixture-run-pc', 'fixture-run-vh1', 'tab=K99', 'row=52', 'field=B', 'slot=SL001', 'File PHO_CAP: https://docs.google.com/spreadsheets/d/fixture-sheet/edit']) {
    assert(mail.message.includes(value));
  }
  const persisted = JSON.parse(notificationRecord('fixture-batch', [issue], 'failed').context_json);
  assert.equal(persisted.issues[0].tab, 'K99'); assert.equal(persisted.issues[0].row, 52);
});

test('fresh/recovery modes obey gates, schedule never borrows a manual recovery key', () => {
  assert.throws(() => startRequest(DEFAULT_CONFIG, 'manual'), /Preflight/);
  assert.throws(() => startRequest(CONFIG, 'schedule'), /Schedule/);
  assert.throws(() => startRequest({ ...CONFIG, manual_mode: 'recover' }, 'manual'), /Recovery/);
  const recoveryKey = '11111111-1111-4111-8111-111111111111';
  const recovery = startRequest({ ...CONFIG, manual_mode: 'recover', recovery_batch_key: recoveryKey }, 'manual');
  assert.equal(recovery.batch_key, recoveryKey);
  const scheduled = startRequest({ ...CONFIG, schedule_enabled: true, recovery_batch_key: recoveryKey }, 'schedule');
  assert.notEqual(scheduled.batch_key, recoveryKey); assert.equal(scheduled.mode, 'apply');
});

const identityFixture = () => {
  const proposal = { customer_code:'K21001',proposal_key:'identity-key',observed_run_id:'pc-run',attempt_id:'attempt',batch_key:'batch',customer_id:null,
    identity_group:[{sheet_id:21,cohort_code:'K21',name_key:'anh nam'},{sheet_id:22,cohort_code:'K22',name_key:'nguyễn nam'}],
    spreadsheet_id:'fixture-sheet',source_rows:[{cohort_code:'K21',full_name:'Anh Nam',source_row:6,source_sheet_id:21},{cohort_code:'K22',full_name:'Nguyễn Nam',source_row:9,source_sheet_id:22}] };
  return {proposal,row:{id:88,entry_key:'cohort-identity:K21001:identity-key',entry_kind:'cohort_identity_proposal',customer_code:'K21001',state:'created',helper_execution_id:'',context_json:JSON.stringify(proposal)}};
};
test('identity helper reuses Gmail claim/wait and validates approve or reject without applying a customer name',async()=>{
  const f=fixtures();const {row}=identityFixture();const {nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true});
  const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
  assert.equal(waiting.sideEffects.emails.length,1);assert.equal(waiting.rows[0].helper_execution_id,'fixture-execution');
  assert.equal(waiting.sideEffects.emails[0].input.mail.approve_label,'Đúng, cùng khách');assert.equal(waiting.sideEffects.emails[0].input.mail.disapprove_label,'Có thể nhầm mã');
  for(const [approved,status] of [[true,'approved'],[false,'rejected']]){
    const resumed=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved}},memoryRows:waiting.rows,initialHistory:waiting.history,dbReply:{identity:{status}}});
    assert.equal(resumed.rows[0].state,status);const payload=resumed.history.get('Name decision SQL payload')[0].json;
    assert.equal(payload.identity,true);assert.equal(payload.proposal.decision,approved?'approve':'reject');
    assert.equal(resumed.sideEffects.postgres.filter(c=>c.query.includes('lean_apply_sync_batch')).length,0);
  }
});
test('identity helper keeps uncertain/busy decisions pending, then recovers without sending again',async()=>{
  const f=fixtures();const {row}=identityFixture();const {nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true});
  const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
  const busy=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:false}},memoryRows:waiting.rows,initialHistory:waiting.history,dbReply:{identity:{status:'busy'}}});
  assert.equal(busy.rows[0].state,'identity_rejected_pending_validation');
  const recovered=await execute(nameReview,f,{trigger:'Receive one proposal',input:busy.rows[0],memoryRows:busy.rows,dbReply:{identity:{status:'rejected'}}});
  assert.equal(recovered.rows[0].state,'rejected');assert.equal(recovered.sideEffects.emails.length,0);
});
test('identity stale/repeated clicks, duplicate claim and ambiguous delivery preserve guarded row state',async()=>{
  const f=fixtures();const {row}=identityFixture();const {nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true});
  const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
  const stale=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:true}},memoryRows:waiting.rows,initialHistory:waiting.history,dbReply:{identity:{status:'stale'}}});
  assert.equal(stale.rows[0].state,'stale');
  const again=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:false}},memoryRows:stale.rows,initialHistory:waiting.history});
  assert.equal(again.rows[0].state,'stale');assert.equal(again.sideEffects.postgres.length,0);
  const contender=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:waiting.rows,executionId:'other-helper'});
  assert.equal(contender.sideEffects.emails.length,0);
  const unknown=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row],gmailFailure:true});
  assert.equal(unknown.rows[0].state,'delivery_unknown');assert.equal(helperDispatchDecision(unknown.rows[0],{status:'error'}).action,'hold');
});

const contactFixture=()=>{
 const proposal={review_type:'contact_identity',customer_code:'CONTACT_A',customer_codes:['CONTACT_A','CONTACT_B'],group_codes:['CONTACT_A','CONTACT_B'],
  proposal_key:'contact-key',observed_run_id:'contact-pc-run',attempt_id:'contact-attempt',batch_key:'contact-batch',
  contact_group:{members:[{customer_code:'CONTACT_A',customer_id:null,name_keys:['nguyễn minh'],phone_keys:['0912345678'],email_keys:[]},
   {customer_code:'CONTACT_B',customer_id:null,name_keys:['nguyễn minh'],phone_keys:['0912345678'],email_keys:[]}],contacts:[{kind:'phone',value:'0912345678'}]},
  source_rows:[{customer_code:'CONTACT_A',full_name:'Nguyễn Minh',cohort_code:'K21',source_row:6,source_sheet_id:21,spreadsheet_id:'fixture-sheet'}],database_rows:[]};
 const row={id:201,entry_key:'contact-identity:contact-key',entry_kind:'contact_identity_proposal',customer_code:'CONTACT_A',state:'created',helper_execution_id:'',context_json:JSON.stringify(proposal)};
 return{proposal,row,context:{contact_identity_candidates:[proposal],contact_identity_valid_observations:[{proposal_key:proposal.proposal_key,observed_run_id:proposal.observed_run_id,current_contact_group:proposal.contact_group}]}};
};

test('contact helper routes both human choices explicitly, even with legacy identity-shaped fields',async()=>{
 const f=fixtures(),{row}=contactFixture();const p=JSON.parse(row.context_json);p.identity_group=[{name_key:'unrelated legacy field'}];row.context_json=JSON.stringify(p);
 const {nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true,name_apply_enabled:false});
 const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
 assert.equal(waiting.sideEffects.emails.length,1);assert.equal(waiting.sideEffects.emails[0].input.mail.approve_label,'Hai người khác nhau');
 assert.equal(waiting.sideEffects.emails[0].input.mail.disapprove_label,'Cùng khách / nhầm mã');
 for(const [approved,status] of [[true,'approved'],[false,'rejected']]){
  const resumed=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved}},memoryRows:waiting.rows,initialHistory:waiting.history});
  assert.equal(resumed.rows[0].state,status);const payload=resumed.history.get('Name decision SQL payload')[0].json;
  assert.equal(payload.review_kind,'contact_identity_proposal');assert.equal(payload.proposal.decision,approved?'approve':'reject');
  const sql=resumed.sideEffects.postgres.find(c=>c.name==='Apply guarded name decision');assert.equal(sql.values[1],'contact_identity_proposal');
  assert.equal(resumed.sideEffects.postgres.some(c=>c.query.includes('lean_apply_sync_batch')),false);
 }
});

test('contact callback repeat/claim race and uncertain delivery never overwrite a saved decision or resend',async()=>{
 const f=fixtures(),{row}=contactFixture(),{nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true});
 const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
 const approved=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:true}},memoryRows:waiting.rows,initialHistory:waiting.history});
 const repeat=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:false}},memoryRows:approved.rows,initialHistory:waiting.history});
 assert.equal(repeat.rows[0].state,'approved');assert.equal(repeat.sideEffects.postgres.length,0);
 const competitor=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:waiting.rows,executionId:'competitor'});assert.equal(competitor.sideEffects.emails.length,0);
 const unknown=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row],gmailFailure:true});
 assert.equal(unknown.rows[0].state,'delivery_unknown');assert.equal(helperDispatchDecision(unknown.rows[0],{status:'error'}).action,'hold');
});

test('contact busy callback recovers validation without a second Gmail send',async()=>{
 const f=fixtures(),{row}=contactFixture(),{nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true});
 const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
 const busy=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:false}},memoryRows:waiting.rows,initialHistory:waiting.history,dbReply:{contact:{status:'busy'}}});
 assert.equal(busy.rows[0].state,'contact_rejected_pending_validation');
 const recovered=await execute(nameReview,f,{trigger:'Receive one proposal',input:busy.rows[0],memoryRows:busy.rows,dbReply:{contact:{status:'rejected'}}});
 assert.equal(recovered.rows[0].state,'rejected');assert.equal(recovered.sideEffects.emails.length,0);
});

test('multiple contact reviews start one at a time with a two-second gap, without waiting for human callbacks',async()=>{
 const f=fixtures();addPc(f.pc);const fixture=contactFixture();
 const candidates=Array.from({length:4},(_,i)=>({...fixture.proposal,proposal_key:'paced-'+i,customer_code:'PACED_A'+i,
   customer_codes:['PACED_A'+i,'PACED_B'+i],group_codes:['PACED_A'+i,'PACED_B'+i]}));
 const {main}=await buildWorkflows({...CONFIG,manual_mode:'apply',emails_enabled:true,mapping:f.config.mapping});
 const result=await execute(main,f,{dbReply:{context:{contact_identity_candidates:candidates,
   contact_identity_valid_observations:candidates.map(p=>({proposal_key:p.proposal_key,observed_run_id:p.observed_run_id,current_contact_group:p.contact_group}))}}});
 assert.equal(result.sideEffects.helpers.length,4);
 assert.deepEqual(result.sideEffects.helpers.map(x=>JSON.parse(x.context_json).proposal_key),candidates.map(x=>x.proposal_key));
 const nodes=setOfNodes(main),queue=nodes.get('6. Pace review dispatch'),pause=nodes.get('6. Space review email starts');
 assert.equal(queue.parameters.batchSize,1);assert.equal(pause.parameters.amount,2);
 assert.equal(nodes.get('6. Dispatch each proposal independently').parameters.options.waitForSubWorkflow,false);
 assert(main.connections[pause.name].main[0].some(e=>e.node===queue.name));
 assert(main.connections['6. Dispatch each proposal independently'].main[1].some(e=>e.node===pause.name),'A dispatch error must let later independent proposals continue');
});

test('contact proposals recover from receipt once; daily repeats hold, stale observations get a new attempt',()=>{
 const {proposal,row,context}=contactFixture();
 const first=planContactIdentityRows(context,[],{emails_enabled:true},'batch');assert.equal(first.inserts.length,2);
 const existing={...row,state:'approved'};assert.equal(planContactIdentityRows(context,[existing],{emails_enabled:true},'next-day').inserts.length,1,'Only the absent pair summary may be created');
 const canonical={id:202,...first.inserts.find(r=>r.entry_kind==='contact_identity_review')};
 assert.equal(planContactIdentityRows(context,[existing,canonical],{emails_enabled:true},'next-day').inserts.length,0);
 const changed={...context,contact_identity_candidates:[{...proposal,observed_run_id:'new-observation'}],
  contact_identity_valid_observations:[{...context.contact_identity_valid_observations[0],observed_run_id:'new-observation'}]};
 const renewed=planContactIdentityRows(changed,[existing,canonical],{emails_enabled:true},'new-batch');assert.equal(renewed.inserts.length,1);
 assert.equal(JSON.parse(renewed.inserts[0].context_json).supersedes_row_id,existing.id);
 assert(pendingReviewTasks([existing],[],changed).tasks[0].obsolete);
 const ambiguous={...existing,state:'delivery_unknown'};assert.equal(planContactIdentityRows(changed,[ambiguous,canonical],{emails_enabled:true},'new-batch').inserts.length,0);
});

test('v3 preview receives DB contacts and quarantines collisions without writes',async()=>{
 const f=fixtures({pcOwnerColumn:11});const {main}=await buildWorkflows({...CONFIG,mapping:{...CONFIG.mapping,version:'pc-vh1-v3'}});
 addPc(f.pc,{code:'CONTACT_NEW'});
 const result=await execute(main,f,{dbReply:{context:{contact_customers:[{customer_id:'db-id',customer_code:'CONTACT_OLD',full_name:'Nguyễn Minh',phone_raw:'0912345678',email:null}]}}});
 const preview=result.history.get('4. Preview result — no side effects')[0].json;
 assert.equal(preview.can_apply,true,JSON.stringify(preview.issues));assert.equal(preview.counts.customers,0);
 assert(preview.issues.some(i=>i.code==='CONTACT_IDENTITY_REVIEW_REQUIRED'));
 assert.equal(result.sideEffects.postgres.some(c=>!c.query.includes('lean_get_sync_context')),false);assert.equal(result.sideEffects.emails.length,0);
});
test('identity proposals recover after commit without daily repeats; changed groups stale old approvals',()=>{
  const {proposal,row}=identityFixture();const context={cohort_identity_candidates:[proposal],latest_cohort_groups:[proposal],cohort_identity_valid_observations:[{customer_code:proposal.customer_code,observed_run_id:proposal.observed_run_id}]};
  const plan=planCohortIdentityRows(context,[],{emails_enabled:true},'batch');assert.equal(plan.inserts.length,2);
  const rows=plan.inserts.map((r,i)=>({...r,id:i+1}));assert.equal(planCohortIdentityRows(context,rows,{emails_enabled:true},'next').inserts.length,0);
  assert.equal(pendingReviewTasks([row],[],context).tasks[0].obsolete,false);
  const changed={...context,cohort_identity_valid_observations:[]};assert.equal(pendingReviewTasks([{...row,state:'approved'}],[],changed).tasks[0].obsolete,true);
  assert.equal(pendingReviewTasks([{...row,state:'rejected'}],[],context).tasks.length,0);
  assert.equal(planCohortIdentityRows(context,[{...row,state:'rejected',reissue_requested:true}],{},'reissue').inserts.filter(r=>r.entry_kind==='cohort_identity_proposal').length,1);
  assert.match(reviewMail(proposal).message,/gid=22&range=B9/);
});
test('preview memory failure remains read-only and missing PC row warnings notify once',async()=>{
  const f=fixtures();addPc(f.pc);const {main}=await buildWorkflows({...CONFIG,manual_mode:'preview',mapping:f.config.mapping});
  const preview=await execute(main,f,{memoryFailure:true});assert.equal(preview.sideEffects.postgres.filter(c=>!c.query.includes('lean_get_sync_context')).length,0);
  assert(preview.sideEffects.dataTable.every(c=>c.operation==='get'));assert.equal(preview.sideEffects.emails.length,0);
  for(const code of ['PC_COHORT_ROW_MISSING','PC_CUSTOMER_ROW_MISSING']) assert.equal(notificationDecision([],'batch',{emails_enabled:true},[safeIssue(code,'missing','warning')]),'create');
});

test('preserving a disabled legacy name gate still permits identity-only validation',async()=>{
  const f=fixtures(); const {row}=identityFixture(); const {nameReview}=await buildWorkflows({...CONFIG,emails_enabled:true,name_apply_enabled:false});
  const waiting=await execute(nameReview,f,{trigger:'Receive one proposal',input:row,memoryRows:[row]});
  const resumed=await execute(nameReview,f,{trigger:'Persist received approval decision',input:{data:{approved:true}},memoryRows:waiting.rows,initialHistory:waiting.history});
  assert.equal(resumed.rows[0].state,'approved');assert.equal(resumed.history.get('Name decision SQL payload')[0].json.identity,true);
});

