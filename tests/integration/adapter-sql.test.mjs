import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, verify, saveArtifact, PROJECT, BRANCHES, checksum } from '../../src/database.mjs';
import { normalizeAndValidate } from '../../src/sync/adapter.mjs';
import { fixtures, addPc, addVh1, put, formula, EMPLOYEE_ID } from '../../demo/fixtures/sheets.mjs';

test('Native-shape fixture passes shared adapter and SQL capture/apply without identity or timestamp drift', async () => {
  const client = await connect('dev');
  const before = await verify(client);
  const data = fixtures();
  const code = `PIPE${randomUUID().replaceAll('-', '').toUpperCase()}`;
  const normalize = () => normalizeAndValidate([data.pc, data.vh1], {}, data.config);
  const call = async (name, values) => {
    await client.query('SET LOCAL ROLE luahoa_n8n_sync');
    const result = (await client.query(`SELECT public.${name}(${values.map((_, index) => `$${index + 1}`).join(',')}) AS result`,
      values.map(value => value !== null && typeof value === 'object' ? JSON.stringify(value) : value))).rows[0].result;
    await client.query('RESET ROLE');
    return result;
  };
  try {
    await client.query('BEGIN');
    // PostgreSQL 18 grants a role creator ADMIN but not SET by default.
    // The temporary SET membership is rolled back with this entire fixture.
    await client.query('GRANT luahoa_n8n_sync TO portfolio WITH SET TRUE');
    await client.query('INSERT INTO public.employees(employee_id,full_name) VALUES($1,$2)', [EMPLOYEE_ID, 'Fixture mentor']);
    for (const source of data.config.mapping.sources) {
      await client.query(`INSERT INTO public.sync_sources(source_id,name,spreadsheet_id,program_id,layout_version)
        SELECT $1,$2,$3,program_id,$4 FROM public.programs WHERE code=$5
        ON CONFLICT (source_id) DO NOTHING`,
      [source.source_id, `Fixture ${source.program_code}`, source.spreadsheet_id, source.layout_version, source.program_code]);
      const registered=(await client.query(`SELECT spreadsheet_id,layout_version,p.code AS program_code
        FROM public.sync_sources s JOIN public.programs p USING(program_id) WHERE source_id=$1`,[source.source_id])).rows[0];
      assert.deepEqual(registered,{spreadsheet_id:source.spreadsheet_id,layout_version:source.layout_version,program_code:source.program_code});
    }
    addPc(data.pc, { code, name: 'Alias nguồn Phổ cập', phone: '0012345', owner: 'Mentor Minh' });
    addVh1(data.vh1, { code, name: 'Tên đầy đủ nguồn VH1', contact: 'Zalo raw / 0099', account: '000017', mentor: 'Mentor Minh' });
    put(data.vh1, 'CHANG_1', 7, 8, 'Đạt');
    put(data.vh1, 'CHANG_1', 7, 9, 'HPG');
    put(data.vh1, 'CHANG_1', 7, 12, 'Cần hỗ trợ');
    const first = normalize();
    assert.equal(first.can_apply, true, JSON.stringify(first.issues));
    const batch = randomUUID();
    assert.equal((await call('lean_register_sync_batch', [batch, data.config.mapping])).status, 'running');
    await call('lean_capture_sync_batch', [batch, first.envelopes]);
    const receipt = await call('lean_apply_sync_batch', [batch]);
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.counts.customers_created, 1);
    assert.equal(receipt.name_candidates.length, 1);
    const head = (await client.query('SELECT * FROM public.customers WHERE customer_code=$1', [code])).rows[0];
    assert.equal(head.phone_raw, '0012345'); assert.equal(head.account_ref_raw, '000017');
    assert.equal(head.full_name, 'Alias nguồn Phổ cập'); assert(head.notes.includes('Zalo raw / 0099'));
    const weeks = (await client.query(`SELECT w.* FROM public.vh1_weekly_progress w
      JOIN public.enrollments e USING(enrollment_id) WHERE e.customer_id=$1 ORDER BY week_number`, [head.customer_id])).rows;
    assert.equal(weeks.length, 8); assert.equal(weeks[0].trade_note_raw, 'HPG');
    assert.equal(weeks[1].result_code, 'needs_support');
    const secondBatch = randomUUID();
    await call('lean_register_sync_batch', [secondBatch, data.config.mapping]);
    await call('lean_capture_sync_batch', [secondBatch, normalize().envelopes]);
    assert.equal((await call('lean_apply_sync_batch', [secondBatch])).status, 'no_change');
    const repeated = (await client.query('SELECT * FROM public.customers WHERE customer_code=$1', [code])).rows[0];
    assert.equal(repeated.customer_id, head.customer_id);
    assert.equal(repeated.updated_at.toISOString(), head.updated_at.toISOString());
    assert.deepEqual(await call('lean_apply_sync_batch', [batch]), receipt);
    await client.query('SAVEPOINT limited_role_guard');
    await client.query('SET LOCAL ROLE luahoa_n8n_sync');
    await assert.rejects(() => client.query('UPDATE public.customers SET full_name=$1 WHERE customer_code=$2', ['Unauthorized', code]),
      error => error.code === '42501');
    await client.query('ROLLBACK TO SAVEPOINT limited_role_guard');
    // Formula codes are accepted; SQL stores the computed code and keeps no-op IDs.
    put(data.pc, 'K21', 6, 1, formula(code, '=ROW()'));
    assert.equal(normalize().can_apply, true);
    const formulaBatch = randomUUID();
    await call('lean_register_sync_batch', [formulaBatch, data.config.mapping]);
    await call('lean_capture_sync_batch', [formulaBatch, normalize().envelopes]);
    assert.equal((await call('lean_apply_sync_batch', [formulaBatch])).status, 'no_change');
    // Removing only the VH1 code skips its entire slot without blanking old results.
    // A second valid customer must still be imported in the same transaction.
    put(data.vh1, 'DANH_SACH_GOC', 17, 1, '');
    put(data.vh1, 'CHANG_1', 7, 8, 'Chưa đạt');
    put(data.vh1, 'CHANG_1', 7, 9, 'Must not overwrite old HPG');
    const secondCode = `PIPE${randomUUID().replaceAll('-', '').toUpperCase()}`;
    addPc(data.pc, { row: 7, code: secondCode, name: 'Khách hợp lệ thứ hai' });
    addVh1(data.vh1, { slot: 2, code: secondCode, name: 'Khách hợp lệ thứ hai', mentor: 'Mentor Minh' });
    const skipped = normalize();
    assert.equal(skipped.can_apply, true, JSON.stringify(skipped.issues));
    assert.equal(skipped.issues.filter(i=>i.row_skipped===true).length, 1);
    assert.ok(skipped.normalized.weekly_progress.every(w=>w.customer_code===secondCode));
    const skipBatch = randomUUID();
    await call('lean_register_sync_batch', [skipBatch, data.config.mapping]);
    await call('lean_capture_sync_batch', [skipBatch, skipped.envelopes]);
    const skipReceipt = await call('lean_apply_sync_batch', [skipBatch]);
    assert.equal(skipReceipt.status, 'succeeded', JSON.stringify(skipReceipt.issues));
    assert.equal(skipReceipt.counts.customers_created, 1);
    const keptWeeks = (await client.query(`SELECT w.* FROM public.vh1_weekly_progress w
      JOIN public.enrollments e USING(enrollment_id) WHERE e.customer_id=$1 ORDER BY week_number`, [head.customer_id])).rows;
    assert.deepEqual(keptWeeks, weeks, 'Skipped VH1 slot must preserve all existing learning values and timestamps');
    assert.equal(Number((await client.query('SELECT count(*) FROM public.customers WHERE customer_code=$1',[secondCode])).rows[0].count), 1);
    await client.query('ROLLBACK');
    const after = await verify(client);
    assert.deepEqual(after.counts, before.counts, 'Integration fixture leaked');
    await saveArtifact('dev-adapter-sql-tests', { project: PROJECT, branch: BRANCHES.dev, checked_at: new Date().toISOString(),
      checksum, passed: 1, failed: 0, fixture_cleanup_verified: true, counts: after.counts });
  } finally { await client.query('ROLLBACK').catch(() => {}); await client.end(); }
});
