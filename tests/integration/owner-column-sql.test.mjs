import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, verify, saveArtifact, PROJECT, BRANCHES, checksum } from '../../src/database.mjs';
import { normalizeSource } from '../../src/sync/adapter.mjs';
import { fixtures, addPc, put, EMPLOYEE_ID } from '../../demo/fixtures/sheets.mjs';

test('owner-column SQL reconstruction agrees with adapter for L and historical K captures', async () => {
  const db = await connect('dev');
  const before = await verify(db);
  let passed = 0;
  const groups = async envelope => (await db.query('SELECT public.lean_sync_pc_raw_groups($1::jsonb) AS result',
    [JSON.stringify(envelope)])).rows[0].result;
  try {
    await db.query('BEGIN READ ONLY');
    const current = fixtures({ pcOwnerColumn: 11 });
    addPc(current.pc, { owner: 'Mentor Minh' }); put(current.pc, 'K21', 6, 10, true);
    const source = normalizeSource(current.pc);
    assert.equal(source.issues.filter(i => i.severity === 'blocking').length, 0);
    let raw = await groups(source);
    assert.equal(raw[0].rows[0].owner_employee_id, source.normalized.customers[0].owner_employee_id);
    assert.equal(raw[0].rows[0].owner_employee_id, EMPLOYEE_ID); passed++;

    const old = fixtures(); delete old.config.mapping.pc_owner_column_index;
    addPc(old.pc, { owner: 'Mentor Minh' });
    raw = await groups(normalizeSource(old.pc));
    assert.equal(raw[0].rows[0].owner_employee_id, EMPLOYEE_ID); passed++;
    old.config.mapping.version = 'pc-vh1-v1';
    assert.equal((await groups(normalizeSource(old.pc)))[0].rows[0].owner_employee_id, EMPLOYEE_ID); passed++;

    const offset = structuredClone(source);
    for (const sheet of offset.raw.grid.sheets) for (const block of sheet.data) {
      block.startColumn = 1;
      for (const row of block.rowData) row.values = row.values.slice(1);
    }
    assert.deepEqual(await groups(offset), await groups(source)); passed++;

    put(current.pc, 'K21', 6, 11, '');
    assert.equal((await groups(normalizeSource(current.pc)))[0].rows[0].owner_employee_id, null); passed++;
    await db.query('SAVEPOINT invalid_column');
    const invalid = structuredClone(source); invalid.mapping.pc_owner_column_index = 12;
    await assert.rejects(() => groups(invalid), /Unsupported Phocap owner column/);
    await db.query('ROLLBACK TO SAVEPOINT invalid_column'); passed++;
    assert.equal((await db.query("SELECT has_function_privilege('luahoa_n8n_sync','public.lean_sync_pc_raw_groups(jsonb)','EXECUTE') AS allowed")).rows[0].allowed, false);
    passed++;
    await db.query('ROLLBACK');
    const after = await verify(db);
    assert.deepEqual(after.counts, before.counts);
    await saveArtifact('dev-owner-column-tests', { project: PROJECT, branch: BRANCHES.dev, checksum,
      checked_at: new Date().toISOString(), passed, failed: 0, fixture_cleanup_verified: true,
      table_count: 9, mode: 'read_only_raw_reconstruction', raw_groups_match: true, legacy_k_verified: true });
  } finally {
    await db.query('ROLLBACK').catch(() => {});
    await db.end();
  }
});
