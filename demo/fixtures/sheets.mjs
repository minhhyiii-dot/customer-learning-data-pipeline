import { createSyncConfig } from '../../src/sync/config.mjs';
import { sourceReadPlan } from '../../src/sync/adapter.mjs';

export const EMPLOYEE_ID = 'e1100000-0000-4000-8000-000000000001';

export function literal(value) {
  if (value === null || value === undefined || value === '') return {};
  const kind = typeof value === 'number' ? 'numberValue' : typeof value === 'boolean' ? 'boolValue' : 'stringValue';
  return { userEnteredValue: { [kind]: value }, effectiveValue: { [kind]: value }, formattedValue: String(value) };
}

export function formula(value, expression = '=LOOKUP(...)') {
  return { ...literal(value), userEnteredValue: { formulaValue: expression } };
}

export function errorCell(type = 'REF', message = 'Broken lookup') {
  return { userEnteredValue: { formulaValue: '=broken()' },
    effectiveValue: { errorValue: { type, message } }, formattedValue: `#${type}!` };
}

export function put(input, title, row, column, value) {
  const sheet = input.grid.sheets.find(sheet => sheet.properties.title === title);
  const block = sheet.data[0];
  while (block.rowData.length < row) block.rowData.push({ values: [] });
  const cells = block.rowData[row - 1].values;
  while (cells.length <= column) cells.push({});
  cells[column] = value && typeof value === 'object' ? value : literal(value);
  return input;
}

export function get(input, title, row, column) {
  return input.grid.sheets.find(sheet => sheet.properties.title === title).data[0].rowData[row - 1]?.values[column] ?? {};
}

export function swapRows(input, title, rowA, rowB) {
  const rows = input.grid.sheets.find(sheet => sheet.properties.title === title).data[0].rowData;
  [rows[rowA - 1], rows[rowB - 1]] = [rows[rowB - 1], rows[rowA - 1]];
}

function makeInput(source, mapping, sheets) {
  const metadata = { spreadsheetId: source.spreadsheet_id, sheets: sheets.map(properties => ({ properties })) };
  const grid = { spreadsheetId: source.spreadsheet_id,
    sheets: sheets.map(properties => ({ properties: { ...properties }, data: [{ startRow: 0, startColumn: 0, rowData: [] }] })) };
  return { source, mapping, metadata, grid, versions: { before: '41', after: '41' },
    covered_ranges: sourceReadPlan(metadata, source).ranges };
}

function property(title, sheetId, rows = 1100, columns = 27) {
  return { title, sheetId, sheetType: 'GRID', gridProperties: { rowCount: rows, columnCount: columns } };
}

