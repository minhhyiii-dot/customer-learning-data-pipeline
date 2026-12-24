import { resolveContactIdentity } from './contact-identity.mjs';
/**
 * Pure Google GridData -> approved lean sync contract.
 * No IO, dates, hashes, DB calls, guessed identity, or source mutations.
 * Bundle for n8n by removing `export` declarations; no imports/dependencies.
 */
const ADAPTER_CONTRACT_VERSION = 'luahoa-sheet-sync-v1';
const ADAPTER_MAPPING_VERSION = 'pc-vh1-v3';
const ADAPTER_SLOT_COUNT = 1000;
const ADAPTER_STYLES = ['Cổ tức Phòng thủ', 'Tăng trưởng & Giá trị', 'Lướt sóng Kỷ luật', 'ETF VN30'];
const ADAPTER_RESULTS = { 'đạt': 'passed', 'chưa đạt': 'not_passed', 'cần hỗ trợ': 'needs_support' };
const ADAPTER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeLabel(value) {
  return String(value ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('vi');
}

export function normalizeCustomerCode(value) {
  return String(value ?? '').trim().toUpperCase();
}

function headerKey(value) {
  return normalizeLabel(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/[^a-z0-9_]/g, '');
}

function nullable(value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.trim() ? text : null;
}

function colName(column) {
  let value = column + 1;
  let out = '';
  while (value > 0) { out = String.fromCharCode(65 + ((value - 1) % 26)) + out; value = Math.floor((value - 1) / 26); }
  return out;
}

function sheetProperties(sheet) { return sheet?.properties ?? sheet; }
function sheetList(metadata) { return (metadata?.sheets ?? []).map(sheetProperties); }
function roleForTitle(title) {
  const key = headerKey(title);
  if (key === 'danh_sach_goc' || key === 'danhsachgoc') return 'roster';
  const stage = key.match(/^chang_?([1-4])$/);
  if (stage) return `stage${stage[1]}`;
  if (key.includes('tongquan') && key.includes('matran')) return 'matrix';
  return null;
}

function newIssue(source, severity, code, message, details = {}) {
  return { severity, code, message, source: source?.source_id ?? source?.program_code ?? null,
    tab: null, row: null, customer_code: null, slot: null, field: null, ...details };
}

/** Read whole input-bearing columns, including allocated rows after the 1000-slot buffer. */
export function sourceReadPlan(metadata, source, mapping) {
  const issues = [];
  const roles = [];
  const props = sheetList(metadata);
  if (metadata?.spreadsheetId && metadata.spreadsheetId !== source?.spreadsheet_id) {
    issues.push(newIssue(source, 'blocking', 'WRONG_SPREADSHEET', 'Metadata belongs to a different spreadsheet'));
  }
  for (const property of props) {
    if (property.sheetType && property.sheetType !== 'GRID') continue;
    const title = property.title ?? '';
    const role = source?.program_code === 'PHO_CAP'
      ? (/^K\d+$/i.test(title.trim()) ? 'course' : null) : roleForTitle(title);
    if (!role) continue;
    const wideCourse = role === 'course' && mapping?.pc_two_session_registration === true
      && Number(property.gridProperties?.columnCount) >= 13;
    const columns = wideCourse ? 13 : role === 'course' || role === 'roster' ? 12 : role === 'matrix' ? 11 : 20;
    const rows = role === 'matrix' ? 16 : Number(property.gridProperties?.rowCount ?? 0);
    if (!Number.isInteger(rows) || rows < (role === 'course' ? 6 : role === 'roster' ? 1016 : role === 'matrix' ? 16 : 1006)
      || Number(property.gridProperties?.columnCount ?? 0) < columns) {
      issues.push(newIssue(source, 'blocking', 'GRID_TOO_SMALL', 'Required source region is outside the allocated grid', { tab: title }));
    }
    const escapedTitle = title.replace(/'/g, "''");
    roles.push({ role, title, sheet_id: property.sheetId, rows, columns,
      range: `'${escapedTitle}'!A1:${colName(columns - 1)}${rows}` });
  }
  if (source?.program_code === 'PHO_CAP' && !roles.length) {
    issues.push(newIssue(source, 'blocking', 'NO_COURSE_TABS', 'No Phổ cập Kxxx course tab was found'));
  }
  if (source?.program_code === 'VH1') {
    for (const required of ['roster', 'matrix', 'stage1', 'stage2', 'stage3', 'stage4']) {
      const matching = roles.filter(role => role.role === required);
      if (matching.length !== 1) issues.push(newIssue(source, 'blocking', 'MISSING_OR_DUPLICATE_TAB', `Expected exactly one ${required} tab`));
    }
  }
  if (!['PHO_CAP', 'VH1'].includes(source?.program_code)) {
    issues.push(newIssue(source, 'blocking', 'UNKNOWN_PROGRAM', 'Source program is outside the approved sync scope'));
  }
  return { ranges: roles.map(role => role.range), roles, issues };
}

/** CellData must retain effectiveValue.errorValue; formatted text is used for raw phone/STK. */
export function readCell(cell = {}) {
  const entered = cell.userEnteredValue ?? {};
  const effective = cell.effectiveValue ?? {};
  const error = effective.errorValue ?? null;
  const formula = entered.formulaValue ?? null;
  const scalar = Object.hasOwn(effective, 'stringValue') ? effective.stringValue
    : Object.hasOwn(effective, 'numberValue') ? effective.numberValue
      : Object.hasOwn(effective, 'boolValue') ? effective.boolValue
        : Object.hasOwn(entered, 'stringValue') ? entered.stringValue
          : Object.hasOwn(entered, 'numberValue') ? entered.numberValue
            : Object.hasOwn(entered, 'boolValue') ? entered.boolValue : null;
  // Identity/profile values are read as displayed text; no recovered/padded digits.
  const text = cell.formattedValue !== undefined ? String(cell.formattedValue)
    : scalar === null ? '' : String(scalar);
  return { raw: cell, text, scalar, formula, error, present: nullable(text) !== null || !!error };
}

function indexGrid(grid, source, issues) {
  const result = new Map();
  for (const sheet of grid?.sheets ?? []) {
    const property = sheetProperties(sheet);
    const map = new Map();
    for (const block of sheet.data ?? []) {
      const startRow = block.startRow ?? 0;
      const startColumn = block.startColumn ?? 0;
      for (const [rowOffset, row] of (block.rowData ?? []).entries()) {
        for (const [columnOffset, cell] of (row.values ?? []).entries()) {
          const key = `${startRow + rowOffset + 1}:${startColumn + columnOffset}`;
          if (map.has(key) && JSON.stringify(map.get(key)) !== JSON.stringify(cell)) {
            issues.push(newIssue(source, 'blocking', 'CONFLICTING_GRID_BLOCKS', 'Overlapping grid responses disagree',
              { tab: property.title, row: startRow + rowOffset + 1, field: colName(startColumn + columnOffset) }));
          }
          map.set(key, cell);
        }
      }
    }
    if (result.has(property.sheetId)) {
      issues.push(newIssue(source, 'blocking', 'DUPLICATE_GRID_SHEET', 'Duplicate sheet response must not be chosen implicitly', { tab: property.title }));
    }
    result.set(property.sheetId, { properties: property, data: map });
  }
  return result;
}

function issueAt(state, code, message, role, row, column, details = {}, severity = 'blocking') {
  state.issues.push(newIssue(state.source, severity, code, message,
    { tab: role.title, row, field: colName(column), ...details }));
}

function cellAt(state, role, row, column, checkError = true) {
  const value = readCell(state.index.get(role.sheet_id)?.data.get(`${row}:${column}`));
  if (checkError && value.error) issueAt(state, 'CELL_ERROR', value.error.message ?? value.error.type ?? 'Google cell error', role, row, column);
  return value;
}

function textAt(state, role, row, column, details = {}) {
  const cell = cellAt(state, role, row, column);
  if (cell.error) return null;
  if (typeof cell.scalar === 'boolean') {
    issueAt(state, 'INVALID_FIELD_TYPE', 'Boolean value is not valid in this text field', role, row, column, details);
    return null;
  }
  return nullable(cell.text);
}

function profileEntered(state, role, row, columns) {
  return columns.some(column => {
    const cell = cellAt(state, role, row, column, false);
    const note = state.internalNotes.find(item => item.source_id === state.source.source_id
      && item.sheet_id === role.sheet_id && item.row === row && item.field === colName(column));
    if (note && !cell.error && !cell.formula && typeof cell.scalar !== 'boolean'
      && cell.text === note.expected_text && ![1, 2, 3, 4, 5].some(identityColumn =>
        cellAt(state, role, row, identityColumn, false).present)) return false;
    // FALSE checkboxes and unused blank lookup formulas are not students.
    return !!cell.error || (typeof cell.scalar === 'boolean' ? cell.scalar === true : cell.present);
  });
}

function assertHeaders(state, role, row, rules) {
  for (const [column, expression] of rules) {
    const text = cellAt(state, role, row, column).text;
    if (!expression.test(headerKey(text))) issueAt(state, 'HEADER_MISMATCH', `Unexpected header ${JSON.stringify(text)}`, role, row, column);
  }
}

function readCode(state, role, row, column, details = {}) {
  const cell = cellAt(state, role, row, column);
  const code = normalizeCustomerCode(cell.text);
  if (!code || cell.error) {
    issueAt(state, 'MISSING_CUSTOMER_CODE', 'Customer data has no usable customer code', role, row, column, details);
    return null;
  }
  if (typeof cell.scalar === 'boolean') {
    issueAt(state, 'INVALID_CODE_TYPE', 'Customer code must be text', role, row, column, details);
    return null;
  }
  // Customer codes may be formulas under the approved team operating policy.
  // Read the displayed result; formula errors and duplicate codes still block.
  return code;
}

function readSlot(state, role, row, column, kind = 'customer') {
  const cell = cellAt(state, role, row, column);
  const slot = String(cell.text ?? '').trim().toUpperCase();
  const pattern = kind === 'customer' ? /^SL(\d{3,4})$/ : /^ST(\d{3})$/;
  const match = slot.match(pattern);
  const maximum = kind === 'customer' ? state.slotCount : 8;
  if (!match || Number(match[1]) < 1 || Number(match[1]) > maximum || cell.formula || cell.error
    || typeof cell.scalar === 'boolean') {
    issueAt(state, 'INVALID_SLOT', 'Technical slot must be a fixed literal within its configured buffer', role, row, column, { slot: slot || null });
    return null;
  }
  const expected = `${kind === 'customer' ? 'SL' : 'ST'}${String(Number(match[1])).padStart(3, '0')}`;
  if (slot !== expected) {
    issueAt(state, 'INVALID_SLOT', 'Technical slot has an unexpected representation', role, row, column, { slot });
    return null;
  }
  return slot;
}

function rememberUnique(state, seen, value, code, role, row, column, details) {
  if (!value) return;
  if (seen.has(value)) issueAt(state, code, `Duplicate ${value}; first observed at row ${seen.get(value).row}`, role, row, column, details);
  else seen.set(value, { role, row });
}

function staffAliases(state, role) {
  assertHeaders(state, role, 5, [[1, /hoten|hovaten|tennhansu/], [8, /^_?staff_?slot$/]]);
  const seen = new Map();
  for (let row = 6; row <= 13; row++) {
    const slot = readSlot(state, role, row, 8, 'staff');
    rememberUnique(state, seen, slot, 'DUPLICATE_STAFF_SLOT', role, row, 8, { slot });
    const name = textAt(state, role, row, 1);
    const sourceLabel = textAt(state, role, row, 0);
    const display = textAt(state, role, row, 4);
    const confirmed = [name, slot, sourceLabel, display].map(label => state.aliases[normalizeLabel(label)]).find(Boolean);
    if (!name) continue;
    if (!confirmed || !ADAPTER_UUID.test(confirmed)) {
      issueAt(state, 'UNKNOWN_EMPLOYEE', 'Source staff must match a manually confirmed employee alias', role, row, 1, { slot });
      continue;
    }
    for (const label of [name, slot, sourceLabel, display].filter(Boolean)) {
      const key = normalizeLabel(label);
      if (state.aliases[key] && state.aliases[key] !== confirmed) {
        issueAt(state, 'AMBIGUOUS_EMPLOYEE_ALIAS', 'Staff labels resolve to different employees', role, row, 1, { slot });
      } else state.aliases[key] = confirmed;
    }
  }
}

function employeeAt(state, role, row, column, details) {
  const label = textAt(state, role, row, column, details);
  if (!label) return null;
  const id = state.aliases[normalizeLabel(label)];
  if (!id || !ADAPTER_UUID.test(id)) {
    issueAt(state, 'UNKNOWN_EMPLOYEE', `Unconfirmed staff label ${JSON.stringify(label)}`, role, row, column, details);
    return null;
  }
  return id;
}

function resultAt(state, role, row, column, allowSupport, details) {
  const label = textAt(state, role, row, column, details);
  if (!label) return null;
  const result = ADAPTER_RESULTS[normalizeLabel(label)];
  if (!result || (!allowSupport && result === 'needs_support')) {
    issueAt(state, 'INVALID_RESULT', `Unsupported assessment label ${JSON.stringify(label)}`, role, row, column, details);
    return null;
  }
  return result;
}

function styleAt(state, role, row, details) {
  const value = textAt(state, role, row, 14, details);
  if (!value || normalizeLabel(value) === 'chưa chọn') return null;
  const style = ADAPTER_STYLES.find(style => normalizeLabel(style) === normalizeLabel(value));
  if (!style) issueAt(state, 'INVALID_STYLE', `Unsupported style ${JSON.stringify(value)}`, role, row, 14, details);
  return style ?? null;
}

function readPhocap(state) {
  const codes = new Map();
  // Missing configuration is the immutable, pre-column-insertion K layout.
  const legacyOwnerColumn = state.mapping?.pc_owner_column_index === 11 ? 11 : 10;
  const readsRegistration = state.mapping?.pc_two_session_registration === true;
  for (const role of state.plan.roles) {
    assertHeaders(state, role, 5, [[1, /makhach|makh/], [2, /hovaten|hoten/], [3, /sdt|sodienthoai/],
      [4, /email/], [5, /zalo/], [6, /nguon/], [7, /note|ghichu/]]);
    let ownerColumn = legacyOwnerColumn;
    let registrationColumn;
    if (readsRegistration) {
      const headers = Array.from({ length: role.columns - 8 }, (_, index) => {
        const column = index + 8;
        return { column, key: headerKey(cellAt(state, role, 5, column).text) };
      });
      const owners = headers.filter(({ key }) => /quanly|phutrach/.test(key));
      const registrations = headers.filter(({ key }) => /^dangk[iy](hoc)?2buoi$/.test(key));
      if (owners.length !== 1 || registrations.length > 1) {
        issueAt(state, 'HEADER_MISMATCH', 'Expected one owner header and at most one two-session registration header', role, 5, 8);
        continue;
      }
      ownerColumn = owners[0].column;
      registrationColumn = registrations[0]?.column;
    } else {
      assertHeaders(state, role, 5, [[ownerColumn, /quanly|phutrach/]]);
    }
    const lastInputColumn = Math.max(10, ownerColumn, registrationColumn ?? 0);
    const inputColumns = Array.from({ length: lastInputColumn }, (_, index) => index + 1);
    for (let row = 6; row <= role.rows; row++) {
      if (!profileEntered(state, role, row, inputColumns)) continue;
      const codeCell = cellAt(state, role, row, 1, false);
      if (state.mapping.version === 'pc-vh1-v3' && !normalizeCustomerCode(codeCell.text) && !codeCell.error) {
        issueAt(state, 'MISSING_CUSTOMER_CODE', 'Thiếu mã khách: bỏ riêng dòng Phổ cập; các khách hợp lệ vẫn đồng bộ.',
          role, row, 1, { row_skipped: true }, 'warning');
        continue;
      }
      const customer_code = readCode(state, role, row, 1);
      const details = { customer_code };
      const full_name = textAt(state, role, row, 2, details);
      const phone_raw = textAt(state, role, row, 3, details);
      const email = textAt(state, role, row, 4, details);
      const zalo_ref_raw = textAt(state, role, row, 5, details);
      const acquisition_source_raw = textAt(state, role, row, 6, details);
      const notes_raw = textAt(state, role, row, 7, details);
      const owner_employee_id = employeeAt(state, role, row, ownerColumn, details);
      let registered_for_two_sessions = null;
      if (registrationColumn !== undefined) {
        const registration = cellAt(state, role, row, registrationColumn);
        if (typeof registration.scalar === 'boolean') registered_for_two_sessions = registration.scalar;
        else if (registration.present && !registration.error) {
          issueAt(state, 'INVALID_FIELD_TYPE', 'Two-session registration must be a checkbox or blank', role, row, registrationColumn, details);
        }
      }
      if (!full_name && !phone_raw && !email && !zalo_ref_raw) {
        issueAt(state, 'INCOMPLETE_CUSTOMER', 'Customer needs a name or actual contact; code, owner, notes and source alone are incomplete', role, row, 1, details);
      }
      const uniqueCode = ['pc-vh1-v2', 'pc-vh1-v3'].includes(state.mapping.version) && customer_code
        ? `${BigInt(role.title.trim().slice(1))}:${customer_code}` : customer_code;
      rememberUnique(state, codes, uniqueCode, 'DUPLICATE_CUSTOMER_CODE', role, row, 1, details);
      if (customer_code) state.normalized.customers.push({ customer_code, full_name, phone_raw, email, zalo_ref_raw,
        account_ref_raw: null, acquisition_source_raw, notes_raw, contact_raw: null,
        cohort_code: role.title.trim().toUpperCase(), slot: null, owner_employee_id,
        ...(readsRegistration ? { registered_for_two_sessions } : {}),
        ...(['pc-vh1-v2', 'pc-vh1-v3'].includes(state.mapping.version) ? { source_sheet_id: role.sheet_id, source_row: row } : {}) });
    }
  }
}

function checkOverflow(state, role, first, inputColumns) {
  for (let row = first; row <= role.rows; row++) {
    // Input-bearing data, not STT/templates/derived formulas, identifies overflow.
    if (profileEntered(state, role, row, inputColumns)) {
      issueAt(state, 'BUFFER_OVERFLOW', 'Source contains customer/learning data outside the 1000-slot buffer', role, row, inputColumns[0]);
    }
  }
}

function readVh1(state) {
  const rosterRole = state.plan.roles.find(role => role.role === 'roster');
  if (!rosterRole || !state.index.has(rosterRole.sheet_id)) return;
  staffAliases(state, rosterRole);
  assertHeaders(state, rosterRole, 16, [[1, /makhach|makh/], [2, /sotk|stk|taikhoan/], [3, /hoten|hovaten/],
    [4, /sdt|zalo|lienhe/], [5, /phankhu/], [7, /ghichu/], [8, /^_?slot$/]]);
  const roster = new Map();
  const codes = new Map();
  for (let row = 17; row < 17 + state.slotCount; row++) {
    const slot = readSlot(state, rosterRole, row, 8);
    rememberUnique(state, roster, slot, 'DUPLICATE_SLOT', rosterRole, row, 8, { slot });
    const occupied = profileEntered(state, rosterRole, row, [1, 2, 3, 4, 5, 7]);
    if (!occupied) continue;
    const codeCell = cellAt(state, rosterRole, row, 1, false);
    if (!normalizeCustomerCode(codeCell.text) && !codeCell.error) {
      issueAt(state, 'MISSING_CUSTOMER_CODE',
        'Thiếu mã khách: bỏ qua dòng VH1 và dữ liệu bốn chặng của slot này; các khách hợp lệ vẫn đồng bộ',
        rosterRole, row, 1, { slot, row_skipped: true }, 'warning');
      if (slot && roster.get(slot)?.row === row) roster.set(slot, { role: rosterRole, row, skipped: true });
      continue;
    }
    const customer_code = readCode(state, rosterRole, row, 1, { slot });
    const details = { customer_code, slot };
    const account_ref_raw = textAt(state, rosterRole, row, 2, details);
    const full_name = textAt(state, rosterRole, row, 3, details);
    const contact_raw = textAt(state, rosterRole, row, 4, details);
    const notes_raw = textAt(state, rosterRole, row, 7, details);
    const zoneLabel = textAt(state, rosterRole, row, 5, details);
    const zone_code = zoneLabel ? normalizeCustomerCode(zoneLabel) : null;
    if (zone_code && !/^PK[1-8]$/.test(zone_code)) issueAt(state, 'INVALID_ZONE', 'Zone must be PK1–PK8', rosterRole, row, 5, details);
    if (!zone_code) issueAt(state, 'MISSING_ZONE', 'Customer has no current zone; mentor assignments remain unknown', rosterRole, row, 5, details, 'warning');
    if (!full_name && !contact_raw) issueAt(state, 'INCOMPLETE_CUSTOMER', 'Customer requires a name or raw contact', rosterRole, row, 1, details);
    rememberUnique(state, codes, customer_code, 'DUPLICATE_CUSTOMER_CODE', rosterRole, row, 1, details);
    if (customer_code) {
      const customer = { customer_code, full_name, phone_raw: null, email: null, zalo_ref_raw: null,
        account_ref_raw, acquisition_source_raw: null, notes_raw, contact_raw, cohort_code: null, slot,
        owner_employee_id: null };
      state.normalized.customers.push(customer);
      state.normalized.vh1_enrollments.push({ customer_code, slot, zone_code, owner_employee_id: null,
        investment_style: null, graduation_result: null });
      if (slot && roster.get(slot)?.row === row) roster.set(slot, { role: rosterRole, row, customer });
    }
  }
  checkOverflow(state, rosterRole, 17 + state.slotCount, [1, 2, 3, 4, 5, 7]);
  const matrixRole = state.plan.roles.find(role => role.role === 'matrix');
  const matrix = new Map();
  if (matrixRole && state.index.has(matrixRole.sheet_id)) {
    for (let zone = 1; zone <= 8; zone++) {
      const actual = normalizeCustomerCode(cellAt(state, matrixRole, 8, zone + 1).text);
      if (actual !== `PK${zone}`) issueAt(state, 'MATRIX_HEADER_MISMATCH', 'Matrix key must match PK1–PK8 exactly', matrixRole, 8, zone + 1);
      for (let week = 1; week <= 8; week++) matrix.set(`${week}:PK${zone}`,
        employeeAt(state, matrixRole, week + 8, zone + 1, {}));
    }
  }
  for (let stage = 1; stage <= 4; stage++) {
    const role = state.plan.roles.find(role => role.role === `stage${stage}`);
    if (!role || !state.index.has(role.sheet_id)) continue;
    const slotColumn = stage === 4 ? 16 : 15;
    assertHeaders(state, role, 6, [[1, /makhach|makh/], [2, /sotk|stk|taikhoan/], [3, /hoten|hovaten/],
      [5, /phankhu/], [slotColumn, /^_?slot$/]]);
    const seen = new Map();
    for (let row = 7; row < 7 + state.slotCount; row++) {
      const slot = readSlot(state, role, row, slotColumn);
      rememberUnique(state, seen, slot, 'DUPLICATE_SLOT', role, row, slotColumn, { slot });
      // Do not turn learning data on a skipped, unidentified roster row into
      // an orphan error, a different customer, or a NULL update to old results.
      if (slot && roster.get(slot)?.skipped === true) continue;
      const bound = slot ? roster.get(slot)?.customer : null;
      const learningColumns = stage === 4 ? [8, 9, 12, 13, 14, 15] : [8, 9, 12, 13, 14];
      const learningEntered = profileEntered(state, role, row, learningColumns);
      const codeCell = cellAt(state, role, row, 1);
      // Observe lookup errors even for spare slots; never replace them with blanks.
      for (const column of [2, 3, 4, 5, 6, 10]) cellAt(state, role, row, column);
      const visibleCode = normalizeCustomerCode(codeCell.text);
      if (!bound) {
        if (learningEntered || visibleCode) issueAt(state, 'ORPHAN_STAGE_ROW', 'Stage data has no occupied roster customer at this slot', role, row, 1,
          { slot, customer_code: visibleCode || null });
        continue;
      }
      const details = { slot, customer_code: bound.customer_code };
      if (visibleCode !== bound.customer_code || codeCell.error) {
        issueAt(state, 'STAGE_CODE_MISMATCH', 'Displayed stage code differs from the customer bound to this slot', role, row, 1, details);
      }
      const stageAccount = nullable(cellAt(state, role, row, 2).text);
      const stageName = nullable(cellAt(state, role, row, 3).text);
      if ((stageAccount ?? '').trim() !== (bound.account_ref_raw ?? '').trim()) {
        issueAt(state, 'STAGE_PROFILE_MISMATCH', 'Displayed stage STK differs from the roster bound to this slot', role, row, 2, details);
      }
      if (normalizeLabel(stageName) !== normalizeLabel(bound.full_name)) {
        issueAt(state, 'STAGE_PROFILE_MISMATCH', 'Displayed stage name differs from the roster bound to this slot', role, row, 3, details);
      }
      const stageZone = normalizeCustomerCode(cellAt(state, role, row, 5).text) || null;
      const enrollment = state.normalized.vh1_enrollments.find(item => item.customer_code === bound.customer_code);
      if (stageZone !== enrollment?.zone_code) issueAt(state, 'STAGE_ZONE_MISMATCH', 'Displayed stage zone differs from roster', role, row, 5, details);
      for (const [week, resultColumn, mentorColumn, noteColumn, odd] of [
        [stage * 2 - 1, 8, 6, 9, true], [stage * 2, 12, 10, 13, false],
      ]) {
        const mentor_employee_id = employeeAt(state, role, row, mentorColumn, details);
        const expectedMentor = matrix.get(`${week}:${enrollment?.zone_code}`);
        if (enrollment?.zone_code && matrixRole && mentor_employee_id !== expectedMentor) {
          issueAt(state, 'MENTOR_MATRIX_MISMATCH', 'Displayed mentor differs from current week/zone matrix', role, row, mentorColumn, details);
        }
        if (!enrollment?.zone_code && mentor_employee_id) {
          issueAt(state, 'MENTOR_WITHOUT_ZONE', 'Mentor displayed for a customer without a zone', role, row, mentorColumn, details);
        }
        const note = textAt(state, role, row, noteColumn, details);
        state.normalized.weekly_progress.push({ customer_code: bound.customer_code, slot, week_number: week,
          result_code: resultAt(state, role, row, resultColumn, true, details), mentor_employee_id,
          trade_note_raw: odd ? note : null, care_note_raw: odd ? null : note });
      }
      if (stage < 4) state.normalized.stage_assessments.push({ customer_code: bound.customer_code, slot,
        stage_number: stage, result_code: resultAt(state, role, row, 14, false, details) });
      else if (enrollment) {
        enrollment.investment_style = styleAt(state, role, row, details);
        enrollment.graduation_result = resultAt(state, role, row, 15, false, details);
      }
    }
    checkOverflow(state, role, 7 + state.slotCount, [1, 2, 3, 8, 9, 12, 13, 14, ...(stage === 4 ? [15] : [])]);
  }
}

export function normalizeSource(input) {
  const { source, mapping, metadata, grid, versions = {}, covered_ranges = [], read_errors = [] } = input ?? {};
  const plan = sourceReadPlan(metadata, source, mapping);
  const issues = [...plan.issues];
  if (!['pc-vh1-v1', 'pc-vh1-v2', ADAPTER_MAPPING_VERSION].includes(mapping?.version) || !Array.isArray(mapping?.sources)
    || ![10, 11].includes(mapping?.pc_owner_column_index ?? 10)
    || (mapping?.pc_two_session_registration === true && mapping?.version !== ADAPTER_MAPPING_VERSION)
    || !mapping.sources.some(candidate => candidate.source_id === source?.source_id
      && candidate.spreadsheet_id === source?.spreadsheet_id && candidate.program_code === source?.program_code
      && candidate.layout_version === source?.layout_version)) {
    issues.push(newIssue(source, 'blocking', 'MAPPING_MISMATCH', 'Source registry/mapping does not match the captured source'));
  }
  if (!source?.source_id || !source?.spreadsheet_id || !source?.layout_version) {
    issues.push(newIssue(source, 'blocking', 'SOURCE_CONFIGURATION_MISSING', 'Source needs real registry ID, spreadsheet ID, and layout version'));
  }
  if (grid?.spreadsheetId && grid.spreadsheetId !== source?.spreadsheet_id) {
    issues.push(newIssue(source, 'blocking', 'WRONG_SPREADSHEET', 'Grid belongs to a different spreadsheet'));
  }
  for (const failure of read_errors) issues.push(newIssue(source, 'blocking', 'SOURCE_READ_ERROR', String(failure?.message ?? failure)));
  const missing_ranges = plan.ranges.filter(range => !covered_ranges.includes(range));
  if (missing_ranges.length) issues.push(newIssue(source, 'blocking', 'INCOMPLETE_COVERAGE', 'Required source ranges were not all successfully read', { ranges: missing_ranges }));
  if (!versions.before || !versions.after || String(versions.before) !== String(versions.after)) {
    issues.push(newIssue(source, 'blocking', 'UNSTABLE_SOURCE_VERSION', 'Source version must be observed and remain equal across the read'));
  }
  const normalized = { customers: [], weekly_progress: [], stage_assessments: [], vh1_enrollments: [], name_pairs: [] };
  const aliases = {};
  for (const [label, id] of Object.entries(mapping?.employee_aliases ?? {})) {
    const key = normalizeLabel(label);
    if (!key || !ADAPTER_UUID.test(String(id)) || (aliases[key] && aliases[key] !== id)) {
      issues.push(newIssue(source, 'blocking', 'INVALID_EMPLOYEE_ALIAS_CONFIG', 'Employee aliases must resolve unambiguously to confirmed UUIDs'));
    } else aliases[key] = id;
  }
  const index = indexGrid(grid, source, issues);
  for (const role of plan.roles) if (!index.has(role.sheet_id)) {
    issues.push(newIssue(source, 'blocking', 'MISSING_GRID_TAB', 'Required tab was not present in the grid response', { tab: role.title }));
  }
  const notes = mapping?.internal_note_cells ?? [];
  const internalNotes = [];
  const noteKeys = new Set();
  if (!Array.isArray(notes)) issues.push(newIssue(source, 'blocking', 'INVALID_INTERNAL_NOTE_CONFIG', 'Internal note exclusions must be an array'));
  else for (const note of notes) {
    const key = `${note?.source_id}:${note?.sheet_id}:${note?.row}:${note?.field}`;
    if (!mapping?.sources?.some(item => item.source_id === note?.source_id && item.program_code === 'PHO_CAP')
      || !Number.isInteger(note?.sheet_id) || note.sheet_id < 0 || !Number.isInteger(note?.row) || note.row < 6
      || !['G', 'H', 'J'].includes(note?.field) || typeof note?.expected_text !== 'string'
      || !note.expected_text.trim() || noteKeys.has(key)) {
      issues.push(newIssue(source, 'blocking', 'INVALID_INTERNAL_NOTE_CONFIG', 'Only explicit, unique Phocap note cells may be excluded'));
    } else { noteKeys.add(key); internalNotes.push(note); }
  }
  const state = { source, mapping, plan, issues, normalized, aliases, index, internalNotes, slotCount: ADAPTER_SLOT_COUNT };
  if (source?.program_code === 'PHO_CAP') readPhocap(state);
  else if (source?.program_code === 'VH1') readVh1(state);
  if (mapping?.version === 'pc-vh1-v3') normalized.contact_source_rows = normalized.customers.map(row => ({
    customer_code: row.customer_code, full_name: row.full_name, phone_raw: row.phone_raw, email: row.email,
    source_id: source.source_id, spreadsheet_id: source.spreadsheet_id,
    source_sheet_id: row.source_sheet_id ?? plan.roles.find(r => r.role === 'roster')?.sheet_id ?? null,
    source_row: row.source_row ?? (row.slot ? Number(row.slot.slice(2)) + 16 : null), cohort_code: row.cohort_code,
  }));
  return { contract_version: ADAPTER_CONTRACT_VERSION, source, mapping,
    raw: { metadata: metadata ?? null, grid: grid ?? null, versions }, normalized,
    coverage: { complete: !missing_ranges.length && !read_errors.length && plan.issues.length === 0
      && plan.roles.every(role => index.has(role.sheet_id)) && !!versions.before && String(versions.before) === String(versions.after),
      required_ranges: plan.ranges, covered_ranges: [...covered_ranges], missing_ranges }, issues };
}

export function cohortIdentityGroup(rows) {
  return rows.map(row => ({ sheet_id: row.source_sheet_id, cohort_code: row.cohort_code,
    name_key: normalizeLabel(row.full_name) || null }))
    .sort((a, b) => (a.cohort_code < b.cohort_code ? -1 : a.cohort_code > b.cohort_code ? 1 : 0) || a.sheet_id - b.sheet_id);
}

export function sameCohortIdentity(left, right) {
  return stableJson(left) === stableJson(right);
}

export function resolvePhocapCohorts(envelopes, context = {}) {
  const pc = envelopes.find(envelope => envelope.source?.program_code === 'PHO_CAP');
  if (!pc || !['pc-vh1-v2', 'pc-vh1-v3'].includes(pc.mapping?.version)) return envelopes;
  const groups = new Map();
  const sourceRows = pc.normalized.pc_cohort_groups
    ? pc.normalized.pc_cohort_groups.flatMap(group => group.rows) : pc.normalized.customers;
  for (const row of sourceRows) {
    const rows = groups.get(row.customer_code) ?? []; rows.push(row); groups.set(row.customer_code, rows);
  }
  const codeOnly = pc.mapping.customer_identity_policy === 'code_only';
  const decisions = (codeOnly ? [] : context.memory_rows ?? []).filter(row => row.entry_kind === 'cohort_identity_proposal' && row.state === 'approved')
    .map(row => ({ ...JSON.parse(row.context_json || '{}'), memory_row_id: row.id }));
  const validObservations = context.cohort_identity_valid_observations ?? [];
  const registered = new Map((context.pc_enrollments ?? []).map(row => [row.customer_code, row]));
  const generatedIssues = new Set(['COHORT_IDENTITY_REVIEW_REQUIRED', 'PC_COHORT_ROW_MISSING', 'PC_CUSTOMER_ROW_MISSING']);
  const customers = [], observations = [], skipped = [], used = [], issues = pc.issues.filter(issue => !generatedIssues.has(issue.code));
  const withheld = [];
  for (const [customer_code, rows] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const ordered = [...rows].sort((a, b) => {
      const left = BigInt(a.cohort_code.slice(1)), right = BigInt(b.cohort_code.slice(1));
      return left === right ? a.source_sheet_id - b.source_sheet_id : left > right ? -1 : 1;
    });
    const identity_group = cohortIdentityGroup(rows);
    const needsReview = rows.length > 1 && (rows.some(row => !normalizeLabel(row.full_name)) ||
      new Set(rows.map(row => normalizeLabel(row.full_name))).size > 1);
    const approval = !codeOnly && needsReview ? decisions.find(decision => decision.customer_code === customer_code &&
      sameCohortIdentity(decision.identity_group, identity_group) && validObservations.some(observation =>
        observation.customer_code === customer_code && observation.observed_run_id === decision.observed_run_id)) : null;
    observations.push({ customer_code, rows: ordered, identity_group, needs_review: needsReview });
    const previous = registered.get(customer_code);
    if (previous?.cohort_code && /^K\d+$/i.test(previous.cohort_code) &&
      BigInt(previous.cohort_code.slice(1)) > BigInt(ordered[0].cohort_code.slice(1))) {
      withheld.push(customer_code);
      issues.push(newIssue(pc.source, 'warning', 'PC_COHORT_ROW_MISSING',
        'Dòng khóa lớn nhất đã lưu biến mất: giữ cohort/hồ sơ Phổ cập, không lấy khóa nhỏ hơn ghi đè.',
        { customer_code, tab: previous.cohort_code }));
      continue;
    }
    if (!codeOnly && needsReview && !approval) {
      skipped.push(customer_code);
      issues.push(newIssue(pc.source, 'warning', 'COHORT_IDENTITY_REVIEW_REQUIRED',
        'Cùng mã ở nhiều khóa nhưng tên khác/thiếu: giữ DB và bỏ riêng khách trong lúc chờ xác nhận.',
        { customer_code, row_skipped: true, tab: ordered[0].cohort_code }));
      continue;
    }
    if (approval) used.push(approval);
    const customer = { ...ordered[0], cohort_notes: ordered.filter(row => nullable(row.notes_raw) !== null)
      .map(row => ({ cohort_code: row.cohort_code, notes_raw: row.notes_raw })) };
    for (const field of ['full_name', 'phone_raw', 'email', 'zalo_ref_raw', 'acquisition_source_raw', 'owner_employee_id']) {
      customer[field] = ordered.find(row => nullable(row[field]) !== null)?.[field] ?? null;
    }
    customers.push(customer);
  }
  if (pc.coverage.complete) for (const [customer_code, previous] of registered) {
    if (!groups.has(customer_code)) issues.push(newIssue(pc.source, 'warning', 'PC_CUSTOMER_ROW_MISSING',
      'Khách đã đồng bộ không còn trong nguồn Phổ cập: giữ dữ liệu DB, cần đối soát.',
      { customer_code, tab: previous.cohort_code ?? null }));
  }
  const excluded = new Set(skipped);
  return envelopes.map(envelope => {
    const normalized = { ...envelope.normalized, skipped_customer_codes: [...skipped] };
    if (envelope === pc) Object.assign(normalized, { customers, pc_cohort_groups: observations,
      cohort_identity_decisions: used, withheld_pc_codes: withheld });
    else for (const field of ['customers', 'weekly_progress', 'stage_assessments', 'vh1_enrollments', 'name_pairs']) {
      normalized[field] = (normalized[field] ?? []).filter(row => !excluded.has(row.customer_code));
    }
    const resolvedIssues = envelope === pc ? issues.filter(issue => !(issue.code === 'INCOMPLETE_CUSTOMER' &&
      (groups.get(issue.customer_code)?.length ?? 0) > 1 && (excluded.has(issue.customer_code) ||
        customers.some(customer => customer.customer_code === issue.customer_code &&
          ['full_name','phone_raw','email','zalo_ref_raw'].some(field => nullable(customer[field]) !== null))))) : [...envelope.issues];
    return { ...envelope, normalized, issues: resolvedIssues };
  });
}

export function assembleBatch(envelopes, context = {}) {
  envelopes = resolvePhocapCohorts(envelopes, context);
  envelopes = resolveContactIdentity(envelopes, context);
  const issues = envelopes.flatMap(envelope => envelope.issues ?? []);
  const normalized = { customers: [], weekly_progress: [], stage_assessments: [], vh1_enrollments: [], name_pairs: [] };
  for (const program of ['PHO_CAP', 'VH1']) {
    const matches = envelopes.filter(envelope => envelope.source?.program_code === program);
    if (matches.length !== 1) issues.push(newIssue(null, 'blocking', 'MISSING_OR_DUPLICATE_SOURCE', `Expected exactly one ${program} envelope`));
  }
  const mappingStrings = new Set(envelopes.map(envelope => stableJson(envelope.mapping)));
  if (mappingStrings.size !== 1) issues.push(newIssue(null, 'blocking', 'BATCH_MAPPING_MISMATCH', 'Both source envelopes must use the same mapping snapshot'));
  const pc = new Map();
  const vh1 = new Map();
  for (const envelope of envelopes) {
    if (envelope.contract_version !== ADAPTER_CONTRACT_VERSION || envelope.coverage?.complete !== true) {
      issues.push(newIssue(envelope.source, 'blocking', 'INVALID_ENVELOPE', 'Envelope contract/coverage is not complete'));
    }
    for (const field of Object.keys(normalized).filter(field => field !== 'name_pairs')) {
      normalized[field].push(...(envelope.normalized?.[field] ?? []));
    }
    const customers = envelope.normalized?.customers ?? [];
    const target = envelope.source?.program_code === 'PHO_CAP' ? pc : vh1;
    for (const customer of customers) target.set(customer.customer_code, customer);
  }
  for (const [customer_code, customer] of pc) {
    const peer = vh1.get(customer_code);
    if (!peer) continue;
    const pair = { customer_code, pc_name: customer.full_name, vh1_name: peer.full_name };
    normalized.name_pairs.push(pair);
    if (customer.full_name && peer.full_name && normalizeLabel(customer.full_name) !== normalizeLabel(peer.full_name)) {
      issues.push(newIssue(null, 'warning', 'NAME_REVIEW_REQUIRED', 'Names differ; keep the DB name pending review', { customer_code }));
    }
  }
  // Keep one-sided names too: callback validation must detect disappearance, not just conflicts.
  for (const [customer_code, customer] of pc) if (!vh1.has(customer_code)) normalized.name_pairs.push({ customer_code, pc_name: customer.full_name, vh1_name: null });
  for (const [customer_code, customer] of vh1) if (!pc.has(customer_code)) normalized.name_pairs.push({ customer_code, pc_name: null, vh1_name: customer.full_name });
  const baselineBindings = context.baseline_bindings ?? context.baselines?.slot_bindings ?? [];
  const baselineSources = new Map();
  if (baselineBindings.length) for (const envelope of envelopes) {
    const sourceId = envelope.source?.source_id;
    if (Number.isNaN(sourceId) || baselineSources.has(sourceId)) continue;
    const bySlot = new Map();
    const byCustomerCode = new Map();
    for (const customer of envelope.normalized?.customers ?? []) {
      // Preserve Array.find's first match on invalid duplicate inputs, including its NaN non-match.
      if (!Number.isNaN(customer.slot) && !bySlot.has(customer.slot)) bySlot.set(customer.slot, customer);
      if (!Number.isNaN(customer.customer_code) && !byCustomerCode.has(customer.customer_code)) {
        byCustomerCode.set(customer.customer_code, customer);
      }
    }
    baselineSources.set(sourceId, { envelope, bySlot, byCustomerCode });
  }
  for (const binding of baselineBindings) {
    const indexed = baselineSources.get(binding.source_id);
    if (!indexed) continue;
    const { envelope, bySlot, byCustomerCode } = indexed;
    const current = bySlot.get(binding.slot);
    if (current && current.customer_code !== binding.customer_code) issues.push(newIssue(envelope.source, 'blocking', 'REUSED_SLOT',
      'This source slot was previously bound to a different customer; reconcile manually',
      { slot: binding.slot, customer_code: current.customer_code, previous_customer_code: binding.customer_code }));
    const moved = byCustomerCode.get(binding.customer_code);
    if (moved && moved.slot !== binding.slot) issues.push(newIssue(envelope.source, 'blocking', 'MOVED_CUSTOMER_SLOT',
      'Previously bound customer moved to a different technical slot; reconcile manually',
      { slot: moved.slot, customer_code: moved.customer_code, previous_slot: binding.slot }));
  }
  // Both immutable source snapshots carry the same observed pair union.
  const resultEnvelopes = envelopes.map(envelope => ({ ...envelope,
    normalized: { ...envelope.normalized, name_pairs: normalized.name_pairs } }));
  return { contract_version: ADAPTER_CONTRACT_VERSION, envelopes: resultEnvelopes, normalized, issues,
    can_apply: !issues.some(issue => issue.severity === 'blocking') };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** n8n Code node entrypoint; raw envelopes or already-normalized envelopes are accepted. */
export function normalizeAndValidate(inputs, context = {}, config = {}) {
  const values = Array.isArray(inputs) ? inputs : inputs?.envelopes ?? [];
  const envelopes = values.map(input => input?.contract_version === ADAPTER_CONTRACT_VERSION ? input
    : normalizeSource({ ...input, mapping: input?.mapping ?? config.mapping }));
  return assembleBatch(envelopes, context);
}
