import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, verify, saveArtifact, PROJECT, BRANCHES, checksum } from '../../src/database.mjs';
import { normalizeAndValidate } from '../../src/sync/adapter.mjs';
import { fixtures, addPc, addVh1, put, EMPLOYEE_ID } from '../../demo/fixtures/sheets.mjs';
import {registerSources} from './support.mjs';

test('Cohort v2 SQL: precedence, isolated identity decisions, stale callbacks, missing rows and v1 recovery', async t => {
  let passed=0,failed=0;
  const check=async(name,fn)=>t.test(name,async()=>{try{await fn();passed++;}catch(error){failed++;throw error;}});
  const db = await connect('dev'); const before = await verify(db); const f = fixtures();
  const call = async (name, ...values) => {
    await db.query('SET LOCAL ROLE luahoa_n8n_sync');
    const result = (await db.query(`SELECT public.${name}(${values.map((_, i) => `$${i + 1}`).join(',')}) AS result`,
      values.map(v => v !== null && typeof v === 'object' ? JSON.stringify(v) : v))).rows[0].result;
    await db.query('RESET ROLE'); return result;
  };
  const heads = async code => (await db.query(`SELECT c.*,e.enrollment_id,e.cohort_code,e.owner_employee_id,e.updated_at AS enrollment_updated_at
    FROM public.customers c JOIN public.enrollments e USING(customer_id) JOIN public.programs p USING(program_id)
    WHERE c.customer_code=$1 AND p.code='PHO_CAP'`, [code])).rows[0];
  const run = async (memoryRows = [], version = null) => {
    const key = randomUUID(); const mapping = version ? {...f.config.mapping, version} : f.config.mapping;
    const sourceInputs = version ? [f.pc, f.vh1].map(s => ({...s, mapping})) : [f.pc, f.vh1];
    const context = await call('lean_get_sync_context', null, null);
    const batch = normalizeAndValidate(sourceInputs, {...context, memory_rows: memoryRows, baseline_bindings: context.baselines.slot_bindings}, {...f.config, mapping});
    await call('lean_register_sync_batch', key, mapping); await call('lean_capture_sync_batch', key, batch.envelopes);
    const receipt = await call('lean_apply_sync_batch', key);
    assert.notEqual(receipt.status, 'failed', JSON.stringify(receipt.issues)); return {key, batch, receipt};
  };
  try {
    await db.query('BEGIN'); await db.query('GRANT luahoa_n8n_sync TO portfolio WITH SET TRUE');
    await registerSources(db,f.config.mapping.sources);
    await db.query('INSERT INTO public.employees(employee_id,full_name) VALUES($1,$2)', [EMPLOYEE_ID,'Fixture mentor']);
    const code = `COHORT${randomUUID().replaceAll('-','').toUpperCase()}`;
    addPc(f.pc, {code, name:'Nguyễn Văn Nam', owner:'Mentor Minh'}); put(f.pc,'K21',6,7,'Ghi chú khóa cũ');
    await check('one customer/enrollment, exact legacy note migration, per-field fallback and no-op', async () => {
      const legacy = await run([], 'pc-vh1-v1'); const old = await heads(code);
      assert(old.notes.includes('[Phổ cập]\nGhi chú khóa cũ'));
      addPc(f.pc, {title:'K22',code,name:'  NGUYỄN   VĂN NAM ',phone:'0000888'}); put(f.pc,'K22',6,7,'Ghi chú khóa mới');
      const merged = await run(); const head = await heads(code);
      assert.equal(head.customer_id,old.customer_id); assert.equal(head.enrollment_id,old.enrollment_id);
      assert.equal(head.cohort_code,'K22'); assert.equal(head.phone_raw,'0000888'); assert.equal(head.owner_employee_id,EMPLOYEE_ID);
      assert(head.notes.includes('[Phổ cập K21]\nGhi chú khóa cũ')); assert(head.notes.includes('[Phổ cập K22]\nGhi chú khóa mới'));
      assert(!head.notes.includes('[Phổ cập]\nGhi chú khóa cũ'));
      assert.equal(merged.receipt.counts.pc_cohort_groups_merged,1);
      const again = await run(); assert.equal(again.receipt.status,'no_change'); assert.deepEqual(await heads(code),head);
      assert.deepEqual(await call('lean_apply_sync_batch',legacy.key),legacy.receipt,'v1 terminal receipt is unchanged');
      put(f.pc,'K21',6,3,''); put(f.pc,'K22',6,3,''); put(f.pc,'K21',6,10,'');
      await run(); const empty = await heads(code); assert.equal(empty.phone_raw,'0000888'); assert.equal(empty.owner_employee_id,EMPLOYEE_ID);
    });
    let pending; let proposal; let approvedMemory;
    await check('pending and rejected identity omit the whole customer including VH1; another customer commits', async () => {
      put(f.pc,'K22',6,2,'Tên đầy đủ khác'); addVh1(f.vh1,{code,name:'Nguyễn Văn Nam',mentor:'Mentor Minh'});
      put(f.vh1,'CHANG_1',7,8,'Đạt'); const unchanged = await heads(code);
      addPc(f.pc,{row:7,code:'COHORT_OTHER',name:'Khách khác hợp lệ'});
      pending = await run(); assert.deepEqual(await heads(code),unchanged);
      assert.equal(pending.receipt.counts.customers_created,1); assert.equal(pending.receipt.counts.cohort_identity_pending,1);
      assert.equal(Number((await db.query('SELECT count(*) FROM public.vh1_weekly_progress')).rows[0].count),0);
      proposal = {...pending.receipt.cohort_identity_candidates[0],attempt_id:randomUUID(),decision:'approve'};
      assert.equal((await call('lean_validate_cohort_identity_decision',{...proposal,decision:'reject'})).status,'rejected');
      const rejected = [{entry_kind:'cohort_identity_proposal',state:'rejected',context_json:JSON.stringify(proposal)}];
      await run(rejected); assert.deepEqual(await heads(code),unchanged);
    });
    await check('approve affects a new batch only; same decision survives row/contact changes and no-op', async () => {
      const unchanged = await heads(code);
      assert.equal((await call('lean_validate_cohort_identity_decision',proposal)).status,'approved');
      assert.deepEqual(await heads(code),unchanged,'Callback validation must not mutate a profile');
      approvedMemory = [{id:1,entry_kind:'cohort_identity_proposal',state:'approved',context_json:JSON.stringify(proposal)}];
      const accepted = await run(approvedMemory); assert.equal(accepted.receipt.counts.cohort_identity_pending,0);
      assert.equal(Number((await db.query('SELECT count(*) FROM public.vh1_weekly_progress')).rows[0].count),8);
      const acceptedHead = await heads(code); assert.equal(acceptedHead.customer_id,unchanged.customer_id);
      assert.equal(acceptedHead.cohort_code,'K22'); assert.equal(acceptedHead.full_name,unchanged.full_name,'Separate PC/VH1 name review retains current name');
      put(f.pc,'K22',6,3,'0000999'); put(f.pc,'K22',6,7,'Note được sửa');
      await run(approvedMemory); assert.equal((await heads(code)).phone_raw,'0000999');
      assert.equal((await call('lean_validate_cohort_identity_decision',proposal)).status,'approved');
      const stable = await heads(code); assert.equal((await run(approvedMemory)).receipt.status,'no_change'); assert.deepEqual(await heads(code),stable);
    });
    await check('A → B → A invalidates the old observation, including a failed fully-read capture', async () => {
      put(f.pc,'K22',6,2,'Tên B'); const changed = await run(approvedMemory); assert.equal(changed.receipt.counts.cohort_identity_pending,1);
      put(f.pc,'K22',6,2,'Tên đầy đủ khác'); await run(approvedMemory);
      assert.equal((await call('lean_validate_cohort_identity_decision',proposal)).status,'stale');
    });
    await check('new customer stays absent pending; an approved observation binds the created UUID and survives later batches', async () => {
      const fresh='COHORT_NEW'; addPc(f.pc,{row:9,code:fresh,name:'Tên cũ'}); addPc(f.pc,{row:9,title:'K22',code:fresh,name:'Tên mới'});
      const observed=await run(); const p={...observed.receipt.cohort_identity_candidates.find(c=>c.customer_code===fresh),attempt_id:randomUUID(),decision:'approve'};
      assert.equal(p.customer_id,null); assert.equal(await heads(fresh),undefined);
      const memory=[{id:2,entry_kind:'cohort_identity_proposal',state:'approved',context_json:JSON.stringify(p)}];
      await run(memory); assert.equal((await heads(fresh)).cohort_code,'K22');
      assert.equal((await call('lean_validate_cohort_identity_decision',p)).status,'approved');
      const stable=await heads(fresh); await run(memory); assert.deepEqual(await heads(fresh),stable);
    });
    await check('missing the saved highest cohort preserves PC but independently processes valid VH1', async () => {
      const saved = await heads(code); const lower = f.pc.grid.sheets.find(s => s.properties.title==='K22').data[0].rowData;
      lower[5].values = []; put(f.vh1,'CHANG_1',7,8,'Chưa đạt');
      const missing = await run(); assert.equal((await heads(code)).cohort_code,'K22'); assert.equal((await heads(code)).phone_raw,saved.phone_raw);
      assert(missing.receipt.issues.some(i=>i.code==='PC_COHORT_ROW_MISSING'));
      assert.equal((await db.query(`SELECT w.result_code FROM public.vh1_weekly_progress w JOIN public.enrollments e USING(enrollment_id)
        JOIN public.customers c USING(customer_id) WHERE c.customer_code=$1 AND week_number=1`,[code])).rows[0].result_code,'not_passed');
      f.pc.grid.sheets.find(s=>s.properties.title==='K21').data[0].rowData[5].values=[];
      const absent = await run(); assert(absent.receipt.issues.some(i=>i.code==='PC_CUSTOMER_ROW_MISSING')); assert.equal((await heads(code)).cohort_code,'K22');
    });
    await check('same-cohort duplicate blocks and rolls back; captured v1 retry still applies as v1', async () => {
      addPc(f.pc,{row:8,code:'COHORT_OTHER',name:'Duplicate'});
      const batch = randomUUID(); const ctx = await call('lean_get_sync_context',null,null); const bad = normalizeAndValidate([f.pc,f.vh1],ctx,f.config);
      await call('lean_register_sync_batch',batch,f.config.mapping); await call('lean_capture_sync_batch',batch,bad.envelopes);
      const fail = await call('lean_apply_sync_batch',batch); assert.equal(fail.status,'failed');
      assert.equal(fail.counts.customers_created ?? 0,0);
      f.pc.grid.sheets.find(s=>s.properties.title==='K21').data[0].rowData[7].values=[];
      f.pc.grid.sheets.find(s=>s.properties.title==='K21').data[0].rowData[8].values=[];
      const mapping={...f.config.mapping,version:'pc-vh1-v1'}; const key=randomUUID();
      const legacy=normalizeAndValidate([f.pc,f.vh1].map(s=>({...s,mapping})),{}, {...f.config,mapping});
      await call('lean_register_sync_batch',key,mapping); await call('lean_capture_sync_batch',key,legacy.envelopes);
      assert.notEqual((await call('lean_apply_sync_batch',key)).status,'failed');
    });
    await check('restricted role has eight exports and no direct core writes/internal helper execution', async () => {
      const permissions=(await db.query(`SELECT p.proname,has_function_privilege('luahoa_n8n_sync',p.oid,'EXECUTE') AS allowed
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname LIKE 'lean_%'`)).rows;
      assert.equal(permissions.filter(p=>p.allowed).length,8); assert(permissions.find(p=>p.proname==='lean_validate_cohort_identity_decision').allowed);
      assert(permissions.filter(p=>p.proname.startsWith('lean_sync_')).every(p=>!p.allowed));
      assert.equal((await db.query("SELECT has_table_privilege('luahoa_n8n_sync','public.customers','UPDATE') AS allowed")).rows[0].allowed,false);
    });
    await db.query('ROLLBACK'); const after=await verify(db); assert.deepEqual(after.counts,before.counts);
    assert.equal(failed,0);
    await saveArtifact('dev-cohort-sql-tests',{project:PROJECT,branch:BRANCHES.dev,checked_at:new Date().toISOString(),checksum,
      passed,failed,fixture_cleanup_verified:true,table_count:Object.keys(after.counts).length,counts:after.counts});
  } finally { await db.query('ROLLBACK').catch(()=>{}); await db.end(); }
});
