/** Non-secret logical registry defaults; deployed sync_sources rows must match. */
export const CONTRACT_VERSION = 'luahoa-sheet-sync-v1';
export const MAPPING_VERSION = 'pc-vh1-v3';
export const SLOT_COUNT = 1000;
export const SOURCE_DEFAULTS = Object.freeze({
  PHO_CAP: Object.freeze({
    source_id: 'a1100000-0000-4000-8000-000000000001',
    spreadsheet_id: 'DEMO_PHOCAP_SPREADSHEET_ID',
    program_code: 'PHO_CAP',
    layout_version: 'pho-cap-customer-code-v1',
  }),
  VH1: Object.freeze({
    source_id: 'a1100000-0000-4000-8000-000000000002',
    spreadsheet_id: 'DEMO_VH1_SPREADSHEET_ID',
    program_code: 'VH1',
    layout_version: 'master-1000-customer-code-v1',
  }),
});

export function createSyncConfig(registry = Object.values(SOURCE_DEFAULTS), employeeAliases = {}) {
  if (!Array.isArray(registry)) throw new TypeError('Registry must be an array');
  const sources = Object.entries(SOURCE_DEFAULTS).map(([program_code, defaults]) => {
    const matches = registry.filter(row => row.program_code === program_code);
    if (matches.length !== 1) throw new Error(`Expected exactly one ${program_code} source in registry`);
    const row = matches[0];
    if (!row.source_id || !row.spreadsheet_id || !row.layout_version) {
      throw new Error(`Incomplete registry for ${program_code}`);
    }
    // A transferred/copy source is an explicit registry change, never an inferred new ID.
    return { ...defaults, ...row, program_code };
  });
  return {
    contract_version: CONTRACT_VERSION,
    mapping: { version: MAPPING_VERSION, sources, employee_aliases: { ...employeeAliases }, pc_owner_column_index: 11 },
    slot_count: SLOT_COUNT,
    timezone: 'Asia/Ho_Chi_Minh',
    schedule_hour: 23,
    notification_email: 'reviewer@example.test',
  };
}
