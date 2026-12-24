/** Pure workflow helpers. This module is bundled into n8n Code nodes; no imports/secrets. */
export const MEMORY_COLUMNS = [
  'entry_key', 'entry_kind', 'customer_code', 'state', 'helper_execution_id', 'context_json',
];

export function newRequestId() {
  // A request identifier, never an authentication token. No external module is needed in Code.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const n = Math.floor(Math.random() * 16);
    return (c === 'x' ? n : ((n & 3) | 8)).toString(16);
  });
}

export function unwrapResponse(value) {
  if (value?.body !== undefined) return value.body;
  return value ?? {};
}

export function safeIssue(code, detail, severity = 'blocking') {
  const message = String(detail?.message ?? detail?.error?.message ?? detail ?? code)
    .replace(/(Bearer\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/(postgres(?:ql)?:\/\/)[^\s]+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .slice(0, 1500);
  return { code, severity, message };
}

export function responseIssues(value, code) {
  if (value?.error) return [safeIssue(code, value.error)];
  if (Number(value?.statusCode) >= 400) return [safeIssue(code, `HTTP ${value.statusCode}`)];
  const body = unwrapResponse(value);
  if (body?.error) return [safeIssue(code, body.error)];
  return [];
}

export function startRequest(config, triggerKind, input = {}) {
  const mode = triggerKind === 'schedule' ? 'apply' : (input.mode ?? config.manual_mode ?? 'preview');
  if (!['preview', 'apply', 'recover'].includes(mode)) throw new Error('Invalid execution mode');
  if (triggerKind === 'schedule' && !config.schedule_enabled) throw new Error('Schedule is disabled until live acceptance');
  if (mode !== 'preview' && !config.apply_enabled) throw new Error('Apply is disabled until database and credentials acceptance');
  if (!config.readiness_verified) throw new Error('Preflight is not complete: verify node versions, storage, credentials and target');
  if (mode !== 'preview' && !config.memory_table_id) throw new Error('Data Table is required for apply/recovery');
  const recoveryKey = input.recovery_batch_key ?? config.recovery_batch_key;
  if (mode === 'recover' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(recoveryKey ?? '')) {
    throw new Error('Recovery requires an existing batch UUID; it never creates a new request');
  }
  return {
    batch_key: mode === 'recover' ? recoveryKey : newRequestId(), mode,
    trigger_kind: triggerKind, started_at: new Date().toISOString(), mapping: config.mapping,
    config, issues: [],
  };
}

export function checkMemoryRows(inputRows) {
  const rows = inputRows.filter((row) => row && row.id !== undefined && row.entry_key);
  const byKey = new Map();
  const issues = [];
  for (const row of rows) {
    if (byKey.has(row.entry_key)) issues.push(safeIssue('duplicate_memory_key', row.entry_key));
    byKey.set(row.entry_key, row);
    try { JSON.parse(row.context_json || '{}'); }
    catch { issues.push(safeIssue('invalid_memory_context', row.entry_key)); }
  }
  return { rows, issues, can_apply: issues.length === 0 };
}

export function readContext(reply) {
  const result = reply?.result ?? reply?.context ?? reply;
  if (!result || typeof result !== 'object' || result.error) throw new Error('Database context is unavailable');
  return result;
}

export function prepareCaptureInput(batch) {
  if (batch.mode === 'preview') return batch;
  if (!Array.isArray(batch.envelopes) || batch.envelopes.length !== 2) {
    throw new Error('Capture requires two source envelopes');
  }
  // Serialize in the Code runner, where the full snapshot already lives. Walking
  // thousands of cell objects through the expression VM exhausts its bridge.
  const { envelopes, ...control } = batch;
  return { ...control, capture_parameters: [batch.batch_key, JSON.stringify(envelopes)] };
}

export function memoryInsert(entryKey, kind, code, state, context) {
  return {
    entry_key: entryKey, entry_kind: kind, customer_code: code ?? '', state,
    helper_execution_id: '', context_json: JSON.stringify(context), reissue_requested: false,
  };
}

export function sameObservedNames(candidate, latestPairs) {
  const pair = (latestPairs ?? []).find((row) => row.customer_code === candidate.customer_code);
  const normalized = (name) => String(name ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('vi');
  return Boolean(pair) && normalized(pair.pc_name) === normalized(candidate.pc_name) &&
    normalized(pair.vh1_name) === normalized(candidate.vh1_name);
}

export function sameObservedCohortIdentity(candidate, latestGroups) {
  const group = (latestGroups ?? []).find(row => row.customer_code === candidate.customer_code);
  const key = entries => JSON.stringify((entries ?? []).map(entry => [entry.sheet_id, entry.cohort_code, entry.name_key]));
  return Boolean(group) && key(group.identity_group) === key(candidate.identity_group);
}

export function activeReviewMemory(rows, mapping) {
  if (mapping?.customer_identity_policy !== 'code_only') return rows;
  return rows.filter(row => !['cohort_identity_review', 'cohort_identity_proposal',
    'contact_identity_review', 'contact_identity_proposal'].includes(row.entry_kind));
}

export function planCohortIdentityRows(context, memoryRows, config, batchKey) {
  if (config.mapping?.customer_identity_policy === 'code_only') return { issues: [], inserts: [], dispatch: [] };
  const memory = checkMemoryRows(memoryRows);
  if (memory.issues.length) return { issues: memory.issues, inserts: [], dispatch: [] };
  const byKey = new Map(memory.rows.map(row => [row.entry_key, row]));
  const inserts = [], dispatch = [];
  for (const candidate of context.cohort_identity_candidates ?? []) {
    if (!sameObservedCohortIdentity(candidate, context.latest_cohort_groups)) continue;
    const canonicalKey = `cohort-identity-customer:${candidate.customer_code}`;
    if (!byKey.has(canonicalKey)) {
      const row = memoryInsert(canonicalKey, 'cohort_identity_review', candidate.customer_code, 'review_required', { batch_key: batchKey });
      inserts.push(row); byKey.set(canonicalKey, row);
    }
    const entryKey = `cohort-identity:${candidate.customer_code}:${candidate.proposal_key}`;
    let current = byKey.get(entryKey); const seen = new Set();
    while (current?.id !== undefined) {
      const id = String(current.id); if (seen.has(id)) throw new Error('Identity reissue cycle'); seen.add(id);
      const children = memory.rows.filter(row => row.entry_kind === 'cohort_identity_proposal' &&
        String(JSON.parse(row.context_json || '{}').supersedes_row_id ?? '') === id);
      if (children.length > 1) throw new Error('Multiple identity reissues');
      if (!children.length) break; current = children[0];
    }
    let newKey = entryKey, parent = null;
    if (current?.reissue_requested && ['stale','delivery_unknown','rejected'].includes(current.state)) {
      parent = JSON.parse(current.context_json || '{}'); newKey += `:reissue:${parent.attempt_id}`;
      if (byKey.has(newKey)) continue;
    } else if (current) {
      if (current.state === 'created' && !current.helper_execution_id) dispatch.push(current);
      continue;
    }
    const row = memoryInsert(newKey, 'cohort_identity_proposal', candidate.customer_code, 'created', {
      ...candidate, attempt_id: newRequestId(), batch_key: batchKey, created_at: new Date().toISOString(),
      ...(parent ? { supersedes_row_id: current.id } : {}),
    });
    inserts.push(row); byKey.set(newKey, row);
  }
  return { issues: [], inserts, dispatch, emails_allowed: config.emails_enabled === true };
}

export function contactObservationValid(proposal, context) {
  return (context?.contact_identity_valid_observations ?? []).some(v => v.proposal_key === proposal.proposal_key && v.observed_run_id === proposal.observed_run_id);
}

export function planContactIdentityRows(context, memoryRows, config, batchKey) {
  if (config.mapping?.customer_identity_policy === 'code_only') return { issues: [], inserts: [], dispatch: [] };
  const memory = checkMemoryRows(memoryRows);
  if (memory.issues.length) return { issues: memory.issues, inserts: [], dispatch: [] };
  const byKey = new Map(memory.rows.map(row => [row.entry_key, row]));
  const inserts = [], dispatch = [];
  for (const candidate of context.contact_identity_candidates ?? []) {
    if (!contactObservationValid(candidate, context)) continue;
    const key = `contact-identity:${candidate.proposal_key}`;
    const canonical = `contact-identity-pair:${JSON.stringify(candidate.customer_codes)}`;
    if (!byKey.has(canonical)) {
      const row = memoryInsert(canonical, 'contact_identity_review', candidate.customer_code, 'review_required', { customer_codes: candidate.customer_codes });
      inserts.push(row); byKey.set(canonical, row);
    }
    let current = byKey.get(key); const seen = new Set();
    while (current?.id !== undefined) {
      if (seen.has(String(current.id))) throw new Error('Contact identity reissue cycle'); seen.add(String(current.id));
      const children = memory.rows.filter(row => row.entry_kind === 'contact_identity_proposal' &&
        String(JSON.parse(row.context_json || '{}').supersedes_row_id ?? '') === String(current.id));
      if (children.length > 1) throw new Error('Multiple contact identity replacement attempts');
      if (!children.length) break; current = children[0];
    }
    let entryKey = key, parent = null;
    if (current) {
      const old = JSON.parse(current.context_json || '{}');
      if (current.reissue_requested && ['stale','delivery_unknown','rejected'].includes(current.state)) {
        parent = old; entryKey += `:reissue:${old.attempt_id}`;
      } else if (!contactObservationValid(old, context) && old.observed_run_id !== candidate.observed_run_id && current.state !== 'delivery_unknown') {
        parent = old; entryKey += `:observation:${candidate.observed_run_id}`;
      } else {
        if (current.state === 'created' && !current.helper_execution_id) dispatch.push(current);
        continue;
      }
    }
    if (byKey.has(entryKey)) continue;
    const row = memoryInsert(entryKey, 'contact_identity_proposal', candidate.customer_code, 'created', {
      ...candidate, review_type: 'contact_identity', attempt_id: newRequestId(), batch_key: batchKey,
      created_at: new Date().toISOString(), ...(parent ? { supersedes_row_id: current.id } : {}),
    });
    inserts.push(row); byKey.set(entryKey, row);
  }
  return { issues: [], inserts, dispatch, emails_allowed: config.emails_enabled === true };
}

export function planReviewRows(candidates, memoryRows, config, batchKey, latestPairs = null, customerHeads = []) {
  const memory = checkMemoryRows(memoryRows);
  if (memory.issues.length) return { issues: memory.issues, inserts: [], dispatch: [] };
  const byKey = new Map(memory.rows.map((row) => [row.entry_key, row]));
  const inserts = [];
  const dispatch = [];
  for (const candidate of candidates ?? []) {
    if (!candidate.customer_code || !candidate.proposal_key || !candidate.observed_run_id) {
      throw new Error('Receipt has an incomplete name candidate');
    }
    if (latestPairs !== null && !sameObservedNames(candidate, latestPairs)) continue;
    const customerKey = `customer:${candidate.customer_code}`;
    if (!byKey.has(customerKey)) {
      const row = memoryInsert(customerKey, 'customer_review', candidate.customer_code, 'review_required', { batch_key: batchKey });
      inserts.push(row);
      byKey.set(customerKey, row);
    }
    const pairKey = `proposal:${candidate.customer_code}:${candidate.proposal_key}`;
    let current = byKey.get(pairKey);
    // Reissue belongs to the latest attempt, not permanently to the first row.
    // Follow the persisted supersession chain so a second failed/stale attempt can
    // be reissued without resetting or resending any historical attempt.
    const seen = new Set();
    while (current?.id !== undefined) {
      const currentId = String(current.id);
      if (seen.has(currentId)) throw new Error('Name proposal supersession cycle');
      seen.add(currentId);
      const children = memory.rows.filter((row) => row.entry_kind === 'proposal' &&
        row.customer_code === candidate.customer_code &&
        String(JSON.parse(row.context_json || '{}').supersedes_row_id ?? '') === currentId);
      if (children.length > 1) throw new Error('Name proposal has multiple replacement attempts');
      if (!children.length) break;
      current = children[0];
    }
    // Terminal/pending proposals are retained. Reissue is an explicit manual action.
    if (!current) {
      const attemptId = newRequestId();
      const row = memoryInsert(pairKey, 'proposal', candidate.customer_code, 'created', {
        ...candidate, attempt_id: attemptId, batch_key: batchKey,
        created_at: new Date().toISOString(),
      });
      inserts.push(row);
      byKey.set(pairKey, row);
    } else if (current.reissue_requested === true && ['stale', 'delivery_unknown'].includes(current.state)) {
      const parent = JSON.parse(current.context_json || '{}');
      const reissueKey = `${pairKey}:reissue:${parent.attempt_id}`;
      if (!parent.attempt_id) throw new Error('Manual reissue needs its previous attempt ID');
      if (!byKey.has(reissueKey)) {
        const head = customerHeads.find((row) => row.customer_code === candidate.customer_code);
        const row = memoryInsert(reissueKey, 'proposal', candidate.customer_code, 'created', {
          ...candidate, expected_db_name: head ? head.full_name : candidate.expected_db_name,
          attempt_id: newRequestId(), batch_key: batchKey, supersedes_row_id: current.id,
          created_at: new Date().toISOString(),
        });
        inserts.push(row); byKey.set(reissueKey, row);
      }
    } else if (current.state === 'created' && !current.helper_execution_id) {
      dispatch.push(current);
    }
  }
  return { issues: [], inserts, dispatch, emails_allowed: config.emails_enabled === true };
}

export function pendingReviewTasks(memoryRows, latestPairs = null, identityContext = null) {
  const memory = checkMemoryRows(memoryRows);
  if (memory.issues.length) return { issues: memory.issues, tasks: [] };
  const proposalRows = memory.rows.filter((row) => ['proposal','cohort_identity_proposal','contact_identity_proposal'].includes(row.entry_kind));
  const superseded = new Set(proposalRows.map((row) => JSON.parse(row.context_json || '{}').supersedes_row_id).filter(Boolean).map(String));
  const tasks = proposalRows.map(row => {
    const proposal = JSON.parse(row.context_json || '{}');
    const identity = row.entry_kind === 'cohort_identity_proposal';
    const contact = row.entry_kind === 'contact_identity_proposal';
    const outdated = contact ? identityContext !== null && !contactObservationValid(proposal, identityContext)
      : identity && identityContext !== null ? (!sameObservedCohortIdentity(proposal, identityContext.latest_cohort_groups) ||
      !identityContext.cohort_identity_valid_observations?.some(observation => observation.customer_code === row.customer_code && observation.observed_run_id === proposal.observed_run_id))
      : !identity && latestPairs !== null && !sameObservedNames(proposal, latestPairs);
    return { ...row, obsolete: superseded.has(String(row.id)) || outdated };
  }).filter(row => ['created','dispatching','waiting','approved_pending_apply','identity_approved_pending_validation','identity_rejected_pending_validation','contact_approved_pending_validation','contact_rejected_pending_validation'].includes(row.state) ||
    ['cohort_identity_proposal','contact_identity_proposal'].includes(row.entry_kind) && row.state === 'approved' && row.obsolete);
  return { issues: [], tasks };
}

export function helperDispatchDecision(row, executionResponse, executionError = false) {
  if (['identity_approved_pending_validation','identity_rejected_pending_validation','contact_approved_pending_validation','contact_rejected_pending_validation'].includes(row.state)) return { action: 'apply', row };
  if (row.state === 'approved_pending_apply') return { action: 'apply', row };
  if (row.state === 'created' && !row.helper_execution_id) return { action: 'dispatch', row };
  if (!row.helper_execution_id || executionError) return { action: 'hold', reason: 'delivery_state_unknown', row };
  const status = unwrapResponse(executionResponse)?.status;
  if (['new', 'running', 'waiting'].includes(status)) return { action: 'hold', reason: 'helper_active', row };
  // A failed/cancelled execution may have sent its email before crashing. Never resend blindly.
  return { action: 'hold', reason: 'manual_delivery_reconciliation_required', row };
}

export function helperClaim(row, executionId, config) {
  if (!config.emails_enabled) return { can_claim: false, reason: 'emails_disabled' };
  if (config.mapping?.customer_identity_policy === 'code_only' && row.entry_kind !== 'proposal') {
    return { can_claim: false, reason: 'identity_review_disabled' };
  }
  if (!['proposal','cohort_identity_proposal','contact_identity_proposal'].includes(row.entry_kind) || row.state !== 'created' || row.helper_execution_id) {
    return { can_claim: false, reason: 'not_claimable' };
  }
  const proposal = JSON.parse(row.context_json || '{}');
  if (!proposal.attempt_id || !proposal.proposal_key || !proposal.customer_code || !proposal.observed_run_id) {
    return { can_claim: false, reason: 'incomplete_proposal' };
  }
  return { can_claim: true, row_id: row.id, expected_state: 'created', proposal,
    update: { state: 'dispatching', helper_execution_id: String(executionId) } };
}

export function verifyClaimRows(rows, rowId, executionId) {
  const found = rows.filter((row) => row?.id !== undefined);
  return found.length === 1 && String(found[0].id) === String(rowId) &&
    found[0].state === 'dispatching' && String(found[0].helper_execution_id) === String(executionId);
}

export function approvalDecision(body) {
  const approved = body?.data?.approved ?? body?.approved;
  if (approved === true) return 'approve';
  if (approved === false) return 'reject';
  return 'unknown';
}

export function persistedDecisionReport(value, batchKey, executionId) {
  const report = { ...value, batch_key: batchKey, execution_id: String(executionId) };
  if (value?.stored !== true) {
    // A conditional update with no matching row is not a persisted rejection or
    // approval. It can mean the proposal changed, but does not prove that cause.
    return {
      ...report, status: 'name_decision_not_recorded',
      issues: [safeIssue('approval_decision_not_recorded',
        'Yêu cầu có thể không còn hiệu lực hoặc đã thay đổi; quyết định chưa được ghi nhận, tên chưa được đổi. Cần đối soát đề nghị và execution trước khi phát hành lại.')],
    };
  }
  if (value.decision === 'reject') return { ...report, status: 'rejected', issues: [] };
  if (value.decision === 'approve') return { ...report, status: 'approved_pending_apply', issues: [] };
  return {
    ...report, status: 'helper_requires_reconciliation',
    issues: [safeIssue(value.decision_issue?.code ?? 'approval_response_unknown',
      value.decision_issue?.message ?? 'Không nhận được quyết định duyệt tên hợp lệ; tên chưa được đổi.')],
  };
}

export function nameDecisionState(result) {
  if (['applied', 'already_applied'].includes(result?.status)) return 'applied';
  if (result?.status === 'rejected') return 'rejected';
  if (result?.status === 'stale') return 'stale';
  return 'approved_pending_apply';
}

export function nameApplyVerified(result, context, proposal) {
  if (!['applied', 'already_applied'].includes(result?.status)) return false;
  const customer = (context?.customers ?? []).find((row) => row.customer_code === proposal.customer_code);
  return customer?.full_name === proposal.candidate_name;
}

export function notificationRecord(batchKey, issues, status) {
  return memoryInsert(`notification:${batchKey}`, 'notification', '', 'prepared', {
    batch_key: batchKey, issues: (issues ?? []).map((i) => ({
      ...safeIssue(i.code ?? 'sync_error', i.message ?? i, i.severity),
      ...Object.fromEntries(['source', 'tab', 'row', 'customer_code', 'slot', 'field', 'row_skipped']
        .filter(key => i[key] !== undefined && i[key] !== null)
        .map(key => [key, i[key]])),
    })),
    status, created_at: new Date().toISOString(),
  });
}

export function notificationDecision(rows, batchKey, config, issues) {
  const needsNotice = (issues ?? []).some((i) => i.severity !== 'warning'
    || (i.code === 'MISSING_CUSTOMER_CODE' && i.row_skipped === true)
    || ['PC_COHORT_ROW_MISSING','PC_CUSTOMER_ROW_MISSING','CONTACT_IDENTITY_REVIEW_REQUIRED'].includes(i.code));
  if (!config.emails_enabled || !needsNotice) return 'skip';
  const matches = rows.filter((row) => row?.entry_key === `notification:${batchKey}`);
  if (matches.length > 1) return 'hold';
  if (!matches.length) return 'create';
  // prepared/sending has uncertain delivery after a crash: explicit reconciliation, never resend.
  return 'skip';
}

export function errorMail(context) {
  const issues = context.issues ?? [];
  const runs = context.runs ?? context.receipt?.runs ?? [];
  const sources = context.mapping?.sources ?? context.config?.mapping?.sources ?? [];
  const referencedSources = sources.filter(source => issues.some(issue =>
    (typeof issue.source === 'object' ? issue.source?.source_id : issue.source) === source.source_id));
  const location = issue => ['source', 'tab', 'row', 'customer_code', 'slot', 'field']
    .filter(key => issue[key] !== undefined && issue[key] !== null)
    .map(key => `${key}=${typeof issue[key] === 'object' ? (issue[key].source_id ?? issue[key].spreadsheet_id ?? '') : issue[key]}`)
    .join('; ');
  return {
    subject: `[Lua Hoa sync] ${context.status ?? 'failed'} — ${context.batch_key}`,
    message: [
      `Batch: ${context.batch_key}`, `Trạng thái: ${context.status ?? 'chưa xác nhận'}`,
      `Execution: ${context.execution_id ?? ''}`,
      ...runs.map(run => `Run: ${run.sync_run_id}; source=${run.source_id}; status=${run.status}`),
      ...referencedSources.map(source => `File ${source.program_code}: https://docs.google.com/spreadsheets/d/${source.spreadsheet_id}/edit`),
      ...issues.map((issue) => `${issue.code ?? 'error'}${location(issue) ? ` [${location(issue)}]` : ''}: ${safeIssue(issue.code, issue.message ?? issue).message}`),
      '', 'Nếu receipt đã commit, lỗi thông báo không hoàn tác dữ liệu. Kiểm tra execution và receipt trước khi chạy phục hồi.',
    ].join('\n'),
  };
}

export function reviewMail(proposal, kind = null) {
  if (kind === 'contact_identity_proposal' || kind === null && proposal.review_type === 'contact_identity') return {
    subject: `[Lua Hoa] Đối soát trùng liên hệ ${(proposal.customer_codes ?? []).join(' / ')}`,
    approve_label: 'Hai người khác nhau', disapprove_label: 'Cùng khách / nhầm mã',
    message: [
      `Các mã cần đối soát: ${(proposal.customer_codes ?? []).join(', ')}`,
      `Nhóm liên quan: ${(proposal.group_codes ?? proposal.customer_codes ?? []).join(', ')}`,
      ...(proposal.contact_group?.contacts ?? []).map(c => `Trùng ${c.kind === 'phone' ? 'SĐT' : 'email'}: ${c.value}`),
      ...(proposal.source_rows ?? []).map(r => `${r.customer_code} — ${r.full_name ?? '(thiếu tên)'} — ${r.cohort_code ?? 'VH1'}, dòng ${r.source_row}\nhttps://docs.google.com/spreadsheets/d/${r.spreadsheet_id}/edit#gid=${r.source_sheet_id}&range=B${r.source_row}`),
      ...(proposal.database_rows ?? []).map(r => `Đang có trong DB: ${r.customer_code} — ${r.full_name ?? '(thiếu tên)'}; SĐT: ${r.phone_raw ?? '(trống)'}; email: ${r.email ?? '(trống)'}`),
      '', 'Hai người khác nhau: cho phép lượt đồng bộ mới tiếp theo dùng chung đúng liên hệ đã duyệt giữa hai mã này. Không duyệt cho mã khách thứ ba.',
      'Cùng khách / nhầm mã: tiếp tục giữ nhóm, cần sửa mã Sheet về mã gốc đã đối soát. Nếu DB đã có hai hồ sơ, cần gộp riêng; email này không tự gộp hoặc sửa Sheet.',
      'Trong lúc chờ: DB của nhóm giữ nguyên; khách hợp lệ khác vẫn đồng bộ.',
      'Callback chỉ lưu quyết định, không sửa hồ sơ hoặc chạy lại batch cũ.',
      `Proposal: ${proposal.proposal_key}; attempt: ${proposal.attempt_id}`,
    ].join('\n'),
  };
  if (kind === 'cohort_identity_proposal' || kind === null && proposal.identity_group) return {
    subject: `[Lua Hoa] Xác nhận cùng khách ${proposal.customer_code}`,
    approve_label: 'Đúng, cùng khách', disapprove_label: 'Có thể nhầm mã',
    message: [`Mã khách: ${proposal.customer_code}`,
      ...(proposal.source_rows ?? []).map(row => `${row.cohort_code}, dòng ${row.source_row}: ${row.full_name ?? '(thiếu tên)'}\nhttps://docs.google.com/spreadsheets/d/${proposal.spreadsheet_id}/edit#gid=${row.source_sheet_id}&range=B${row.source_row}`),
      '', 'Đúng, cùng khách: cho phép lượt đồng bộ mới tiếp theo gom dữ liệu, ưu tiên khóa có số lớn hơn.',
      'Có thể nhầm mã: tiếp tục giữ nguyên DB và bỏ riêng mã này đến khi nguồn được sửa hoặc đề nghị được reissue sau đối soát.',
      'Callback không trực tiếp thay hồ sơ hoặc chạy lại batch cũ.',
      `Proposal: ${proposal.proposal_key}; attempt: ${proposal.attempt_id}`].join('\n'),
  };
  return {
    subject: `[Lua Hoa] Duyệt tên khách ${proposal.customer_code}`,
    message: [
      `Mã khách: ${proposal.customer_code}`,
      `Tên đang lưu: ${proposal.expected_db_name ?? '(trống)'}`,
      `Tên Phổ cập: ${proposal.pc_name ?? '(không có)'}`,
      `Tên VH1: ${proposal.vh1_name ?? '(không có)'}`,
      `Tên đề nghị: ${proposal.candidate_name}`,
      `Proposal: ${proposal.proposal_key}; attempt: ${proposal.attempt_id}`,
      '', 'Dùng tên VH1 chỉ thay fullname trong database; không sửa Google Sheets.',
      'Giữ tên hiện tại vẫn cho phép đồng bộ quá trình học. Nếu tên khác nhiều, hãy đối chiếu mã khách trước khi duyệt.',
    ].join('\n'),
  };
}
