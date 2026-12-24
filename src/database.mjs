import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const PROJECT = 'portfolio-demo';
export const BRANCHES = { dev: 'local-demo' };
const migrationFiles = (await readdir(new URL('../database/migrations/', import.meta.url))).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
const allowedMigrations = ['001_init.sql', '002_sync.sql', '003_sync_apply_scope_fix.sql', '004_pc_cohort_resolution.sql', '005_pc_owner_column.sql', '006_contact_identity_guard.sql', '007_contact_whitespace.sql', '008_customer_code_identity.sql', '009_pc_two_session_registration.sql'];
assert(migrationFiles.every(name => allowedMigrations.includes(name)), 'Unreviewed lean migration');
export const MIGRATIONS = await Promise.all(migrationFiles.map(async name => {
  const sql = await readFile(new URL(`../database/migrations/${name}`, import.meta.url), 'utf8');
  return { version: name.slice(0, -4), sql, checksum: createHash('sha256').update(sql).digest('hex') };
}));
assert.equal(MIGRATIONS[0]?.version, '001_init', 'Missing baseline migration');
export const VERSION = MIGRATIONS.at(-1).version;
// Keep the baseline SQL export for existing isolated initialization tests.
export const SQL = MIGRATIONS[0].sql;
export const checksum = MIGRATIONS.at(-1).checksum;
const MARKER = 'LuaHoa lean migration receipt\n';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const COLUMNS = {
  customers: 'customer_id customer_code full_name phone_raw email zalo_ref_raw account_ref_raw acquisition_source_raw notes created_at updated_at'.split(' '),
  employees: 'employee_id full_name contact_raw specialty role_label'.split(' '),
  programs: 'program_id code name'.split(' '),
  customer_stages: 'customer_stage_id code label program_id week_number'.split(' '),
  enrollments: 'enrollment_id customer_id program_id current_stage_id cohort_code owner_employee_id zone_code graduation_result investment_style notes created_at updated_at'.split(' '),
  vh1_weekly_progress: 'weekly_progress_id enrollment_id week_number result_code mentor_employee_id trade_note_raw care_note_raw updated_at'.split(' '),
  vh1_stage_assessments: 'stage_assessment_id enrollment_id stage_number result_code updated_at'.split(' '),
  sync_sources: 'source_id name spreadsheet_id program_id layout_version'.split(' '),
  sync_runs: 'sync_run_id source_id request_key mapping_version snapshot_hash raw_snapshot coverage status counts issues started_at finished_at'.split(' ')
};
export const TABLES = Object.keys(COLUMNS).sort();

export async function connect(target = 'dev') {
  if (target !== 'dev') throw new Error('Portfolio runner accepts the isolated demo target only');
  const uri = process.env.DATABASE_URL ?? 'postgresql://portfolio:portfolio@127.0.0.1:55432/portfolio';
  const url = new URL(uri);
  if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname) || url.pathname !== '/portfolio') throw new Error('Only a loopback /portfolio database is allowed');
  const client = new pg.Client({connectionString:uri,connectionTimeoutMillis:10000,statement_timeout:120000,application_name:'portfolio-demo'});
  await client.connect();
  const {rows:[identity]} = await client.query("SELECT current_database() db,current_user role,current_setting('server_version_num')::integer version");
  if(identity.db!=='portfolio'||identity.role!=='portfolio'||identity.version<180000){await client.end();throw new Error('Expected PostgreSQL 18+ and the portfolio demo database/role');}
  await client.query('SET search_path = pg_catalog, public');client.leanTarget='dev';return client;
}

