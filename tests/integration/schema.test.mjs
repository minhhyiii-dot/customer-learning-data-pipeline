import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect, migrate, verify, readReceipt, saveArtifact, SQL, TABLES, checksum, PROJECT, BRANCHES } from '../../src/database.mjs';

test('Lean schema integration on dev only', async t => {
  const client = await connect('dev');
  assert.equal(client.leanTarget, 'dev');
  const checks = [];
  const filter = process.env.LEAN_DB_TEST_FILTER;
  const before = await verify(client);
  const sql = (query, values) => client.query(query, values);
  const one = async (query, values) => (await sql(query, values)).rows[0];
  const code = () => `TEST_${randomUUID().replaceAll('-','')}`;
  const customer = async extra => one('INSERT INTO public.customers(customer_code,full_name,zalo_ref_raw,phone_raw,account_ref_raw,email) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
    [code(), extra?.name ?? null, extra?.zalo ?? 'Zalo test', extra?.phone ?? null, extra?.account ?? null, extra?.email ?? null]);
  const employee = async () => one("INSERT INTO public.employees(full_name) VALUES('Test employee') RETURNING *");
  const enrollment = async (customerId, program = 'VH1', stage = program === 'VH1' ? '020' : program === 'PHO_CAP' ? '010' : '030') =>
    one(`INSERT INTO public.enrollments(customer_id,program_id,current_stage_id)
      SELECT $1,p.program_id,s.customer_stage_id FROM public.programs p JOIN public.customer_stages s ON s.program_id=p.program_id
      WHERE p.code=$2 AND s.code=$3 RETURNING *`, [customerId,program,stage]);
  const fail = async (query, values, expected = '23514') => {
    await sql('SAVEPOINT expected_failure');
    let error;
    try { await sql(query, values); } catch (e) { error = e; }
    await sql('ROLLBACK TO SAVEPOINT expected_failure');
    await sql('RELEASE SAVEPOINT expected_failure');
    assert(error, 'Expected SQL rejection');
    assert.equal(error.code, expected);
  };
  const check = async (name, body, transaction = true) => {
    if (filter && !name.includes(filter)) return;
    return t.test(name, async () => {
    if (transaction) await sql('BEGIN');
    try { await body(); checks.push({ name, status: 'passed' }); }
    catch (e) { checks.push({ name, status: 'failed', error: { name: e.name, code: e.code, message: e.message } }); throw e; }
    finally { if (transaction) await sql('ROLLBACK'); }
    });
  };
  try {
    await check('Exactly nine tables, correct columns and catalog seed', async () => {
      const v = await verify(client);
      assert.equal(Object.keys(v.counts).length, 9);
      assert.deepEqual(v.catalogs, { programs: 3, customer_stages: 11 });
    });
    await check('Migration rerun is an unchanged no-op', async () => {
      const receipt = await readReceipt(client);
      const v = await migrate(client);
      assert.equal(v.status, 'already_applied');
      assert.deepEqual(await readReceipt(client), receipt);
      assert.deepEqual(v.counts, before.counts);
    }, false);
    await check('Concurrent migration runners serialize without duplication', async () => {
      const second = await connect('dev');
      try {
        const results = await Promise.all([migrate(client),migrate(second)]);
        assert(results.every(r => r.status === 'already_applied'));
      } finally { await second.end(); }
    }, false);
    await check('Zalo-only customer, raw zeroes and duplicate contact/account/email accepted', async () => {
      const a = await customer({ phone:'001234',account:'000007',email:'same@example.invalid' });
      const b = await customer({ phone:'001234',account:'000007',email:'same@example.invalid' });
      assert.equal(a.full_name,null); assert.equal(a.phone_raw,'001234'); assert.equal(a.account_ref_raw,'000007');
      assert.notEqual(a.customer_id,b.customer_id);
    });
    await check('Customer code is normalized; case/space duplicates and empty code rejected', async () => {
      const a = await one("INSERT INTO public.customers(customer_code,zalo_ref_raw) VALUES('  test_code  ','Zalo') RETURNING *");
      assert.equal(a.customer_code,'TEST_CODE');
      await fail("INSERT INTO public.customers(customer_code) VALUES('test_CODE')", [], '23505');
      await fail("INSERT INTO public.customers(customer_code) VALUES('   ')");
      await fail('INSERT INTO public.customers(customer_code) VALUES(NULL)', [], '23502');
    });
    await check('Rename/contact/STK edits preserve identity; code/PK changes rejected', async () => {
      const c = await customer();
      const changed = await one("UPDATE public.customers SET full_name='Changed',phone_raw='000999',account_ref_raw='001' WHERE customer_id=$1 RETURNING *",[c.customer_id]);
      assert.equal(changed.customer_id,c.customer_id);
      await fail('UPDATE public.customers SET customer_code=$2 WHERE customer_id=$1',[c.customer_id,code()]);
      await fail('UPDATE public.customers SET customer_id=$2 WHERE customer_id=$1',[c.customer_id,randomUUID()]);
    });
    await check('One enrollment per customer/program; retries do not create duplicate children', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id);
      const week = await one('SELECT count(*)::integer AS n FROM public.vh1_weekly_progress WHERE enrollment_id=$1',[e.enrollment_id]);
      const stages = await one('SELECT count(*)::integer AS n FROM public.vh1_stage_assessments WHERE enrollment_id=$1',[e.enrollment_id]);
      assert.equal(week.n,8); assert.equal(stages.n,3);
      const repeated = await one(`INSERT INTO public.enrollments(customer_id,program_id,current_stage_id) VALUES($1,$2,$3)
        ON CONFLICT(customer_id,program_id) DO UPDATE SET current_stage_id=EXCLUDED.current_stage_id RETURNING *`, [c.customer_id,e.program_id,e.current_stage_id]);
      assert.equal(repeated.enrollment_id,e.enrollment_id);
      await fail('INSERT INTO public.enrollments(customer_id,program_id,current_stage_id) VALUES($1,$2,$3)',[c.customer_id,e.program_id,e.current_stage_id],'23505');
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.vh1_weekly_progress WHERE enrollment_id=$1',[e.enrollment_id])).n,8);
    });
    await check('No inferred PC trigger and no VH1 result rows for PC or VH2', async () => {
      const c = await customer(); await enrollment(c.customer_id,'VH1');
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.enrollments WHERE customer_id=$1',[c.customer_id])).n,1);
      for (const program of ['PHO_CAP','VH2']) {
        const e = await enrollment(c.customer_id,program);
        assert.equal((await one('SELECT count(*)::integer AS n FROM public.vh1_weekly_progress WHERE enrollment_id=$1',[e.enrollment_id])).n,0);
        assert.equal((await one('SELECT count(*)::integer AS n FROM public.vh1_stage_assessments WHERE enrollment_id=$1',[e.enrollment_id])).n,0);
      }
    });
    await check('Stage must be present and belong to enrollment program', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id);
      const s = await one("SELECT customer_stage_id FROM public.customer_stages WHERE code='010'");
      await fail('UPDATE public.enrollments SET current_stage_id=$2 WHERE enrollment_id=$1',[e.enrollment_id,s.customer_stage_id],'23503');
      await fail('UPDATE public.enrollments SET current_stage_id=NULL WHERE enrollment_id=$1',[e.enrollment_id],'23502');
    });
    await check('Enrollment owner and program cannot be rebound', async () => {
      const a = await customer(); const b = await customer(); const e = await enrollment(a.customer_id);
      const p = await one("SELECT program_id FROM public.programs WHERE code='PHO_CAP'");
      await fail('UPDATE public.enrollments SET customer_id=$2 WHERE enrollment_id=$1',[e.enrollment_id,b.customer_id]);
      await fail('UPDATE public.enrollments SET program_id=$2 WHERE enrollment_id=$1',[e.enrollment_id,p.program_id]);
    });
    await check('VH1 result tables reject non-VH1 enrollments and missing FKs', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id,'PHO_CAP');
      await fail('INSERT INTO public.vh1_weekly_progress(enrollment_id,week_number) VALUES($1,1)',[e.enrollment_id]);
      await fail('INSERT INTO public.vh1_stage_assessments(enrollment_id,stage_number) VALUES($1,1)',[e.enrollment_id]);
      await fail('INSERT INTO public.vh1_weekly_progress(enrollment_id,week_number) VALUES($1,1)',[randomUUID()],'23503');
    });
    await check('Result rows cannot be moved between enrollments', async () => {
      const a = await customer(); const b = await customer(); const ea = await enrollment(a.customer_id); const eb = await enrollment(b.customer_id);
      await fail('UPDATE public.vh1_weekly_progress SET enrollment_id=$2 WHERE enrollment_id=$1 AND week_number=1',[ea.enrollment_id,eb.enrollment_id]);
      await fail('UPDATE public.vh1_stage_assessments SET enrollment_id=$2 WHERE enrollment_id=$1 AND stage_number=1',[ea.enrollment_id,eb.enrollment_id]);
    });
    await check('Unique enrollment-week/stage and range constraints', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id);
      await fail('INSERT INTO public.vh1_weekly_progress(enrollment_id,week_number) VALUES($1,1)',[e.enrollment_id],'23505');
      await fail('INSERT INTO public.vh1_weekly_progress(enrollment_id,week_number) VALUES($1,9)',[e.enrollment_id]);
      await fail('INSERT INTO public.vh1_weekly_progress(enrollment_id,week_number) VALUES($1,0)',[e.enrollment_id]);
      await fail('INSERT INTO public.vh1_stage_assessments(enrollment_id,stage_number) VALUES($1,1)',[e.enrollment_id],'23505');
      await fail('INSERT INTO public.vh1_stage_assessments(enrollment_id,stage_number) VALUES($1,4)',[e.enrollment_id]);
    });
    await check('Weekly and assessment result domains remain independent', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id);
      await sql("UPDATE public.vh1_weekly_progress SET result_code='needs_support' WHERE enrollment_id=$1 AND week_number=1",[e.enrollment_id]);
      await fail("UPDATE public.vh1_stage_assessments SET result_code='needs_support' WHERE enrollment_id=$1 AND stage_number=1",[e.enrollment_id]);
      await fail("UPDATE public.vh1_weekly_progress SET result_code='Đạt' WHERE enrollment_id=$1 AND week_number=1",[e.enrollment_id]);
      assert.equal((await one('SELECT result_code FROM public.vh1_stage_assessments WHERE enrollment_id=$1 AND stage_number=1',[e.enrollment_id])).result_code,null);
    });
    await check('Style, graduation, zone and cohort domains match spec', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id); const pc = await enrollment(c.customer_id,'PHO_CAP');
      for (const style of ['Cổ tức Phòng thủ','Tăng trưởng & Giá trị','Lướt sóng Kỷ luật','ETF VN30'])
        await sql('UPDATE public.enrollments SET investment_style=$2 WHERE enrollment_id=$1',[e.enrollment_id,style]);
      await fail("UPDATE public.enrollments SET investment_style='Đạt' WHERE enrollment_id=$1",[e.enrollment_id]);
      await fail("UPDATE public.enrollments SET investment_style='Chưa chọn' WHERE enrollment_id=$1",[e.enrollment_id]);
      await fail("UPDATE public.enrollments SET graduation_result='needs_support' WHERE enrollment_id=$1",[e.enrollment_id]);
      await fail("UPDATE public.enrollments SET zone_code='PK9' WHERE enrollment_id=$1",[e.enrollment_id]);
      await fail("UPDATE public.enrollments SET cohort_code='K21' WHERE enrollment_id=$1",[e.enrollment_id]);
      await fail("UPDATE public.enrollments SET zone_code='PK1' WHERE enrollment_id=$1",[pc.enrollment_id]);
      await sql("UPDATE public.enrollments SET graduation_result='passed',investment_style=NULL,zone_code='PK8' WHERE enrollment_id=$1",[e.enrollment_id]);
    });
    await check('Employee contacts nullable; employee FKs and identity protected', async () => {
      const m = await employee(); assert.equal(m.contact_raw,null); assert.equal(m.role_label,null);
      const c = await customer(); const e = await enrollment(c.customer_id);
      await sql('UPDATE public.enrollments SET owner_employee_id=$2 WHERE enrollment_id=$1',[e.enrollment_id,m.employee_id]);
      await sql('UPDATE public.vh1_weekly_progress SET mentor_employee_id=$2 WHERE enrollment_id=$1 AND week_number=1',[e.enrollment_id,m.employee_id]);
      await fail('UPDATE public.enrollments SET owner_employee_id=$2 WHERE enrollment_id=$1',[e.enrollment_id,randomUUID()],'23503');
      await fail('UPDATE public.vh1_weekly_progress SET mentor_employee_id=$2 WHERE enrollment_id=$1 AND week_number=1',[e.enrollment_id,randomUUID()],'23503');
      await fail("INSERT INTO public.employees(full_name) VALUES('  ')");
      await fail('UPDATE public.employees SET employee_id=$2 WHERE employee_id=$1',[m.employee_id,randomUUID()]);
    });
    await check('Catalog lookup unambiguous; VH1 weeks limited without hard-coded IDs', async () => {
      const p = await one("SELECT program_id FROM public.programs WHERE code='VH1'");
      await fail("INSERT INTO public.customer_stages(code,label,program_id,week_number) VALUES('X9','Week 9',$1,9)",[p.program_id]);
      await fail("INSERT INTO public.customer_stages(code,label,program_id,week_number) VALUES('X1','Duplicate week',$1,1)",[p.program_id],'23505');
      await fail("INSERT INTO public.customer_stages(code,label,program_id) VALUES('X0','Duplicate unknown',$1)",[p.program_id],'23505');
      await fail("UPDATE public.programs SET code='OTHER' WHERE program_id=$1",[p.program_id]);
      const other = await one("INSERT INTO public.programs(code,name) VALUES('TEST_OTHER','Other') RETURNING program_id");
      await sql("INSERT INTO public.customer_stages(code,label,program_id,week_number) VALUES('TEST_OTHER9','Other week 9',$1,9)",[other.program_id]);
    });
    await check('No-op updates preserve all updated_at values; actual edits change them', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id);
      for (const [table,key,id] of [['customers','customer_id',c.customer_id],['enrollments','enrollment_id',e.enrollment_id]]) {
        const original = await one(`SELECT updated_at::text AS value FROM public.${table} WHERE ${key}=$1`,[id]);
        const after = await one(`UPDATE public.${table} SET notes=notes,updated_at=now()-interval '1 day' WHERE ${key}=$1 RETURNING updated_at::text AS value`,[id]);
        assert.equal(after.value,original.value);
        const changed = await one(`UPDATE public.${table} SET notes='new note' WHERE ${key}=$1 RETURNING updated_at::text AS value`,[id]);
        assert.notEqual(changed.value,original.value);
      }
      for (const table of ['vh1_weekly_progress','vh1_stage_assessments']) {
        const result = await sql(`SELECT updated_at::text AS value FROM public.${table} WHERE enrollment_id=$1 ORDER BY updated_at`,[e.enrollment_id]);
        const repeated = await sql(`UPDATE public.${table} SET result_code=result_code,updated_at=now()-interval '1 day' WHERE enrollment_id=$1 RETURNING updated_at::text AS value`,[e.enrollment_id]);
        assert.deepEqual(repeated.rows.map(x=>x.value).sort(),result.rows.map(x=>x.value).sort());
        await sql(`UPDATE public.${table} SET result_code='passed' WHERE enrollment_id=$1`,[e.enrollment_id]);
      }
    });
    await check('Week changes and stage rollback can commit atomically; graduation independent', async () => {
      const c = await customer(); const e = await enrollment(c.customer_id);
      const stage3 = await one("SELECT customer_stage_id FROM public.customer_stages WHERE code='023'");
      await sql("UPDATE public.vh1_weekly_progress SET trade_note_raw='HPG' WHERE enrollment_id=$1 AND week_number=3",[e.enrollment_id]);
      await sql('UPDATE public.enrollments SET current_stage_id=$2 WHERE enrollment_id=$1',[e.enrollment_id,stage3.customer_stage_id]);
      await sql('UPDATE public.vh1_weekly_progress SET trade_note_raw=NULL,result_code=NULL WHERE enrollment_id=$1 AND week_number=3',[e.enrollment_id]);
      await sql('UPDATE public.enrollments SET current_stage_id=$2 WHERE enrollment_id=$1',[e.enrollment_id,e.current_stage_id]);
      await sql("UPDATE public.vh1_weekly_progress SET result_code='passed' WHERE enrollment_id=$1 AND week_number=8",[e.enrollment_id]);
      assert.equal((await one('SELECT graduation_result FROM public.enrollments WHERE enrollment_id=$1',[e.enrollment_id])).graduation_result,null);
    });
    await check('Sync source ID unique, fields mandatory and program FK valid', async () => {
      const p = await one("SELECT program_id FROM public.programs WHERE code='VH1'");
      await sql("INSERT INTO public.sync_sources(name,spreadsheet_id,program_id,layout_version) VALUES('Test','test-sheet',$1,'test-v1')",[p.program_id]);
      await fail("INSERT INTO public.sync_sources(name,spreadsheet_id,program_id,layout_version) VALUES('Other','test-sheet',$1,'test-v1')",[p.program_id],'23505');
      await fail("INSERT INTO public.sync_sources(name,spreadsheet_id,program_id,layout_version) VALUES('Other','another-sheet',-1,'test-v1')",[],'23503');
      await fail("INSERT INTO public.sync_sources(name,spreadsheet_id,program_id,layout_version) VALUES('Other','another-sheet',$1,'')",[p.program_id]);
    });
    await check('Sync receipt retry key, JSON shape, status and time constraints', async () => {
      const source = await one("INSERT INTO public.sync_sources(name,spreadsheet_id,program_id,layout_version) SELECT 'Test','test-run-sheet',program_id,'test-v1' FROM public.programs WHERE code='VH1' RETURNING *");
      const run = await one("INSERT INTO public.sync_runs(source_id,request_key,mapping_version) VALUES($1,'request1','v1') RETURNING *",[source.source_id]);
      assert.equal(run.status,'running'); assert.equal(run.raw_snapshot,null); assert.deepEqual(run.counts,{}); assert.deepEqual(run.issues,[]);
      await fail("INSERT INTO public.sync_runs(source_id,request_key,mapping_version) VALUES($1,'request1','v1')",[source.source_id],'23505');
      await fail("UPDATE public.sync_runs SET status='applied' WHERE sync_run_id=$1",[run.sync_run_id]);
      await fail("UPDATE public.sync_runs SET counts='[]' WHERE sync_run_id=$1",[run.sync_run_id]);
      await fail("UPDATE public.sync_runs SET issues='{}' WHERE sync_run_id=$1",[run.sync_run_id]);
      await fail("UPDATE public.sync_runs SET coverage='[]' WHERE sync_run_id=$1",[run.sync_run_id]);
      await fail("UPDATE public.sync_runs SET status='succeeded',finished_at=clock_timestamp() WHERE sync_run_id=$1",[run.sync_run_id]);
      await fail("UPDATE public.sync_runs SET status='failed',finished_at=started_at-interval '1 second' WHERE sync_run_id=$1",[run.sync_run_id]);
      await sql("UPDATE public.sync_runs SET status='failed',finished_at=clock_timestamp() WHERE sync_run_id=$1",[run.sync_run_id]);
    });
    await check('Captured snapshot/hash/coverage and request identity immutable', async () => {
      const s = await one("INSERT INTO public.sync_sources(name,spreadsheet_id,program_id,layout_version) SELECT 'Test','test-capture-sheet',program_id,'v1' FROM public.programs WHERE code='VH1' RETURNING *");
      const r = await one("INSERT INTO public.sync_runs(source_id,request_key,mapping_version) VALUES($1,'capture1','v1') RETURNING *",[s.source_id]);
      await sql("UPDATE public.sync_runs SET raw_snapshot=$2,snapshot_hash=$3,coverage=$4 WHERE sync_run_id=$1",[r.sync_run_id,{ rows:[] },'a'.repeat(64),{ complete:true }]);
      await fail("UPDATE public.sync_runs SET raw_snapshot='{}' WHERE sync_run_id=$1",[r.sync_run_id]);
      await fail('UPDATE public.sync_runs SET snapshot_hash=$2 WHERE sync_run_id=$1',[r.sync_run_id,'b'.repeat(64)]);
      await fail("UPDATE public.sync_runs SET coverage='{}' WHERE sync_run_id=$1",[r.sync_run_id]);
      await fail('UPDATE public.sync_runs SET raw_snapshot=NULL,snapshot_hash=NULL WHERE sync_run_id=$1',[r.sync_run_id]);
      await fail("UPDATE public.sync_runs SET request_key='changed' WHERE sync_run_id=$1",[r.sync_run_id]);
      await fail("UPDATE public.sync_runs SET mapping_version='v2' WHERE sync_run_id=$1",[r.sync_run_id]);
      await sql("UPDATE public.sync_runs SET status='succeeded',finished_at=clock_timestamp(),counts='{\"customers\":0}' WHERE sync_run_id=$1",[r.sync_run_id]);
    });
    await check('PUBLIC has no privileges on new tables/sequences/functions', async () => {
      const row = await one(`SELECT
        (SELECT count(*)::integer FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace,
          LATERAL aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner))) a
          WHERE n.nspname='public' AND c.relkind IN ('r','p','S') AND a.grantee=0) AS relations,
        (SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace,
          LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          WHERE n.nspname='public' AND p.proname LIKE 'lean_%' AND a.grantee=0) AS functions`);
      assert.deepEqual(row,{relations:0,functions:0});
    });
    await check('Schema column/trigger drift and forged checksum rejected', async () => {
      await sql('SAVEPOINT drift'); await sql('ALTER TABLE public.employees ADD COLUMN unexpected text');
      await assert.rejects(()=>verify(client)); await sql('ROLLBACK TO SAVEPOINT drift');
      await sql('ALTER TABLE public.vh1_weekly_progress DISABLE TRIGGER b20_vh1_result');
      await assert.rejects(()=>verify(client)); await sql('ROLLBACK TO SAVEPOINT drift');
      const forged = { ...(await readReceipt(client)), checksum: 'wrong' };
      await sql(`COMMENT ON TABLE public.programs IS '${('LuaHoa lean migration receipt\n' + JSON.stringify(forged)).replaceAll("'", "''")}'`);
      await assert.rejects(()=>verify(client),/checksum/); await sql('ROLLBACK TO SAVEPOINT drift');
      await verify(client);
    });
    await check('Failure midway through enrollment/result changes rolls back together', async () => {
      const c = await customer(); await sql('SAVEPOINT failed_batch');
      const e = await enrollment(c.customer_id);
      await sql("UPDATE public.vh1_weekly_progress SET result_code='passed' WHERE enrollment_id=$1 AND week_number=1",[e.enrollment_id]);
      await assert.rejects(()=>sql('SELECT 1 / 0'));
      await sql('ROLLBACK TO SAVEPOINT failed_batch');
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.enrollments WHERE customer_id=$1',[c.customer_id])).n,0);
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.vh1_weekly_progress WHERE enrollment_id=$1',[e.enrollment_id])).n,0);
    });
    await check('Full initialization SQL rolls back after injected DDL failure', async () => {
      const schema = `lean_rollback_${randomUUID().replaceAll('-','')}`;
      await sql('SAVEPOINT failed_init');
      await sql(`CREATE SCHEMA ${schema}`);
      const isolated = SQL.replaceAll('public.',`${schema}.`).replaceAll('search_path = pg_catalog, public',`search_path = pg_catalog, ${schema}`);
      await assert.rejects(()=>sql(isolated + '\nSELECT 1 / 0;'));
      await sql('ROLLBACK TO SAVEPOINT failed_init');
      assert.equal((await one('SELECT count(*)::integer AS n FROM pg_namespace WHERE nspname=$1',[schema])).n,0);
      await verify(client);
    });
    const after = await verify(client);
    assert.deepEqual(after.counts,before.counts,'Test fixture leaked');
    let finalChecks = checks;
    if (filter) {
      const prior = JSON.parse(await readFile(new URL('../../artifacts/lean-db/dev-tests.json',import.meta.url),'utf8'));
      assert.equal(prior.checksum,checksum,'Cannot combine tests for different SQL artifacts');
      await saveArtifact('dev-tests-before-rerun',prior);
      finalChecks = prior.checks.map(old => checks.find(now => now.name === old.name) ?? old);
    }
    await saveArtifact('dev-tests', { project:PROJECT,branch:BRANCHES.dev,checked_at:new Date().toISOString(),checksum,
      passed:finalChecks.filter(x=>x.status==='passed').length,failed:finalChecks.filter(x=>x.status==='failed').length,checks:finalChecks,
      targeted_rerun:filter ?? null,fixture_cleanup_verified:true,counts:after.counts });
  } finally { await client.query('ROLLBACK').catch(()=>{}); await client.end(); }
});
