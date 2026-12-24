import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { bundleCode } from './code-bundles.mjs';
import { arrangeMainCanvas } from './workflow-layout.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_CONFIG = {
  readiness_verified: false, apply_enabled: false, schedule_enabled: false, emails_enabled: false,
  manual_mode: 'preview', recovery_batch_key: '', memory_table_id: '',
  n8n_base_url: 'http://localhost:5678',
  name_review_workflow_id: '__N8N_NAME_REVIEW_WORKFLOW_ID__',
  error_workflow_id: '__N8N_ERROR_WORKFLOW_ID__',
  notification_workflow_id: '__N8N_NOTIFICATION_WORKFLOW_ID__',
  google_credential: { id: '__GOOGLE_READ_ONLY_CREDENTIAL_ID__', name: 'Lua Hoa Google read only' },
  google_credential_type: 'oAuth2Api',
  postgres_credential: { id: '__NEON_DEV_SYNC_CREDENTIAL_ID__', name: 'Demo postgres' },
  gmail_credential: { id: '__LUAHOA_GMAIL_CREDENTIAL_ID__', name: 'Lua Hoa Gmail approvals' },
  n8n_api_credential: { id: '__N8N_EXECUTION_READ_CREDENTIAL_ID__', name: 'n8n execution lookup' },
  notification_email: 'reviewer@example.test',
  mapping: {
    version: 'pc-vh1-v3', employee_aliases: {}, pc_owner_column_index: 11,
    sources: [
      { source_id: 'a1100000-0000-4000-8000-000000000001', spreadsheet_id: 'DEMO_PHOCAP_SPREADSHEET_ID', program_code: 'PHO_CAP', layout_version: 'pho-cap-customer-code-v1' },
      { source_id: 'a1100000-0000-4000-8000-000000000002', spreadsheet_id: 'DEMO_VH1_SPREADSHEET_ID', program_code: 'VH1', layout_version: 'master-1000-customer-code-v1' },
    ],
  },
};

function stripExports(code) {
  if (/^\s*import\s/m.test(code)) throw new Error('Bundled Code modules must be import-free');
  return code.replace(/^export\s+(?=(?:async\s+)?function|const|let|class)/gm, '').replace(/^export\s*\{[^}]*\};?\s*$/gm, '');
}