export function fixtures({ employeeAliases = { 'mentor minh': EMPLOYEE_ID }, pcOwnerColumn = 10 } = {}) {
  const config = createSyncConfig(undefined, employeeAliases);
  config.mapping.version = 'pc-vh1-v2'; // Existing fixtures retain the captured v2 policy.
  // Existing regression fixtures model the historical owner-in-K layout.
  config.mapping.pc_owner_column_index = pcOwnerColumn;
  const pc = makeInput(config.mapping.sources[0], config.mapping,
    [property('K21', 21), property('K22', 22), property('📊 Theo dõi tuyển sinh', 10)]);
  const pcHeaders = ['STT', 'Mã khách', 'Họ và tên', 'SĐT', 'Email', 'Zalo ID', 'Nguồn tham gia', 'Note', 'Đóng tiền', 'Nộp bài kiểm tra', 'Ai quản lý'];
  if (pcOwnerColumn === 11) pcHeaders.splice(8, 0, 'Vào nhóm lớp');
  for (const title of ['K21', 'K22']) {
    for (const [column, header] of pcHeaders.entries()) put(pc, title, 5, column, header);
    put(pc, title, 6, 8, false);
    put(pc, title, 6, 9, false);
    if (pcOwnerColumn === 11) put(pc, title, 6, 10, false);
  }
  const matrixTitle = '📊 TỔNG QUAN & MA TRẬN 4 CHẶNG';
  const vh1 = makeInput(config.mapping.sources[1], config.mapping, [property(matrixTitle, 1),
    property('DANH_SACH_GOC', 2, 1100), ...[1, 2, 3, 4].map(stage => property(`CHANG_${stage}`, stage + 2)),
    property('Bản sao của Trang tính1', 20)]);
  const rosterHeaders = ['STT', 'Mã khách', 'Số TK Chứng Khoán', 'Họ và tên', 'SĐT / Zalo', 'Phân khu', 'Nhóm Zalo', 'Ghi chú khởi đầu', '_slot', 'Cảnh báo', '_entered'];
  for (const [column, header] of rosterHeaders.entries()) put(vh1, 'DANH_SACH_GOC', 16, column, header);
  put(vh1, 'DANH_SACH_GOC', 5, 1, 'Họ và tên nhân sự');
  put(vh1, 'DANH_SACH_GOC', 5, 8, '_staff_slot');
  for (let index = 1; index <= 8; index++) {
    put(vh1, 'DANH_SACH_GOC', index + 5, 8, `ST${String(index).padStart(3, '0')}`);
    put(vh1, matrixTitle, 8, index + 1, `PK${index}`);
  }
  for (let slot = 1; slot <= 1000; slot++) {
    put(vh1, 'DANH_SACH_GOC', slot + 16, 8, `SL${String(slot).padStart(3, '0')}`);
  }
  for (let stage = 1; stage <= 4; stage++) {
    const title = `CHANG_${stage}`;
    const headers = ['STT', 'Mã khách', 'Số TK Chứng Khoán', 'Họ và tên', 'Nhóm Zalo', 'Phân khu', 'Mentor tuần lẻ',
      'Nhiệm vụ chuẩn', 'Trạng thái tuần lẻ', 'Mã CP tuần lẻ', 'Mentor tuần chẵn', 'Nhiệm vụ chuẩn',
      'Trạng thái tuần chẵn', 'Ghi chú tuần chẵn', stage === 4 ? 'Phong cách' : 'Đánh giá chặng',
      stage === 4 ? 'Tốt nghiệp' : '_slot', ...(stage === 4 ? ['_slot'] : [])];
    for (const [column, header] of headers.entries()) put(vh1, title, 6, column, header);
    for (let slot = 1; slot <= 1000; slot++) put(vh1, title, slot + 6, stage === 4 ? 16 : 15, `SL${String(slot).padStart(3, '0')}`);
  }
  return { config, pc, vh1, matrixTitle };
}

export function addPc(input, { row = 6, title = 'K21', code = 'K21001', name = 'Nguyễn Minh',
  phone = '0912345678', zalo = null, owner = null } = {}) {
  for (const [column, value] of [[1, code], [2, name], [3, phone], [5, zalo], [input.mapping.pc_owner_column_index ?? 10, owner]]) put(input, title, row, column, value);
  return input;
}

export function addVh1(input, { slot = 1, code = 'K21001', name = 'Nguyễn Minh', contact = null,
  account = '0001', zone = 'PK1', mentor = null } = {}) {
  const row = slot + 16;
  for (const [column, value] of [[1, code], [2, account], [3, name], [4, contact], [5, zone]]) put(input, 'DANH_SACH_GOC', row, column, value);
  for (let stage = 1; stage <= 4; stage++) {
    const stageRow = slot + 6;
    for (const [column, value] of [[1, code], [2, account], [3, name], [5, zone], [6, mentor], [10, mentor]]) {
      put(input, `CHANG_${stage}`, stageRow, column, value === null ? {} : formula(value));
    }
  }
  if (mentor) {
    const matrix = input.metadata.sheets.find(sheet => sheet.properties.title.includes('MA TRẬN')).properties.title;
    for (let week = 1; week <= 8; week++) put(input, matrix, week + 8, Number(zone.slice(2)) + 1, mentor);
  }
  return input;
}