export async function structure(client) {
  const columns = (await client.query(`SELECT c.relname AS table_name, a.attnum AS position, a.attname AS name,
    format_type(a.atttypid,a.atttypmod) AS type, a.attnotnull AS required, a.attidentity AS identity,
    pg_get_expr(d.adbin,d.adrelid) AS default_value
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE n.nspname='public' AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY c.relname,a.attnum`)).rows;
  const constraints = (await client.query(`SELECT c.relname AS table_name, k.conname AS name, k.contype AS kind,
    k.convalidated AS validated, pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k
    JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY c.relname,k.conname`)).rows;
  const indexes = (await client.query(`SELECT t.relname AS table_name, c.relname AS name, i.indisvalid AS valid,
    pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
    JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname='public' ORDER BY t.relname,c.relname`)).rows;
  const triggers = (await client.query(`SELECT c.relname AS table_name,t.tgname AS name,t.tgenabled AS enabled,
    pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal
    ORDER BY c.relname,t.tgname`)).rows;
  const functions = (await client.query(`SELECT p.proname AS name,pg_get_functiondef(p.oid) AS definition,
    p.proacl::text AS permissions FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname LIKE 'lean_%' ORDER BY p.proname`)).rows;
  const permissions = (await client.query(`SELECT c.relname AS name,c.relkind AS kind,c.relacl::text AS permissions
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','S') ORDER BY c.relname`)).rows;
  return { columns, constraints, indexes, triggers, functions, permissions };
}

export async function validateShape(client, through = VERSION) {
  const s = await structure(client);
  const actual = {};
  for (const c of s.columns) (actual[c.table_name] ??= []).push(c.name);
  assert.deepEqual(Object.keys(actual).sort(), TABLES, 'Expected exactly nine public tables');
  const last = MIGRATIONS.findIndex(m => m.version === through);
  assert(last >= 0, 'Unknown migration version');
  const registrationColumn = MIGRATIONS.slice(0, last + 1).some(m => m.version === '009_pc_two_session_registration');
  for (const table of TABLES) {
    const expected = table === 'enrollments' && registrationColumn
      ? [...COLUMNS[table], 'registered_for_two_sessions'] : COLUMNS[table];
    assert.deepEqual(actual[table], expected, `Column drift in ${table}`);
  }
  assert(s.constraints.every(c => c.validated), 'Unvalidated constraint');
  assert(s.indexes.every(i => i.valid), 'Invalid index');
  assert(s.triggers.every(t => t.enabled === 'O'), 'Disabled or altered trigger');
  const expectedFunctions = [...new Set(MIGRATIONS.slice(0, last + 1).flatMap(m => [
    ...[...m.sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.(lean_[a-z0-9_]+)\s*\(/gi)].map(match => match[1]),
    ...[...m.sql.matchAll(/ALTER\s+FUNCTION\s+public\.lean_[a-z0-9_]+\([^;]+?\)\s+RENAME\s+TO\s+(lean_[a-z0-9_]+)/gi)].map(match => match[1]),
  ]))].sort();
  assert.deepEqual(s.functions.map(f => f.name).sort(), expectedFunctions, 'Lean function drift');
  return s;
}

export async function validateCatalogs(client) {
  const programs = (await client.query('SELECT code,name FROM public.programs ORDER BY code')).rows;
  assert.deepEqual(programs, [{ code: 'PHO_CAP', name: 'Phổ cập' }, { code: 'VH1', name: 'Vận hành 1' }, { code: 'VH2', name: 'Vận hành 2' }]);
  const stages = (await client.query(`SELECT s.code,s.label,p.code AS program,s.week_number
    FROM public.customer_stages s JOIN public.programs p ON p.program_id=s.program_id ORDER BY s.code`)).rows;
  const expected = [
    { code: '010', label: 'Phổ cập', program: 'PHO_CAP', week_number: null },
    { code: '020', label: 'VH1 — chưa xác định tuần', program: 'VH1', week_number: null },
    ...Array.from({ length: 8 }, (_, i) => ({ code: `02${i + 1}`, label: `VH1 — tuần ${i + 1}`, program: 'VH1', week_number: i + 1 })),
    { code: '030', label: 'VH2 — chưa xác định tiến độ', program: 'VH2', week_number: null }
  ];
  assert.deepEqual(stages, expected, 'Seed catalog drift');
  return { programs: programs.length, customer_stages: stages.length };
}