class Builder {
  constructor(name, config, bundle, timeout = 480) {
    this.config = config; this.bundle = bundle;
    this.workflow = { name, active: false, nodes: [], connections: {}, settings: {
      executionOrder: 'v1', timezone: 'Asia/Ho_Chi_Minh',
      // n8n normalizes -1 to an absent per-workflow timeout on API readback.
      ...(timeout >= 0 ? { executionTimeout: timeout } : {}),
      saveManualExecutions: true, saveDataErrorExecution: 'all', saveDataSuccessExecution: 'all',
      errorWorkflow: config.error_workflow_id,
    }, pinData: {}, meta: { luahoa_contract: 'lean-sync-v1', deployment_status: 'inactive_requires_acceptance' } };
  }
  node(name, type, parameters, position, extra = {}) {
    const id = createHash('sha256').update(`${this.workflow.name}:${name}`).digest('hex').slice(0, 32);
    const typeVersion = ({ code: 2, if: 2.2, postgres: 2.6, httpRequest: 4.2, dataTable: 1,
      gmail: 2.1, executeWorkflow: 1.3, executeWorkflowTrigger: 1.1, merge: 3,
      scheduleTrigger: 1.2, manualTrigger: 1, errorTrigger: 1, stickyNote: 1, noOp: 1, splitInBatches: 3, wait: 1.1 })[type];
    if (!typeVersion) throw new Error(`Unknown node family ${type}`);
    this.workflow.nodes.push({ id, name, type: `n8n-nodes-base.${type}`, typeVersion, parameters, position, ...extra });
    return name;
  }
  code(name, body, position, extras = {}) {
    return this.node(name, 'code', { mode: 'runOnceForAllItems', jsCode: bundleCode(body, this.bundle) }, position, extras);
  }
  link(from, to, output = 0, input = 0) {
    const main = (this.workflow.connections[from] ??= { main: [] }).main;
    while (main.length <= output) main.push([]);
    main[output].push({ node: to, type: 'main', index: input });
  }
  condition(name, expression, pos) {
    return this.node(name, 'if', { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [{ id: `${name}-condition`, leftValue: `={{ ${expression} }}`, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} }, pos);
  }
  pg(name, query, replacements, pos, options = {}) {
    return this.node(name, 'postgres', { operation: 'executeQuery', query,
      options: { queryBatching: 'single', queryReplacement: `={{ ${replacements} }}`, connectionTimeout: 20 } }, pos,
    { credentials: { postgres: this.config.postgres_credential }, alwaysOutputData: true,
      onError: 'continueErrorOutput', ...options });
  }
  http(name, url, pos, kind = 'google') {
    const auth = kind === 'google' && this.config.google_credential_type === 'googleOAuth2Api'
      ? { authentication: 'predefinedCredentialType', nodeCredentialType: 'googleOAuth2Api', credentials: { googleOAuth2Api: this.config.google_credential } }
      : kind === 'google'
        ? { authentication: 'genericCredentialType', genericAuthType: 'oAuth2Api', credentials: { oAuth2Api: this.config.google_credential } }
        : { authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth', credentials: { httpHeaderAuth: this.config.n8n_api_credential } };
    const { credentials, ...authentication } = auth;
    return this.node(name, 'httpRequest', { method: 'GET', url, ...authentication,
      options: { timeout: 45000, response: { response: { neverError: true, responseFormat: 'json', fullResponse: true } } } }, pos,
    { credentials, onError: 'continueRegularOutput', alwaysOutputData: true });
  }
  dt(name, operation, pos, fields = {}, filters = []) {
    const parameters = { resource: 'row', operation, dataTableId: { __rl: true, value: this.config.memory_table_id || '__LUAHOA_MEMORY_TABLE_ID__', mode: 'id' },
      matchType: 'allConditions', filters: { conditions: filters } };
    if (operation === 'get') parameters.returnAll = true;
    else parameters.columns = { mappingMode: 'defineBelow', value: fields,
      schema: Object.keys(fields).map((key) => ({ id: key, displayName: key, required: false, defaultMatch: false, display: true,
        type: key === 'reissue_requested' ? 'boolean' : 'string', canBeUsedToMatch: true })), matchingColumns: [], attemptToConvertTypes: false, convertFieldsToString: false };
    return this.node(name, 'dataTable', parameters, pos, { alwaysOutputData: true, onError: 'continueErrorOutput' });
  }
  gmail(name, pos, approval = false) {
    return this.node(name, 'gmail', { resource: 'message', operation: approval ? 'sendAndWait' : 'send',
      authentication: 'oAuth2', sendTo: this.config.notification_email, subject: '={{ $json.mail.subject }}', message: '={{ $json.mail.message }}',
      ...(approval ? { responseType: 'approval', approvalOptions: { values: { approvalType: 'double', approveLabel: '={{ $json.mail.approve_label || "Dùng tên VH1" }}', disapproveLabel: '={{ $json.mail.disapprove_label || "Giữ tên hiện tại" }}' } }, options: { appendAttribution: false } }
        : { emailType: 'text', options: { appendAttribution: false } }) }, pos,
    { credentials: { gmailOAuth2: this.config.gmail_credential }, onError: 'continueErrorOutput', alwaysOutputData: true });
  }
  sticky(name, content, pos, width, height) { this.node(name, 'stickyNote', { content, width, height, color: 5 }, pos); }
}

const filter = (keyName, keyValue) => ({ keyName, condition: 'eq', keyValue });
const mapFields = (keys, prefix = '$json') => Object.fromEntries(keys.map((key) => [key, `={{ ${prefix}.${key} }}`]));

function sourceBranch(b, index, y) {
  const prefix = index === 0 ? 'PC' : 'VH1';
  const sourceExpr = `$('1. Request').first().json.mapping.sources[${index}]`;
  const driveUrl = `={{ 'https://www.googleapis.com/drive/v3/files/' + ${sourceExpr}.spreadsheet_id + '?fields=id,version,modifiedTime&supportsAllDrives=true' }}`;
  const metadataUrl = `={{ 'https://sheets.googleapis.com/v4/spreadsheets/' + ${sourceExpr}.spreadsheet_id + '?fields=spreadsheetId,properties(title),sheets(properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount)))' }}`;
  const finals = [];
  let retryFrom;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const x = 1000 + (attempt - 1) * 1300;
    const before = b.http(`${prefix}.${attempt} Version before`, driveUrl, [x, y]);
    const metadata = b.http(`${prefix}.${attempt} Metadata`, metadataUrl, [x + 180, y]);
    b.link(before, metadata);
    const plan = b.code(`${prefix}.${attempt} Read plan`, `
const source = ${sourceExpr};
const versionReply = $('${before}').first().json;
const metaReply = $input.first().json;
const metadata = unwrapResponse(metaReply);
const issues = [...responseIssues(versionReply,'${prefix.toLowerCase()}_version_before'),...responseIssues(metaReply,'${prefix.toLowerCase()}_metadata')];
let plan;
try { plan = sourceReadPlan(metadata, source); } catch (error) { plan={ranges:[],roles:{},issues:[safeIssue('source_layout',error)]}; }
issues.push(...(plan.issues ?? []));
return [{json:{source,metadata,plan,versions:{before:String(unwrapResponse(versionReply).version ?? '')},read_errors:issues,can_read:issues.every(i=>i.severity==='warning') && plan.ranges.length>0}}];`, [x + 360, y]);
    b.link(metadata, plan);
    const canRead = b.condition(`${prefix}.${attempt} Layout readable`, '$json.can_read', [x + 540, y]); b.link(plan, canRead);
    const grid = b.http(`${prefix}.${attempt} Grid values`, `={{ 'https://sheets.googleapis.com/v4/spreadsheets/' + $json.source.spreadsheet_id + '?includeGridData=true&fields=spreadsheetId,sheets(properties(sheetId,title),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue,formattedValue))))&' + $json.plan.ranges.map(r => 'ranges=' + encodeURIComponent(typeof r==='string'?r:r.a1)).join('&') }}`, [x + 730, y]);
    b.link(canRead, grid, 0);
    const after = b.http(`${prefix}.${attempt} Version after`, driveUrl, [x + 910, y]); b.link(grid, after);
    const envelope = b.code(`${prefix}.${attempt} Source envelope`, `
const p=$('${plan}').first().json; const gridReply=$('${grid}').first().json; const afterReply=$input.first().json;
const versions={...p.versions,after:String(unwrapResponse(afterReply).version??'')};
const errors=[...p.read_errors,...responseIssues(gridReply,'${prefix.toLowerCase()}_grid'),...responseIssues(afterReply,'${prefix.toLowerCase()}_version_after')];
if(!versions.before||!versions.after)errors.push(safeIssue('missing_source_version','${prefix} Drive version missing'));
const unstable=versions.before && versions.after && versions.before!==versions.after;
if(unstable && ${attempt}===2) errors.push(safeIssue('source_changed_twice','${prefix} changed during both complete reads'));
// This snapshot will never be applied. Preserve raw evidence in execution
// history, but normalize only the final read rather than 1,000 slots twice.
if(unstable && ${attempt}===1 && !errors.length) return [{json:{needs_retry:true,discarded_for_retry:true,envelope:{contract_version:'luahoa-sheet-sync-v1',source:p.source,mapping:$('1. Request').first().json.mapping,raw:{metadata:p.metadata,grid:unwrapResponse(gridReply),versions},normalized:{customers:[],weekly_progress:[],stage_assessments:[],vh1_enrollments:[],name_pairs:[]},coverage:{complete:false},issues:[]}}}];
let value;
try { value=normalizeSource({source:p.source,mapping:$('1. Request').first().json.mapping,metadata:p.metadata,grid:unwrapResponse(gridReply),versions,covered_ranges:p.plan.ranges,read_errors:errors}); }
catch(error){value={contract_version:'luahoa-sheet-sync-v1',source:p.source,mapping:$('1. Request').first().json.mapping,raw:{metadata:p.metadata,grid:unwrapResponse(gridReply),versions},normalized:{customers:[],weekly_progress:[],stage_assessments:[],vh1_enrollments:[],name_pairs:[]},coverage:{complete:false},issues:[...errors,safeIssue('normalization_error',error)]};}
return [{json:{envelope:value,needs_retry:Boolean(unstable && ${attempt}===1 && !errors.length)}}];`, [x + 1090, y]);
    b.link(after, envelope);
    const failed = b.code(`${prefix}.${attempt} Layout error envelope`, `
const p=$input.first().json;
return [{json:{envelope:{contract_version:'luahoa-sheet-sync-v1',source:p.source,mapping:$('1. Request').first().json.mapping,raw:{metadata:p.metadata,grid:{},versions:p.versions},normalized:{customers:[],weekly_progress:[],stage_assessments:[],vh1_enrollments:[],name_pairs:[]},coverage:{complete:false},issues:p.read_errors},needs_retry:false}}];`, [x + 730, y + 140]);
    b.link(canRead, failed, 1); finals.push({ name: failed, output: 0 });
    if (attempt === 1) {
      const retry = b.condition(`${prefix}. Retry changed source once`, '$json.needs_retry', [x + 1270, y]); b.link(envelope, retry);
      retryFrom = retry;
      finals.push({ name: retry, output: 1 });
    } else {
      b.link(retryFrom, before, 0);
      finals.push({ name: envelope, output: 0 });
    }
  }
  // All success/error terminals unwrap here, retaining one predecessor per Merge input.
  const complete = b.code(`${prefix}. Complete source envelope`, 'return [{json:$input.first().json.envelope}];', [3860, y]);
  for (const final of finals) b.link(final.name, complete, final.output);
  // Merge sees exactly one predecessor for each input; inactive retry/IF branches cannot
  // accidentally be interpreted as three separate required source streams.
  return { start: `${prefix}.1 Version before`, finals: [complete] };
}

function appendNotificationPath(b, entry, config, origin, pos) {
  const [x, y] = pos;
  const call = b.node(`${origin} Notify through shared workflow`, 'executeWorkflow', {
    source: 'database', workflowId: { __rl: true, value: config.notification_workflow_id, mode: 'id' },
    mode: 'each', options: { waitForSubWorkflow: true },
  }, [x, y], { onError: 'continueErrorOutput', alwaysOutputData: true });
  b.link(entry, call);
  const end = b.code(`${origin} Notification failure recorded`, 'return [{json:{status:"notification_unavailable",message:"Business receipt is unchanged; inspect this execution. No recursive email retry."}}];', [x + 220, y + 160]);
  b.link(call, end, 1);
  return { call, end };
}

function appendNotificationDeliveryPath(b, entry, config, origin, pos) {
  const [x, y] = pos;
  const get = b.dt(`${origin} Notification lookup`, 'get', [x, y], {}, [filter('entry_key', "={{ 'notification:' + $json.batch_key }}")]); b.link(entry, get);
  const decide = b.code(`${origin} Notification dedup`, `
const current=$('${entry}').first().json; const rows=$input.all().map(i=>i.json);
const action=notificationDecision(rows,current.batch_key,${JSON.stringify(config)},current.issues);
return [{json:{...current,notification_action:action,...(action==='create'?{...notificationRecord(current.batch_key,current.issues,current.status),report:current}:{})}}];`, [x + 190, y]); b.link(get, decide);
  const needed = b.condition(`${origin} New error mail`, "$json.notification_action==='create'", [x + 380, y]); b.link(decide, needed);
  const insert = b.dt(`${origin} Insert notification`, 'insert', [x + 760, y], mapFields([...MEMORY_KEYS, 'reissue_requested'])); b.link(needed, insert, 0);
  const verifyRows = b.dt(`${origin} Read notification after insert`, 'get', [x + 950, y], {}, [filter('entry_key', `={{ $('${decide}').first().json.entry_key }}`)]); b.link(insert, verifyRows);
  const verify = b.code(`${origin} Single notification guard`, `
const rows=$input.all().map(i=>i.json).filter(r=>r.id!==undefined);
const prepared=$('${decide}').first().json;
if(rows.length!==1 || rows[0].state!=='prepared') return [{json:{can_send:false,reason:'notification_duplicate_or_uncertain'}}];
return [{json:{...rows[0],can_send:true,mail:errorMail(prepared.report)}}];`, [x + 1140, y]); b.link(verifyRows, verify);
  const guard = b.condition(`${origin} Mail claimable`, '$json.can_send', [x + 1330, y]); b.link(verify, guard);
  const claim = b.dt(`${origin} Claim notification`, 'update', [x + 1520, y], { state: 'sending', helper_execution_id: '={{ String($execution.id) }}' },
    [filter('id', '={{ $json.id }}'), filter('state', 'prepared')]); b.link(guard, claim, 0);
  const check = b.code(`${origin} Verify notification claim`, `
const row=$('${verify}').first().json;
const rows=$input.all().map(i=>i.json).filter(r=>r.id!==undefined);
return [{json:{...row,can_send:rows.length===1 && String(rows[0].id)===String(row.id) && rows[0].state==='sending' && String(rows[0].helper_execution_id)===String($execution.id)}}];`, [x + 1710, y]); b.link(claim, check);
  const sendGuard = b.condition(`${origin} Claim verified`, '$json.can_send', [x + 1900, y]); b.link(check, sendGuard);
  const send = b.gmail(`${origin} Send one error email`, [x + 2090, y]); b.link(sendGuard, send, 0);
  const delivered = b.code(`${origin} Classify mail delivery`, `
const result=$input.first().json;
return [{json:{state:!result.error&&Boolean(result.id)?'sent':'delivery_unknown'}}];`, [x + 2190, y]); b.link(send, delivered); b.link(send, delivered, 1);
  const saveDelivery = b.dt(`${origin} Save mail delivery state`, 'update', [x + 2380, y], { state: '={{ $json.state }}' },
    [filter('id', `={{ $('${check}').first().json.id }}`), filter('state', 'sending'), filter('helper_execution_id', '={{ String($execution.id) }}')]); b.link(delivered, saveDelivery);
  const end = b.code(`${origin} Notification failure recorded`, 'return [{json:{status:"notification_unavailable",message:"Business receipt is unchanged; inspect this execution. No recursive email retry."}}];', [x + 2480, y + 260]);
  for (const node of [get, insert, verifyRows, claim, saveDelivery]) b.link(node, end, 1);
  return { end };
}
const MEMORY_KEYS = ['entry_key', 'entry_kind', 'customer_code', 'state', 'helper_execution_id', 'context_json'];

function notificationWorkflow(config, bundle) {
  const b = new Builder('Lua Hoa • Gửi lỗi chung (lean)', config, bundle);
  // Sending errors never trigger another email workflow recursively.
  delete b.workflow.settings.errorWorkflow;
  const trigger = b.node('Receive error report', 'executeWorkflowTrigger', { inputSource: 'passthrough' }, [0, 0]);
  const input = b.code('Notification report input', `
const inputs=$input.all();
if(inputs.length!==1)throw new Error('Each notification receives exactly one report');
const report=inputs[0].json;
if(typeof report.batch_key!=='string'||!report.batch_key)throw new Error('Notification requires a known batch key');
return [{json:{...report,issues:Array.isArray(report.issues)?report.issues:[]}}];`, [190, 0]);
  b.link(trigger, input);
  appendNotificationDeliveryPath(b, input, config, 'Notify', [380, 0]);
  return b.workflow;
}

function mainWorkflow(config, bundle) {
  const b = new Builder('Lua Hoa • Phổ cập + VH1 → Neon (lean)', config, bundle);
  b.sticky('Block 1', '## 1 · Khởi chạy\n23:00 Vietnam + manual preview/apply/recover. Request registered before external read.', [-100, -160], 920, 600);
  b.sticky('Block 2', '## 2 · Đọc nguồn (GET only)\nTwo complete reader branches, max one reread for version instability. Preserve grid formulas/effective values and overflow.', [950, -170], 3200, 1100);
  b.sticky('Block 3', '## 3 · Gom và chuẩn hóa\nOne batch item. Adapter validates source identity; v3 quarantines different codes sharing contacts before apply.', [4180, -170], 500, 650);
  b.sticky('Block 4', '## 4 · Kiểm tra toàn batch\nRead persistent name memory before capture/apply. Any blocking issue stops both sources.', [4700, -170], 700, 700);
  b.sticky('Block 5', '## 5 · Capture / atomic apply / receipts\nParameterized routines only. Retry loads captured payload. Timeout requires receipt reconciliation.', [5430, -170], 1000, 1050);
  b.sticky('Block 6', '## 6 · Báo cáo và đề nghị tên\nNo daily success email. Memory and emails occur only after verified commit. Helper never holds main waiting.', [6480, -170], 3500, 1500);
  const schedule = b.node('23:00 Vietnam', 'scheduleTrigger', { rule: { interval: [{ field: 'cronExpression', expression: '0 23 * * *' }] } }, [0, 0]);
  const manual = b.node('Manual preview / apply / recover', 'manualTrigger', {}, [0, 160]);
  const request = b.code('1. Request', `return [{json:startRequest(${JSON.stringify(config)},$('23:00 Vietnam').isExecuted?'schedule':'manual',$input.first()?.json??{})}];`, [390, 80]); b.link(schedule, request); b.link(manual, request);
  const recover = b.condition('1. Recover existing request', "$json.mode==='recover'", [580, 80]); b.link(request, recover);
  const recoverContext = b.pg('1. Existing receipt and recovery', "SELECT jsonb_build_object('receipt', context -> 'receipt', 'baselines', context -> 'baselines') AS result FROM public.lean_get_sync_context($1::uuid, NULL::text[]) AS context;", '[$json.batch_key]', [780, -60]); b.link(recover, recoverContext, 0);
  const resumePlan = b.code('1. Classify immutable recovery', `
const context=readContext($input.first().json);const receipt=context.receipt??{status:'not_found'};
return [{json:{...receipt,batch_key:$('1. Request').first().json.batch_key,
  can_resume:receipt.status==='running' && receipt.runs?.length===2 && receipt.runs.every(r=>Boolean(r.snapshot_hash)),
  can_read_uncaptured:receipt.status==='running' && receipt.runs?.length===2 && receipt.runs.every(r=>!r.snapshot_hash),context,
  issues:receipt.issues??[]}}];`, [970, -80]); b.link(recoverContext, resumePlan);
  const canResume = b.condition('1. Existing captured request can resume', '$json.can_resume', [1160, -80]); b.link(resumePlan, canResume);
  const canReadRecovery = b.condition('1. Uncaptured recovery can read source', '$json.can_read_uncaptured', [1350, -220]); b.link(canResume, canReadRecovery, 1);
  const recoverMemory = b.dt('1. Recovery reads name memory', 'get', [1350, -80]); b.link(canResume, recoverMemory, 0);
  const memoryRecoveryGuard = b.code('1. Recovery memory guard', `
const receipt=$('1. Classify immutable recovery').first().json;const memory=checkMemoryRows($input.all().map(i=>i.json));
return [{json:{...receipt,can_resume:memory.can_apply,issues:[...(receipt.issues??[]),...memory.issues]}}];`, [1540, -80]); b.link(recoverMemory, memoryRecoveryGuard);
  const recoveryValid = b.condition('1. Recovery memory is valid', '$json.can_resume', [1730, -80]); b.link(memoryRecoveryGuard, recoveryValid);
  const preview = b.condition('1. Preview skips registration', "$json.mode==='preview'", [780, 200]); b.link(recover, preview, 1);
  const previewContext = b.pg('1. Preview read only context', "SELECT jsonb_build_object('baselines', context -> 'baselines', 'pc_enrollments', context -> 'pc_enrollments', 'cohort_identity_valid_observations', context -> 'cohort_identity_valid_observations','contact_customers',context->'contact_customers','contact_identity_valid_observations',context->'contact_identity_valid_observations') AS result FROM public.lean_get_sync_context(NULL::uuid, NULL::text[]) AS context;", '[]', [970, 240]); b.link(preview, previewContext, 0);
  const register = b.pg('1. Register source pair', 'SELECT public.lean_register_sync_batch($1::uuid, $2::jsonb) AS result;', '[$json.batch_key, JSON.stringify($json.mapping)]', [970, 420]); b.link(preview, register, 1);
  const registered = b.condition('1. Registered running receipt', "$json.result?.status==='running'", [1160, 420]); b.link(register, registered);
  const getContext = b.pg('1. Read registered context', "SELECT jsonb_build_object('baselines', context -> 'baselines','pc_enrollments',context->'pc_enrollments','cohort_identity_valid_observations',context->'cohort_identity_valid_observations','contact_customers',context->'contact_customers','contact_identity_valid_observations',context->'contact_identity_valid_observations','contact_identity_candidates',context->'contact_identity_candidates') AS result FROM public.lean_get_sync_context($1::uuid, NULL::text[]) AS context;", "[$('1. Request').first().json.batch_key]", [1350, 420]); b.link(registered, getContext, 0);
  const setup = b.code('2. Source context', 'return [{json:{...$("1. Request").first().json,context:$input.first().json.context??readContext($input.first().json)}}];', [970, 80]); b.link(getContext, setup); b.link(previewContext, setup); b.link(canReadRecovery, setup, 0);
  const pc = sourceBranch(b, 0, 0); const vh1 = sourceBranch(b, 1, 520); b.link(setup, pc.start); b.link(setup, vh1.start);
  const merge = b.node('3. Merge source envelopes', 'merge', { mode: 'append', numberInputs: 2 }, [4180, 160]);
  for (const n of pc.finals) b.link(n, merge, 0, 0); for (const n of vh1.finals) b.link(n, merge, 0, 1);
  const wrap = b.code('3. One batch envelope', 'return [{json:{...$("2. Source context").first().json,envelopes:$input.all().map(i=>i.json)}}];', [4380, 160]); b.link(merge, wrap);
  // Preview reads decision memory too; every write remains behind the preview guard.
  const skipMemory = b.condition('4. Preview no memory writes', 'false', [4730, 160]); b.link(wrap, skipMemory);
  const memory = b.dt('4. Read name memory Return All', 'get', [4910, 280]); b.link(skipMemory, memory, 1);
  const normalize = b.code('4. Normalize and validate batch', `
const batch=$('3. One batch envelope').first().json;
let memoryRows=[]; let extraIssues=[];
try{memoryRows=activeReviewMemory($('4. Read name memory Return All').all().map(i=>i.json),batch.mapping);const checked=checkMemoryRows(memoryRows);memoryRows=checked.rows;extraIssues=checked.issues;}catch(error){extraIssues=[safeIssue('memory_unavailable',error)];}
const baseline=batch.context?.baselines?.slot_bindings??[];
let result;try{result=assembleBatch(batch.envelopes,{...batch.context,baseline_bindings:baseline,memory_rows:memoryRows});}catch(error){result={envelopes:batch.envelopes,issues:[safeIssue('batch_normalization_error',error)],can_apply:false,normalized:{}};}
result.issues=[...(result.issues??[]),...extraIssues];
result.can_apply=result.issues.every(i=>i.severity==='warning');
return [{json:prepareCaptureInput({...batch,...result,memory_rows:memoryRows})}];`, [5110, 160]); b.link(skipMemory, normalize, 0); b.link(memory, normalize);
  const memoryError = b.code('4. Memory unavailable blocks batch', 'const batch=$("3. One batch envelope").first().json;return [{json:prepareCaptureInput({...batch,issues:[safeIssue("memory_unavailable",$input.first().json)],can_apply:false,memory_rows:[]})}];', [5110, 420]); b.link(memory, memoryError, 1);
  const previewEnd = b.code('4. Preview result — no side effects', 'const b=$input.first().json;return [{json:{mode:"preview",batch_key:b.batch_key,can_apply:b.can_apply,issues:b.issues,counts:{customers:new Set((b.normalized?.customers??[]).map(r=>r.customer_code)).size,weekly_progress:b.normalized?.weekly_progress?.length??0},envelopes:b.envelopes,notice:"No sync run registered, no business/Data Table/email writes."}}];', [5500, -20]);
  const noWrite = b.condition('4. Preview final gate', "$json.mode==='preview'", [5310, 160]); b.link(normalize, noWrite); b.link(noWrite, previewEnd, 0);
  const capture = b.pg('5. Capture immutable envelopes', 'SELECT public.lean_capture_sync_batch($1::uuid, $2::jsonb) AS result;', '$json.capture_parameters', [5510, 160]); b.link(noWrite, capture, 1); b.link(memoryError, noWrite);
  const valid = b.condition('5. Batch has no blocking issues', "$('4. Normalize and validate batch').isExecuted && $('4. Normalize and validate batch').first().json.can_apply===true", [5710, 160]); b.link(capture, valid);
  const apply = b.pg('5. Atomic apply captured batch', 'SELECT public.lean_apply_sync_batch($1::uuid) AS result;', "[$('1. Request').first().json.batch_key]", [5910, 160]); b.link(valid, apply, 0); b.link(recoveryValid, apply, 0);
  const fail = b.pg('5. Fail uncommitted batch', 'SELECT public.lean_fail_sync_batch($1::uuid, $2::jsonb) AS result;', "[$('1. Request').first().json.batch_key,JSON.stringify($('4. Normalize and validate batch').isExecuted?$('4. Normalize and validate batch').first().json.issues:[{code:'memory_unavailable',severity:'blocking',message:'Name memory cannot be read'}])]", [5910, 380]); b.link(valid, fail, 1);
  const receiptRecovery = b.pg('5. Reconcile after database error', "SELECT jsonb_build_object('receipt', context -> 'receipt') AS result FROM public.lean_get_sync_context($1::uuid, NULL::text[]) AS context;", "[$('1. Request').first().json.batch_key]", [5710, 600]);
  for (const n of [capture, apply, fail, register, getContext]) b.link(n, receiptRecovery, 1);
  const recovered = b.code('5. Recovered receipt classification', `
const ctx=readContext($input.first().json);const receipt=ctx.receipt??{status:'not_found'};
return [{json:{...receipt,batch_key:$('1. Request').first().json.batch_key,issues:[...(receipt.issues??[]),...(['running','not_found'].includes(receipt.status)?[safeIssue('database_operation_failed','Receipt is not terminal; safe failure/recovery required')]:[])],can_fail:receipt.status==='running'}}];`, [5910, 600]); b.link(receiptRecovery, recovered);
  const shouldFail = b.condition('5. Receipt still running', '$json.can_fail', [6110, 600]); b.link(recovered, shouldFail);
  const failRecovered = b.pg('5. Fail only confirmed running receipt', 'SELECT public.lean_fail_sync_batch($1::uuid, $2::jsonb) AS result;', '[$json.batch_key,JSON.stringify($json.issues)]', [6300, 740]); b.link(shouldFail, failRecovered, 0);
  const unknown = b.code('5. Commit status unknown', 'return [{json:{batch_key:$("1. Request").first().json.batch_key,status:"unknown",issues:[safeIssue("receipt_unavailable","Cannot establish commit status. Do not claim rollback or blindly reapply.")]}}];', [6110, 940]); b.link(receiptRecovery, unknown, 1); b.link(failRecovered, unknown, 1);
  const report = b.code('6. Receipt report', `
const r=$input.first().json;const result=r.result??r;
return [{json:{...result,batch_key:$('1. Request').first().json.batch_key,mode:$('1. Request').first().json.mode,execution_id:String($execution.id),issues:result.issues??[],committed:['succeeded','no_change'].includes(result.status)}}];`, [6500, 160]);
  for (const n of [apply, fail, failRecovered, unknown]) b.link(n, report); b.link(shouldFail, report, 1); b.link(registered, report, 1); b.link(canReadRecovery, report, 1); b.link(recoveryValid, report, 1);
  const committed = b.condition('6. Business receipt committed', '$json.committed', [6700, 160]); b.link(report, committed);
  const reportContext = b.pg('6. Read latest review context', "SELECT jsonb_build_object('name_candidates',context->'name_candidates','latest_name_pairs',context->'latest_name_pairs','cohort_identity_candidates',context->'cohort_identity_candidates','latest_cohort_groups',context->'latest_cohort_groups','cohort_identity_valid_observations',context->'cohort_identity_valid_observations','contact_customers',context->'contact_customers','contact_identity_valid_observations',context->'contact_identity_valid_observations','contact_identity_candidates',context->'contact_identity_candidates','customers',COALESCE((SELECT jsonb_agg(jsonb_build_object('customer_code',customer->'customer_code','full_name',customer->'full_name')) FROM jsonb_array_elements(context->'customers') AS customer),'[]'::jsonb)) AS result FROM public.lean_get_sync_context(NULL::uuid,NULL::text[]) AS context;", '[]', [6800, 0]); b.link(committed, reportContext, 0);
  const afterMemory = b.dt('6. Read memory after commit', 'get', [6900, 160]); b.link(reportContext, afterMemory);
  const plan = b.code('6. Plan canonical review inserts', `
const report=$('6. Receipt report').first().json;const context=readContext($('6. Read latest review context').first().json);
const candidates=context.name_candidates??report.name_candidates??report.receipt?.name_candidates??[];
const config=${JSON.stringify(config)};
let plan;try{const rows=activeReviewMemory($input.all().map(i=>i.json),config.mapping);plan=planReviewRows(candidates,rows,config,report.batch_key,context.latest_name_pairs??[],context.customers??[]);const identity=planCohortIdentityRows(context,rows,config,report.batch_key);const contact=planContactIdentityRows(context,rows,config,report.batch_key);plan={...plan,issues:[...plan.issues,...identity.issues,...contact.issues],inserts:[...plan.inserts,...identity.inserts,...contact.inserts],dispatch:[...plan.dispatch,...identity.dispatch,...contact.dispatch]};}catch(error){plan={issues:[safeIssue('review_plan_error',error)],inserts:[],dispatch:[]};}
return [{json:{...report,...plan,review_memory_valid:plan.issues.length===0,has_inserts:plan.inserts.length>0}}];`, [7100, 160]); b.link(afterMemory, plan);
  const reviewValid = b.condition('6. Canonical review memory valid', '$json.review_memory_valid', [7200, -30]); b.link(plan, reviewValid);
  const needInsert = b.condition('6. New memory rows', '$json.has_inserts', [7300, 160]); b.link(reviewValid, needInsert, 0);
  const emit = b.code('6. Emit new canonical rows', 'return $input.first().json.inserts.map(json=>({json}));', [7500, 100]); b.link(needInsert, emit, 0);
  const insert = b.dt('6. Insert canonical memory rows', 'insert', [7700, 100], mapFields([...MEMORY_KEYS, 'reissue_requested'])); b.link(emit, insert);
  const collapse = b.code('6. Collapse memory inserts', 'return [{json:$("6. Receipt report").first().json}];', [7900, 100]); b.link(insert, collapse);
  const afterInsert = b.dt('6. Recheck memory Return All', 'get', [8100, 160]); b.link(collapse, afterInsert); b.link(needInsert, afterInsert, 1);
  const tasks = b.code('6. Review recovery tasks', `
const context=readContext($('6. Read latest review context').first().json);
const config=${JSON.stringify(config)};
const result=pendingReviewTasks(activeReviewMemory($input.all().map(i=>i.json),config.mapping),context.latest_name_pairs??[],context);
if(result.issues.length) return [{json:{__review_error:true,issues:result.issues}}];
return result.tasks.map(row=>({json:{...row,config}}));`, [8300, 160]); b.link(afterInsert, tasks);
  const tasksValid = b.condition('6. Recovery task memory valid', '$json.__review_error!==true', [8350, 280]); b.link(tasks, tasksValid);
  const obsolete = b.condition('6. Source pair or attempt superseded', '$json.obsolete', [8400, -40]); b.link(tasksValid, obsolete, 0);
  const stale = b.dt('6. Mark obsolete proposal stale', 'update', [8600, -140], { state: 'stale' }, [filter('id', '={{ $json.id }}'), filter('state', '={{ $json.state }}')]); b.link(obsolete, stale, 0);
  const hasExecution = b.condition('6. Existing helper execution', "Boolean($json.helper_execution_id) && !['approved_pending_apply','identity_approved_pending_validation','identity_rejected_pending_validation','contact_approved_pending_validation','contact_rejected_pending_validation'].includes($json.state)", [8500, 160]); b.link(obsolete, hasExecution, 1);
  const execution = b.http('6. Query helper execution state', "={{ $json.config.n8n_base_url + '/api/v1/executions/' + encodeURIComponent($json.helper_execution_id) + '?includeData=false' }}", [8700, 40], 'n8n'); b.link(hasExecution, execution, 0);
  const decideExisting = b.code('6. Never resend uncertain approval', `return $input.all().map((item,index)=>{const row=$('6. Existing helper execution').itemMatching(index).json;return {json:helperDispatchDecision(row,item.json,responseIssues(item.json,'execution_lookup').length>0)}});`, [8900, 40]); b.link(execution, decideExisting);
  const decideNew = b.code('6. New or approved pending helper', 'return $input.all().map(i=>({json:helperDispatchDecision(i.json,null)}));', [8700, 260]); b.link(hasExecution, decideNew, 1);
  const dispatchGate = b.condition('6. Dispatch permitted', "($json.action==='apply' || ($json.action==='dispatch' && $json.row.config.emails_enabled))", [9100, 160]); b.link(decideExisting, dispatchGate); b.link(decideNew, dispatchGate);
  const dispatchBody = b.code('6. Helper row input', 'return $input.all().map(i=>({json:{...i.json.row,recovery_action:i.json.action}}));', [9300, 160]); b.link(dispatchGate, dispatchBody, 0);
  // Pace child starts instead of retrying an ambiguous Gmail send. Each child
  // still claims its own persisted row and main never waits for a human reply.
  const mailQueue = b.node('6. Pace review dispatch', 'splitInBatches', { batchSize: 1, options: {} }, [9450, 160]); b.link(dispatchBody, mailQueue);
  const dispatch = b.node('6. Dispatch each proposal independently', 'executeWorkflow', { source: 'database', workflowId: { __rl: true, value: config.name_review_workflow_id, mode: 'id' }, mode: 'each', options: { waitForSubWorkflow: false } }, [9650, 160], { onError: 'continueErrorOutput', alwaysOutputData: true }); b.link(mailQueue, dispatch, 1);
  const mailPause = b.node('6. Space review email starts', 'wait', { resume: 'timeInterval', amount: 2, unit: 'seconds' }, [9850, 160]);
  b.link(dispatch, mailPause); b.link(dispatch, mailPause, 1); b.link(mailPause, mailQueue);
  const operational = b.code('6. Report post commit operational error', 'const value=$input.first().json;return [{json:{...$("6. Receipt report").first().json,issues:[...($("6. Receipt report").first().json.issues??[]),...(Array.isArray(value.issues)?value.issues:[safeIssue("reporting_error",value)])],notice:"Business receipt remains unchanged."}}];', [7100, 500]);
  for (const n of [reportContext, afterMemory, insert, afterInsert, dispatch, stale]) b.link(n, operational, 1);
  b.link(reviewValid, operational, 1); b.link(tasksValid, operational, 1);
  const notification = appendNotificationPath(b, report, config, '6.', [6500, 1060]);
  b.link(operational, notification.call);
  // Read-only preflight failure is explicit too. It has no registered run and no mail side effect.
  const preflightError = b.code('1. Read context failure', 'return [{json:{status:"preflight_failed",issues:[safeIssue("context_unavailable",$input.first().json)],notice:"No business apply occurred; inspect credentials and migrations."}}];', [1160, 680]); b.link(previewContext, preflightError, 1); b.link(recoverContext, preflightError, 1);
  b.link(recoverMemory, preflightError, 1);
  return arrangeMainCanvas(b.workflow);
}

function reviewWorkflow(config, bundle) {
  const b = new Builder('Lua Hoa • Duyệt tên customer (lean)', config, bundle, -1);
  const trigger = b.node('Receive one proposal', 'executeWorkflowTrigger', { inputSource: 'passthrough' }, [0, 0]);
  const start = b.code('Review input guard', `
const inputs=$input.all();if(inputs.length!==1)throw new Error('Each proposal must run in its own helper execution');
const row=inputs[0].json;const config=${JSON.stringify(config)};
if(!config.readiness_verified)throw new Error('Preflight not accepted');
if(!row.id || !['proposal','cohort_identity_proposal','contact_identity_proposal'].includes(row.entry_kind))throw new Error('Expected a persisted proposal row');
return [{json:{...row,config,proposal:JSON.parse(row.context_json||'{}')}}];`, [190, 0]); b.link(trigger, start);
  const enabled = b.condition('Helper application enabled', '$json.config.apply_enabled===true', [285, 0]); b.link(start, enabled);
  const disabled = b.code('Name application disabled — preserve decision', `
const value=$input.first().json;
return [{json:{status:'name_apply_disabled',row_id:value.row_id??value.id,
  state:value.expected_state??value.state,proposal_key:value.proposal?.proposal_key??null,
  notice:'No name mutation, new claim or email. A persisted approval remains pending for recovery after apply is enabled.'}}];`, [570, -180]); b.link(enabled, disabled, 1);
  const recovery = b.condition('Already approved pending apply', "['approved_pending_apply','identity_approved_pending_validation','identity_rejected_pending_validation','contact_approved_pending_validation','contact_rejected_pending_validation'].includes($json.state)", [380, 0]); b.link(enabled, recovery, 0);
  const fresh = b.dt('Read proposal current row', 'get', [570, 160], {}, [filter('id', '={{ $json.id }}')]); b.link(recovery, fresh, 1);
  const claimPlan = b.code('Prepare atomic conditional claim', `
const rows=$input.all().map(i=>i.json).filter(r=>r.id!==undefined);if(rows.length!==1)throw new Error('Proposal row missing or duplicate');
const claim=helperClaim(rows[0],$execution.id,${JSON.stringify(config)});
return [{json:{...rows[0],claim,can_claim:claim.can_claim}}];`, [760, 160]); b.link(fresh, claimPlan);
  const canClaim = b.condition('Proposal is unsent and claimable', '$json.can_claim', [950, 160]); b.link(claimPlan, canClaim);
  const claim = b.dt('Claim proposal by ID and state', 'update', [1140, 160], { state: 'dispatching', helper_execution_id: '={{ String($execution.id) }}' },
    [filter('id', '={{ $json.id }}'), filter('state', 'created'), filter('helper_execution_id', '')]); b.link(canClaim, claim, 0);
  const claimVerify = b.code('Verify one row claimed by this helper', `
const planned=$('Prepare atomic conditional claim').first().json;
const claimed=verifyClaimRows($input.all().map(i=>i.json),planned.id,$execution.id);
return [{json:{...planned,claimed,mail:reviewMail(planned.claim.proposal,planned.entry_kind)}}];`, [1330, 160]); b.link(claim, claimVerify);
  const claimed = b.condition('Claim verified before Gmail', '$json.claimed', [1520, 160]); b.link(claimVerify, claimed);
  // Claim retains execution ID before the sending call; recovery queries waiting execution state.
  const send = b.gmail('Send name approval and wait', [1710, 160], true); b.link(claimed, send, 0);
  const decision = b.code('Persist received approval decision', `
const original=$('Verify one row claimed by this helper').first().json;
const decision=approvalDecision($input.first().json);
const prefix=original.entry_kind==='contact_identity_proposal'?'contact':original.entry_kind==='cohort_identity_proposal'?'identity':null;
return [{json:{...original,decision,decision_issue:decision==='unknown'?safeIssue('approval_response_unknown',$input.first().json.error??'No valid approval response'):null,decision_state:decision==='approve'?(prefix?prefix+'_approved_pending_validation':'approved_pending_apply'):decision==='reject'?(prefix?prefix+'_rejected_pending_validation':'rejected'):'delivery_unknown'}}];`, [1900, 160]); b.link(send, decision);
  const saveDecision = b.dt('Save decision before SQL apply', 'update', [2090, 160], { state: '={{ $json.decision_state }}' },
    [filter('id', '={{ $json.id }}'), filter('state', 'dispatching'), filter('helper_execution_id', '={{ String($execution.id) }}')]); b.link(decision, saveDecision);
  const stored = b.code('Verify persisted decision belongs to attempt', `
const decision=$('Persist received approval decision').first().json;
const rows=$input.all().map(i=>i.json).filter(r=>r.id!==undefined);
return [{json:{...decision,stored:rows.length===1&&String(rows[0].id)===String(decision.id)&&rows[0].state===decision.decision_state}}];`, [2280, 160]); b.link(saveDecision, stored);
  const approve = b.condition('Approved decision persisted', "$json.stored && ($json.decision==='approve' || ['cohort_identity_proposal','contact_identity_proposal'].includes($json.entry_kind) && $json.decision==='reject')", [2470, 160]); b.link(stored, approve);
  const proposal = b.code('Name decision SQL payload', `
const input=$input.first().json;const p=input.claim?.proposal??input.proposal??JSON.parse(input.context_json||'{}');
const identity=['cohort_identity_proposal','contact_identity_proposal'].includes(input.entry_kind);
return [{json:{row_id:input.id,identity,review_kind:input.entry_kind,proposal:{...p,decision:identity&&(input.decision==='reject'||['identity_rejected_pending_validation','contact_rejected_pending_validation'].includes(input.state))?'reject':'approve'},expected_state:identity?(input.decision_state??input.state):'approved_pending_apply'}}];`, [2660, 0]); b.link(approve, proposal, 0); b.link(recovery, proposal, 0);
  // A resumed Gmail callback may enter after the initial guard. Persist its
  // approval first, but keep it pending when this helper's apply flag is disabled.
  const applyEnabled = b.condition('Name mutation enabled after decision', '$json.identity || '+String((config.name_apply_enabled ?? config.apply_enabled) === true), [2760, 0]); b.link(proposal, applyEnabled);
  b.link(applyEnabled, disabled, 1);
  const apply = b.pg('Apply guarded name decision', "SELECT CASE $2::text WHEN 'contact_identity_proposal' THEN public.lean_validate_contact_identity_decision($1::jsonb) WHEN 'cohort_identity_proposal' THEN public.lean_validate_cohort_identity_decision($1::jsonb) WHEN 'proposal' THEN public.lean_apply_name_decision($1::jsonb) ELSE jsonb_build_object('status','stale','reason','unsupported_review_kind') END AS result;", '[JSON.stringify($json.proposal),$json.review_kind]', [2850, 0]); b.link(applyEnabled, apply, 0);
  const getContext = b.pg('Verify customer name after decision', 'SELECT public.lean_get_sync_context(NULL::uuid, $1::text[]) AS result;', "[[$('Name decision SQL payload').first().json.proposal.customer_code]]", [3040, 0]); b.link(apply, getContext);
  const verified = b.code('Classify applied name or stale proposal', `
const original=$('Name decision SQL payload').first().json;const result=$('Apply guarded name decision').first().json.result;
const context=readContext($input.first().json);
const state=original.identity?(['approved','rejected','stale'].includes(result.status)?result.status:original.expected_state):nameDecisionState(result);
return [{json:{row_id:original.row_id,state:state==='applied'&&!nameApplyVerified(result,context,original.proposal)?'approved_pending_apply':state,result}}];`, [3230, 0]); b.link(getContext, verified);
  const finish = b.dt('Save verified name result by row ID', 'update', [3420, 0], { state: '={{ $json.state }}' },
    [filter('id', '={{ $json.row_id }}'), filter('state', "={{ $('Name decision SQL payload').first().json.expected_state }}")]); b.link(verified, finish);
  const sentUnknown = b.dt('Mark approval delivery unknown', 'update', [1900, 380], { state: 'delivery_unknown' },
    [filter('id', `={{ $('Verify one row claimed by this helper').first().json.id }}`), filter('state', 'dispatching'), filter('helper_execution_id', '={{ String($execution.id) }}')]); b.link(send, sentUnknown, 1);
  const failure = b.code('Helper failure remains recoverable', 'const value=$input.first().json;const batchKey=$("Review input guard").first().json.proposal.batch_key;const report=typeof value.stored==="boolean" && value.decision?persistedDecisionReport(value,batchKey,$execution.id):value;return [{json:{...report,batch_key:batchKey,status:report.status??"helper_requires_reconciliation",issues:Array.isArray(report.issues)?report.issues:[safeIssue("name_helper_error",report)],execution_id:String($execution.id),notice:"No automatic re-send; inspect stored proposal and execution. Approved decisions remain pending until receipt/name verified."}}];', [3610, 400]);
  for (const n of [fresh, claim, saveDecision, apply, getContext, finish, sentUnknown]) b.link(n, failure, 1);
  b.link(approve, failure, 1); // Unstored decisions report explicitly; a stored rejection is normal.
  appendNotificationPath(b, failure, config, 'Helper error', [3800, 400]);
  return b.workflow;
}

function errorWorkflow(config, bundle) {
  const b = new Builder('Lua Hoa • Lỗi unexpected (lean)', { ...config, error_workflow_id: undefined }, bundle);
  delete b.workflow.settings.errorWorkflow;
  const trigger = b.node('Unexpected automatic execution error', 'errorTrigger', {}, [0, 0]);
  const execution = b.http('Read failed execution batch identity', `={{ ${JSON.stringify(config.n8n_base_url)} + '/api/v1/executions/' + encodeURIComponent($json.execution?.id??'') + '?includeData=true' }}`, [190, 0], 'n8n'); b.link(trigger, execution);
  const prepare = b.code('Unexpected error context', `
const e=$('Unexpected automatic execution error').first().json;const config=${JSON.stringify(config)};
const execution=unwrapResponse($input.first().json);
const data=execution.data?.resultData?.runData??execution.data?.data?.resultData?.runData??{};
const request=data['1. Request']?.[0]?.data?.main?.[0]?.[0]?.json;
const helper=data['Review input guard']?.[0]?.data?.main?.[0]?.[0]?.json;
const batchKey=request?.batch_key??helper?.proposal?.batch_key;
const executionId=String(e.execution?.id??'unknown');
return [{json:{batch_key:batchKey??null,status:'unknown',execution_id:executionId,
issues:[safeIssue('unexpected_workflow_error',e.execution?.error?.message??e.trigger?.error?.message??'Inspect failed execution')],can_notify:Boolean(batchKey),config}}];`, [380, 0]); b.link(execution, prepare);
  const known = b.condition('Failed execution batch is known', '$json.can_notify', [570, 0]); b.link(prepare, known);
  b.code('Unknown batch requires manual inspection', 'return [{json:{...$input.first().json,notice:"Unable to deduplicate to a batch: no guessed business failure or blind email retry."}}];', [760, 220]); b.link(known, 'Unknown batch requires manual inspection', 1);
  // The handler never marks an arbitrary receipt failed: Error Trigger can lack the batch UUID.
  appendNotificationPath(b, known, config, 'Unexpected', [950, 0]);
  return b.workflow;
}

export async function buildWorkflows(configOverrides = {}) {
  const config = { ...DEFAULT_CONFIG, ...configOverrides, mapping: { ...DEFAULT_CONFIG.mapping, ...(configOverrides.mapping ?? {}) } };
  if (!['oAuth2Api', 'googleOAuth2Api'].includes(config.google_credential_type)) throw new Error('Unsupported Google read credential type');
  const runtime = stripExports(await fs.readFile(path.join(ROOT, 'src/sync/runtime-code.mjs'), 'utf8'));
  const contact = stripExports(await fs.readFile(path.join(ROOT, 'src/sync/contact-identity.mjs'), 'utf8'));
  const adapter = stripExports((await fs.readFile(path.join(ROOT, 'src/sync/adapter.mjs'), 'utf8'))
    .replace(/^import \{ resolveContactIdentity \} from '\.\/contact-identity\.mjs';\r?\n/m, ''));
  return { main: mainWorkflow(config, { runtime, adapter, contact }), nameReview: reviewWorkflow(config, { runtime }),
    error: errorWorkflow(config, { runtime }), notification: notificationWorkflow(config, { runtime }) };
}

export async function writeWorkflows(configOverrides = {}) {
  const workflows = await buildWorkflows(configOverrides);
  await fs.mkdir(path.join(ROOT, 'n8n/generated'), { recursive: true });
  for (const [key, workflow] of Object.entries(workflows)) {
    const suffix = ({ main: 'main', nameReview: 'name-review', error: 'error', notification: 'notification' })[key];
    await fs.writeFile(path.join(ROOT, `n8n/generated/luahoa-lean-${suffix}.inactive.json`), `${JSON.stringify(workflow, null, 2)}\n`, 'utf8');
  }
  return Object.fromEntries(Object.entries(workflows).map(([key, value]) => [key, { nodes: value.nodes.length, active: value.active }]));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = process.argv[2];
  const config = configPath ? JSON.parse(await fs.readFile(configPath, 'utf8')) : {};
  process.stdout.write(`${JSON.stringify(await writeWorkflows(config))}\n`);
}