export async function readReceipt(client) {
  const { rows: [r] } = await client.query("SELECT obj_description(to_regclass('public.programs'),'pg_class') AS comment");
  if (!r.comment?.startsWith(MARKER)) throw new Error('Missing lean migration receipt');
  return JSON.parse(r.comment.slice(MARKER.length));
}

export async function verify(client, { through = VERSION } = {}) {
  const receipt = await readReceipt(client);
  if (receipt.project !== PROJECT || receipt.database !== 'portfolio') throw new Error('Migration receipt target mismatch');
  const last = MIGRATIONS.findIndex(m => m.version === through);
  if (last < 0 || receipt.version !== through || receipt.checksum !== MIGRATIONS[last].checksum) throw new Error('Migration checksum/version mismatch');
  const recorded = receipt.migrations ?? [{ version: receipt.version, checksum: receipt.checksum, schema_fingerprint: receipt.schema_fingerprint, applied_at: receipt.applied_at }];
  if (recorded.length !== last + 1 || recorded.some((m, index) => m.version !== MIGRATIONS[index].version || m.checksum !== MIGRATIONS[index].checksum)) {
    throw new Error('Migration chain checksum mismatch');
  }
  const shape = await validateShape(client, through);
  const fingerprint = hash(shape);
  if (receipt.schema_fingerprint !== fingerprint) throw new Error('Schema fingerprint mismatch; no automatic repair');
  const catalogs = await validateCatalogs(client);
  const counts = {};
  // Names come exclusively from this static allow-list, never source data.
  for (const table of TABLES) counts[table] = Number((await client.query(`SELECT count(*) AS count FROM public.${table}`)).rows[0].count);
  const column_counts = Object.fromEntries(TABLES.map(table => [table, shape.columns.filter(c => c.table_name === table).length]));
  return { version: through, checksum: MIGRATIONS[last].checksum, migrations: recorded.map(m => ({ version: m.version, checksum: m.checksum })), schema_fingerprint: fingerprint, catalogs, counts, column_counts };
}

export async function migrate(client) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(77235620, 1004)');
    const tables = (await client.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.relname")).rows;
    let recorded = [];
    let applied = 0;
    if (tables.length) {
      const current = await readReceipt(client);
      await verify(client, { through: current.version });
      recorded = current.migrations ?? [{ version: current.version, checksum: current.checksum, schema_fingerprint: current.schema_fingerprint, applied_at: current.applied_at }];
    } else {
    // Do not initialize over unexpected schemas, views, sequences or functions.
    const { rows: [unexpected] } = await client.query(`SELECT
      EXISTS (SELECT 1 FROM pg_namespace WHERE nspname IN ('core','ingest','reporting')) OR
      EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public') OR
      EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') AS found`);
      if (unexpected.found) throw new Error('Unexpected existing database objects; migration stopped');
    }
    for (const migration of MIGRATIONS.slice(recorded.length)) {
      await client.query(migration.sql);
      const shape = await validateShape(client, migration.version);
      await validateCatalogs(client);
      const item = { version: migration.version, checksum: migration.checksum, schema_fingerprint: hash(shape), applied_at: new Date().toISOString() };
      recorded.push(item);
      const receipt = { project: PROJECT, database: 'portfolio', ...item, migrations: recorded };
      const comment = (MARKER + JSON.stringify(receipt)).replaceAll("'", "''");
      await client.query(`COMMENT ON TABLE public.programs IS '${comment}'`);
      applied++;
    }
    const result = await verify(client);
    await client.query('COMMIT');
    return { status: applied ? 'applied' : 'already_applied', ...result };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

export async function saveArtifact(name, value) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid artifact name');
  await mkdir(`${ROOT}artifacts/lean-db`, { recursive: true });
  await writeFile(`${ROOT}artifacts/lean-db/${name}.json`, JSON.stringify(value, null, 2) + '\n');
}

export function safeError(error) {
  return { name: error.name, code: error.code, message: String(error.message).replace(/postgres(?:ql)?:\/\/\S+/g, '[redacted]') };
}
