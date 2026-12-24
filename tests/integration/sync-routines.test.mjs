import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, verify, saveArtifact, PROJECT, BRANCHES, checksum, VERSION } from '../../src/database.mjs';
import { normalizeAndValidate } from '../../src/sync/adapter.mjs';
import { fixtures, addPc, addVh1 } from '../../demo/fixtures/sheets.mjs';

const clone = value => structuredClone(value);

test('Paired sync routines on the verified lean dev branch', async t => {
  const client = await connect('dev');
  assert.equal(client.leanTarget, 'dev');
  const before = await verify(client);
  const checks = [];
  const sql = (text, values) => client.query(text, values);
  const one = async (text, values) => (await sql(text, values)).rows[0];
  const call = async (name, values = []) => (await one(`SELECT public.${name}(${values.map((_,i)=>`$${i+1}`).join(',')}) AS value`,
    values.map((value,i)=>name==='lean_fail_sync_batch' && i===1 && Array.isArray(value) ? JSON.stringify(value) : value))).value;
  const rejectSql = async (fn, code) => {
    await sql('SAVEPOINT expected_error');
    let caught;
    try { await fn(); } catch (error) { caught = error; }
    await sql('ROLLBACK TO SAVEPOINT expected_error');
    await sql('RELEASE SAVEPOINT expected_error');
    assert(caught, 'SQL must reject this operation');
    if (code) assert.equal(caught.code, code);
  };
  const fixture = async () => {
    const suffix = randomUUID().replaceAll('-','').toUpperCase();
    const employee = await one('INSERT INTO public.employees(full_name) VALUES($1) RETURNING *', [`Sync employee ${suffix}`]);
    const sources = [];
    for (const program of ['PHO_CAP','VH1']) sources.push(await one(`INSERT INTO public.sync_sources(name,spreadsheet_id,program_id,layout_version)
      SELECT $1,$2,program_id,'fixture-v1' FROM public.programs WHERE code=$3 RETURNING *`,
    [`Sync ${program} ${suffix}`,`sync-fixture-${program}-${suffix}`,program]));
    const source = sources.map((s,i)=>({ source_id:s.source_id,spreadsheet_id:s.spreadsheet_id,
      program_code:i ? 'VH1' : 'PHO_CAP',layout_version:s.layout_version }));
    const mapping = { version:'pc-vh1-v1',sources:source,employee_aliases:{ mentor:employee.employee_id } };
    const code = `SYNC_${suffix}`;
    const customer = { customer_code:code,full_name:'Nguyễn Văn Nam',phone_raw:'0012345',email:null,zalo_ref_raw:'Nam Zalo',
      acquisition_source_raw:'FB Ads',notes_raw:'Ghi chú phổ cập',cohort_code:'K21',owner_employee_id:employee.employee_id };
    const vhCustomer = { customer_code:code,full_name:'Nguyễn Văn Nam',phone_raw:null,email:null,zalo_ref_raw:null,
      account_ref_raw:'000007',acquisition_source_raw:null,notes_raw:'Ghi chú VH1',contact_raw:'Nam Zalo / 0012345',slot:'SL001' };
    const state = { pc:[customer],vh:[vhCustomer],weekly:Array.from({length:8},(_,i)=>({ customer_code:code,slot:'SL001',week_number:i+1,
      result_code:i ? null : 'passed',mentor_employee_id:employee.employee_id,trade_note_raw:null,care_note_raw:null })),
    assessments:Array.from({length:3},(_,i)=>({customer_code:code,slot:'SL001',stage_number:i+1,result_code:i ? null : 'passed'})),
    enrollments:[{customer_code:code,slot:'SL001',zone_code:'PK1',owner_employee_id:null,investment_style:null,graduation_result:null}] };
    const envelopes = (s=state) => {
      const namePairs = [...new Set([...s.pc.map(c=>c.customer_code),...s.vh.map(c=>c.customer_code)])].sort().map(customer_code=>({customer_code,
        pc_name:s.pc.find(c=>c.customer_code===customer_code)?.full_name ?? null,
        vh1_name:s.vh.find(c=>c.customer_code===customer_code)?.full_name ?? null}));
      return source.map((item,i)=>({contract_version:'luahoa-sheet-sync-v1',source:item,mapping,
        raw:{fixture:true,notes:'No live Sheets or production data'},coverage:{complete:true},issues:[],
        normalized:{customers:clone(i?s.vh:s.pc),weekly_progress:clone(i?s.weekly:[]),stage_assessments:clone(i?s.assessments:[]),
          vh1_enrollments:clone(i?s.enrollments:[]),name_pairs:clone(namePairs)}}));
    };
    const run = async (s=state, key=randomUUID(), overrides) => {
      const env = envelopes(s);
      if (overrides) overrides(env);
      const registered = await call('lean_register_sync_batch',[key,mapping]);
      assert.equal(registered.status,'running');
      await call('lean_capture_sync_batch',[key,JSON.stringify(env)]);
      return { key,env,receipt:await call('lean_apply_sync_batch',[key]) };
    };
    const head = () => one('SELECT * FROM public.customers WHERE customer_code=$1',[code]);
    const learning = () => one(`SELECT e.*,s.code AS stage_code FROM public.enrollments e JOIN public.customers c USING(customer_id)
      JOIN public.customer_stages s ON s.customer_stage_id=e.current_stage_id
      JOIN public.programs p ON p.program_id=e.program_id WHERE c.customer_code=$1 AND p.code='VH1'`,[code]);
    return { employee,sources,source,mapping,code,state,envelopes,run,head,learning };
  };
  const check = async (name, body) => t.test(name, async () => {
    await sql('BEGIN');
    try { await body(await fixture()); checks.push({name,status:'passed'}); }
    catch (error) { checks.push({name,status:'failed',error:{name:error.name,code:error.code,message:error.message}}); throw error; }
    finally { await sql('ROLLBACK'); }
  });
  try {
    await check('Full import initializes one customer, two enrollments, eight weeks, three assessments', async f => {
      const {receipt} = await f.run();
      assert.equal(receipt.status,'succeeded'); assert.equal(receipt.runs.length,2);
      assert.equal(receipt.counts.customers_created,1); assert.equal(receipt.counts.enrollments_created,2);
      const c = await f.head(); assert.equal(c.phone_raw,'0012345'); assert.equal(c.account_ref_raw,'000007');
      const e = await f.learning(); assert.equal(e.stage_code,'021'); assert.equal(e.graduation_result,null);
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.vh1_weekly_progress WHERE enrollment_id=$1',[e.enrollment_id])).n,8);
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.vh1_stage_assessments WHERE enrollment_id=$1',[e.enrollment_id])).n,3);
    });
    await check('Same request retry and fresh identical snapshot are idempotent without timestamp churn', async f => {
      const initial = await f.run(); const c = await f.head(); const e = await f.learning();
      assert.deepEqual(await call('lean_apply_sync_batch',[initial.key]),initial.receipt);
      assert.deepEqual(await call('lean_register_sync_batch',[initial.key,f.mapping]),initial.receipt);
      assert.deepEqual(await call('lean_capture_sync_batch',[initial.key,JSON.stringify(initial.env)]),initial.receipt);
      const repeated = await f.run(); assert.equal(repeated.receipt.status,'no_change');
      assert.equal(repeated.receipt.counts.business_changes,0);
      assert.equal((await f.head()).customer_id,c.customer_id); assert.equal((await f.head()).updated_at.toISOString(),c.updated_at.toISOString());
      assert.equal((await f.learning()).updated_at.toISOString(),e.updated_at.toISOString());
    });
    await check('Captured mapping and envelope cannot change under one request', async f => {
      const key = randomUUID(); await call('lean_register_sync_batch',[key,f.mapping]);
      const env = f.envelopes(); await call('lean_capture_sync_batch',[key,JSON.stringify(env)]);
      const mutated=clone(env); mutated[0].raw.changed=true;
      await rejectSql(()=>call('lean_capture_sync_batch',[key,JSON.stringify(mutated)]),'23514');
      const mapping=clone(f.mapping); mapping.version='next-map';
      await rejectSql(()=>call('lean_register_sync_batch',[key,mapping]),'23514');
      const hashes=(await call('lean_get_sync_context',[key,null])).receipt.runs.map(r=>r.snapshot_hash);
      assert(hashes.every(h=>/^[0-9a-f]{64}$/.test(h)));
      assert.equal((await call('lean_get_sync_context',[key,null])).captured_envelopes.length,2);
    });
    await check('Registry drift fences an already captured worker', async f => {
      const key=randomUUID(); await call('lean_register_sync_batch',[key,f.mapping]);
      await call('lean_capture_sync_batch',[key,JSON.stringify(f.envelopes())]);
      await sql('UPDATE public.sync_sources SET spreadsheet_id=$2 WHERE source_id=$1',[f.sources[1].source_id,'moved-sheet']);
      await rejectSql(()=>call('lean_apply_sync_batch',[key]),'23514');
      assert.equal(await f.head(),undefined);
    });
    await check('Blocking issues on either source block the entire business batch', async f => {
      const result=await f.run(f.state,randomUUID(),env=>env[0].issues.push({severity:'blocking',code:'missing_customer_code'}));
      assert.equal(result.receipt.status,'failed'); assert(result.receipt.runs.every(r=>r.status==='failed'));
      assert.equal(await f.head(),undefined); assert.equal(result.receipt.counts.customers_created,0);
    });
    await check('Incomplete coverage cannot turn missing data into business clears', async f => {
      await f.run(); const prior=await f.head();
      const result=await f.run(f.state,randomUUID(),env=>env[1].coverage.complete=false);
      assert.equal(result.receipt.status,'failed'); assert.equal((await f.head()).updated_at.toISOString(),prior.updated_at.toISOString());
    });
    await check('Duplicate customer code, slot and weekly record are rejected', async f => {
      for (const kind of ['customer','slot','week']) {
        const state=clone(f.state);
        if(kind==='customer')state.pc.push(clone(state.pc[0]));
        if(kind==='slot')state.vh.push({...state.vh[0],customer_code:`${f.code}_OTHER`});
        if(kind==='week')state.weekly.push(clone(state.weekly[0]));
        const result=await f.run(state); assert.equal(result.receipt.status,'failed'); assert.equal(await f.head(),undefined);
      }
    });
    await check('Weekly, assessment, graduation, style and zone domains validated before any write', async f => {
      for(const [field,value] of [['result','Đạt'],['assessment','needs_support'],['style','Đạt'],['graduation','needs_support'],['zone','PK9']]) {
        const state=clone(f.state);
        if(field==='result')state.weekly[0].result_code=value;
        if(field==='assessment')state.assessments[0].result_code=value;
        if(field==='style')state.enrollments[0].investment_style=value;
        if(field==='graduation')state.enrollments[0].graduation_result=value;
        if(field==='zone')state.enrollments[0].zone_code=value;
        const result=await f.run(state); assert.equal(result.receipt.status,'failed'); assert.equal(await f.head(),undefined);
      }
    });
    await check('Unknown mentor/owner and mapping employee are blocked; no auto employees', async f => {
      const state=clone(f.state); state.weekly[0].mentor_employee_id=randomUUID();
      assert.equal((await f.run(state)).receipt.status,'failed'); assert.equal(await f.head(),undefined);
      const mapping=clone(f.mapping); mapping.employee_aliases.unknown=randomUUID();
      await rejectSql(()=>call('lean_register_sync_batch',[randomUUID(),mapping]),'23503');
    });
    await check('VH1-only and Zalo-only customers get assumed PC without invented name', async f => {
      const state=clone(f.state); state.pc=[];state.vh[0].full_name=null;
      state.vh[0].notes_raw='Zalo-only fixture';
      const result=await f.run(state);assert.equal(result.receipt.status,'succeeded');
      assert.equal((await f.head()).full_name,null);
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.enrollments WHERE customer_id=$1',[(await f.head()).customer_id])).n,2);
      const ctx=await call('lean_get_sync_context',[null,[f.code]]);
      assert(!ctx.baselines.pc_customer_codes.includes(f.code));
    });
    await check('PC source ownership survives source disappearance; nonempty owner updates and blank preserves', async f => {
      await f.run(); const original=await f.head();
      const state=clone(f.state);state.pc=[];state.vh[0].phone_raw='VH conflicting phone';
      await f.run(state);assert.equal((await f.head()).phone_raw,original.phone_raw);
      state.pc=[{...f.state.pc[0],phone_raw:'PC new phone'}]; await f.run(state);
      assert.equal((await f.head()).phone_raw,'PC new phone');
      state.pc[0].phone_raw=null;await f.run(state);assert.equal((await f.head()).phone_raw,'PC new phone');
    });
    await check('Customer notes retain manual and prior labelled content without no-op duplication', async f => {
      await f.run();let c=await f.head();
      await sql('UPDATE public.customers SET notes=$2 WHERE customer_id=$1',[c.customer_id,`Manual note\n\n${c.notes}`]);
      const prior=(await f.head()).notes;
      await f.run();assert.equal((await f.head()).notes,prior);
      const state=clone(f.state);state.pc[0].notes_raw='New PC note';await f.run(state);
      c=await f.head();assert(c.notes.includes('Manual note'));assert(c.notes.includes('Ghi chú phổ cập'));assert(c.notes.includes('New PC note'));
      assert.equal(c.notes.split('[VH1]').length-1,1);assert.equal(c.notes.split('[Liên hệ VH1]').length-1,1);
    });
    await check('Profile A to B to A re-applies against current DB rather than skipping a seen hash', async f => {
      await f.run();const customerId=(await f.head()).customer_id;
      const state=clone(f.state);state.pc[0].phone_raw='B';await f.run(state);assert.equal((await f.head()).phone_raw,'B');
      const reverted=await f.run();assert.equal(reverted.receipt.status,'succeeded');
      assert.equal((await f.head()).phone_raw,'0012345');assert.equal((await f.head()).customer_id,customerId);
    });
    await check('Mapping-version change reprocesses immutable captures as a fresh request', async f => {
      await f.run();f.mapping.version='pc-vh1-v2';
      // v2 requires real captured GridData, rather than relabelling the synthetic v1 envelope.
      const mapped=fixtures({employeeAliases:{mentor:f.employee.employee_id}}),mapping={...f.mapping,pc_owner_column_index:10};
      addPc(mapped.pc,{code:f.code,name:'Nguyễn Văn Nam',phone:'new mapping value'});addVh1(mapped.vh1,{code:f.code,name:'Nguyễn Văn Nam'});
      const inputs=[mapped.pc,mapped.vh1].map((s,i)=>({...s,source:f.source[i],mapping,
        metadata:{...s.metadata,spreadsheetId:f.source[i].spreadsheet_id},grid:{...s.grid,spreadsheetId:f.source[i].spreadsheet_id}}));
      const normalized=normalizeAndValidate(inputs,{}, {mapping});assert(normalized.can_apply);
      const key=randomUUID();await call('lean_register_sync_batch',[key,mapping]);await call('lean_capture_sync_batch',[key,JSON.stringify(normalized.envelopes)]);
      const receipt=await call('lean_apply_sync_batch',[key]);assert.equal(receipt.status,'succeeded');assert.equal((await f.head()).phone_raw,'new mapping value');
      assert(receipt.runs.every(r=>r.mapping_version==='pc-vh1-v2'));
    });
    await check('Historical slot binding survives disappearance and rejects reuse/rebinding', async f => {
      await f.run(); const blank={pc:[],vh:[],weekly:[],assessments:[],enrollments:[]}; await f.run(blank);
      const state=clone(f.state);const other=`${f.code}_OTHER`;
      for(const array of [state.pc,state.vh,state.weekly,state.assessments,state.enrollments])for(const item of array)item.customer_code=other;
      const reused=await f.run(state);assert.equal(reused.receipt.status,'failed');assert(reused.receipt.issues.some(i=>i.code==='slot_reused'));
      const moved=clone(f.state);for(const array of [moved.vh,moved.weekly,moved.assessments,moved.enrollments])for(const item of array)item.slot='SL002';
      assert.equal((await f.run(moved)).receipt.status,'failed');
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.customers WHERE customer_code=$1',[other])).n,0);
    });
    await check('Same slot across stages remains valid; source learning rows must match roster', async f => {
      const good=await f.run();assert.equal(good.receipt.status,'succeeded');
      const bad=clone(f.state);bad.weekly[2].slot='SL099';
      assert.equal((await f.run(bad)).receipt.status,'failed');
    });
    await check('Blank present weekly fields clear, absent learning row preserves, stage uses final DB state', async f => {
      const state=clone(f.state);state.weekly[4].trade_note_raw='HPG';await f.run(state);assert.equal((await f.learning()).stage_code,'025');
      const missing=clone(state);missing.weekly=missing.weekly.filter(w=>w.week_number!==5);await f.run(missing);assert.equal((await f.learning()).stage_code,'025');
      state.weekly[4].trade_note_raw=null;state.weekly[0].result_code=null;await f.run(state);assert.equal((await f.learning()).stage_code,'020');
      state.weekly[3].care_note_raw='Care note';await f.run(state);assert.equal((await f.learning()).stage_code,'024');
    });
    await check('Assessments, style and graduation do not imply weekly progress/stage', async f => {
      const state=clone(f.state);state.weekly[0].result_code=null;
      state.assessments[2].result_code='passed';state.enrollments[0].graduation_result='passed';state.enrollments[0].investment_style='ETF VN30';
      await f.run(state);const e=await f.learning();assert.equal(e.stage_code,'020');assert.equal(e.graduation_result,'passed');
      state.enrollments[0].graduation_result=null;state.enrollments[0].investment_style=null;state.assessments[2].result_code=null;await f.run(state);
      const cleared=await f.learning();assert.equal(cleared.graduation_result,null);assert.equal(cleared.investment_style,null);
    });
    await check('Source names differing only by whitespace/case do not propose review', async f => {
      f.state.vh[0].full_name='  NGUYỄN   VĂN NAM  ';const result=await f.run();assert.deepEqual(result.receipt.name_candidates,[]);
    });
    await check('Different names preserve PC initially, then explicit approval survives daily sync', async f => {
      f.state.vh[0].full_name='Nguyễn Văn Nam đầy đủ';
      const first=await f.run();assert.equal(first.receipt.name_candidates.length,1);
      assert.equal((await f.head()).full_name,f.state.pc[0].full_name);
      const proposal={...first.receipt.name_candidates[0],attempt_id:randomUUID()};
      assert.equal((await call('lean_apply_name_decision',[proposal])).status,'applied');
      assert.equal((await call('lean_apply_name_decision',[proposal])).status,'already_applied');
      const repeated=await f.run();assert.equal((await f.head()).full_name,f.state.vh[0].full_name);assert.deepEqual(repeated.receipt.name_candidates,[]);
    });
    await check('Unrelated profile edits allow approval; independent DB fullname edits invalidate it', async f => {
      f.state.vh[0].full_name='Candidate'; const first=await f.run();const proposal={...first.receipt.name_candidates[0],attempt_id:randomUUID()};
      await sql("UPDATE public.customers SET phone_raw='manual edit',notes='manual note' WHERE customer_code=$1",[f.code]);
      assert.equal((await call('lean_apply_name_decision',[proposal])).status,'applied');
      const other=clone(f.state);other.vh[0].full_name='Candidate 2';const next=await f.run(other);
      const proposal2={...next.receipt.name_candidates[0],attempt_id:randomUUID()};
      await sql("UPDATE public.customers SET full_name='Independent manual name' WHERE customer_code=$1",[f.code]);
      assert.equal((await call('lean_apply_name_decision',[proposal2])).status,'stale');
    });
    await check('Reject leaves DB name unchanged and reviewed history survives Data Table absence', async f => {
      f.state.vh[0].full_name='Candidate';const first=await f.run();const proposal={...first.receipt.name_candidates[0],attempt_id:randomUUID(),decision:'reject'};
      assert.equal((await call('lean_apply_name_decision',[proposal])).status,'rejected');
      const state=clone(f.state);state.pc[0].full_name='Changed PC name';await f.run(state);assert.equal((await f.head()).full_name,f.state.pc[0].full_name);
      assert((await call('lean_get_sync_context',[null,[f.code]])).baselines.reviewed_customer_codes.includes(f.code));
    });
    await check('Delayed approval is stale after source A to B to A even when latest names match', async f => {
      f.state.vh[0].full_name='Candidate A';const first=await f.run();const proposal={...first.receipt.name_candidates[0],attempt_id:randomUUID()};
      const b=clone(f.state);b.vh[0].full_name='Candidate B';await f.run(b);await f.run();
      const result=await call('lean_apply_name_decision',[proposal]);assert.equal(result.status,'stale');assert.equal(result.reason,'source_pair_changed_or_disappeared');
      assert.equal((await f.head()).full_name,f.state.pc[0].full_name);
    });
    await check('Source disappearance or blank name permanently invalidates that pending attempt', async f => {
      f.state.vh[0].full_name='Candidate A';const first=await f.run();const proposal={...first.receipt.name_candidates[0],attempt_id:randomUUID()};
      const gone=clone(f.state);gone.vh=[];gone.weekly=[];gone.assessments=[];gone.enrollments=[];await f.run(gone);await f.run();
      assert.equal((await call('lean_apply_name_decision',[proposal])).status,'stale');
      const fresh=await f.run();const p2={...fresh.receipt.name_candidates[0],attempt_id:randomUUID()};
      const empty=clone(f.state);empty.pc[0].full_name=null;await f.run(empty);await f.run();
      assert.equal((await call('lean_apply_name_decision',[p2])).status,'stale');
    });
    await check('Forged proposal candidate/key and forged captured name pairs cannot change fullname', async f => {
      f.state.vh[0].full_name='Candidate';const first=await f.run();const proposal={...first.receipt.name_candidates[0],attempt_id:randomUUID()};
      assert.equal((await call('lean_apply_name_decision',[{...proposal,candidate_name:'Forged'}])).status,'stale');
      assert.equal((await call('lean_apply_name_decision',[{...proposal,proposal_key:'f'.repeat(64)}])).status,'stale');
      const bad=await f.run(f.state,randomUUID(),env=>env.forEach(e=>e.normalized.name_pairs[0].vh1_name='Forged'));
      assert.equal(bad.receipt.status,'failed');
    });
    await check('Active main lease defers name callback; overlap register creates no competing runs', async f => {
      f.state.vh[0].full_name='Candidate';const first=await f.run();const proposal={...first.receipt.name_candidates[0],attempt_id:randomUUID()};
      const active=randomUUID();await call('lean_register_sync_batch',[active,f.mapping]);
      const contender=randomUUID();assert.equal((await call('lean_register_sync_batch',[contender,f.mapping])).status,'busy');
      assert.equal((await call('lean_apply_name_decision',[proposal])).status,'busy');
      await call('lean_fail_sync_batch',[active,[{severity:'blocking',code:'fixture_cancel'}]]);
      assert.equal((await call('lean_apply_name_decision',[proposal])).status,'applied');
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.sync_runs WHERE request_key=$1',[contender])).n,0);
    });
    await check('Two database sessions share the same transaction lock for register, context and callback', async f => {
      const worker=await connect('dev');
      try {
        await worker.query('BEGIN');await worker.query("SET LOCAL lock_timeout='150ms'");
        await sql('SAVEPOINT lock_owner');
        await call('lean_register_sync_batch',[randomUUID(),f.mapping]);
        assert.equal((await worker.query('SELECT pg_try_advisory_xact_lock(721003,904117) AS acquired')).rows[0].acquired,false);
        for(const [routine,params] of [['lean_register_sync_batch',[randomUUID(),f.mapping]],
          ['lean_get_sync_context',[null,null]],['lean_apply_name_decision',[{}]]]) {
          await worker.query('SAVEPOINT contending_worker');
          await assert.rejects(()=>worker.query(`SELECT public.${routine}(${params.map((_,i)=>`$${i+1}`).join(',')})`,params),
            error=>error.code==='55P03');
          await worker.query('ROLLBACK TO SAVEPOINT contending_worker');
        }
        await sql('ROLLBACK TO SAVEPOINT lock_owner');
        assert.equal((await worker.query('SELECT pg_try_advisory_xact_lock(721003,904117) AS acquired')).rows[0].acquired,true);
      } finally { await worker.query('ROLLBACK').catch(()=>{});await worker.end(); }
    });
    await check('Expired run is fenced, superseded as a pair, and never resurrected', async f => {
      const expired=randomUUID();
      for(const source of f.sources)await sql(`INSERT INTO public.sync_runs(source_id,request_key,mapping_version,counts,started_at)
        VALUES($1,$2,$3,$4,clock_timestamp()-interval '11 minutes')`,[source.source_id,expired,f.mapping.version,{registered_mapping:f.mapping}]);
      await rejectSql(()=>call('lean_apply_sync_batch',[expired]),'55000');
      const fresh=randomUUID();assert.equal((await call('lean_register_sync_batch',[fresh,f.mapping])).status,'running');
      const old=await call('lean_apply_sync_batch',[expired]);assert.equal(old.status,'failed');assert(old.runs.every(r=>r.status==='failed'));
      assert.equal((await call('lean_register_sync_batch',[expired,f.mapping])).status,'failed');
      await rejectSql(()=>call('lean_capture_sync_batch',[expired,JSON.stringify(f.envelopes())]),'55000');
      assert.equal(await f.head(),undefined);
    });
    await check('Late failure reporter cannot downgrade successful commit or overwrite terminal failure', async f => {
      const first=await f.run();assert.deepEqual(await call('lean_fail_sync_batch',[first.key,[{severity:'blocking',code:'late_timeout'}]]),first.receipt);
      const failed=await f.run(f.state,randomUUID(),env=>env[0].issues.push({severity:'blocking',code:'fixture_block'}));
      assert.deepEqual(await call('lean_fail_sync_batch',[failed.key,[{severity:'blocking',code:'later_error'}]]),failed.receipt);
    });
    await check('Failure between business writes rolls them back while keeping failed captured receipts', async f => {
      await sql(`CREATE FUNCTION pg_temp.sync_test_fail() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN RAISE EXCEPTION 'Injected failure after profile/enrollment inserts' USING ERRCODE='23514'; END; $body$`);
      await sql('CREATE TRIGGER sync_test_fail BEFORE UPDATE ON public.vh1_weekly_progress FOR EACH ROW EXECUTE FUNCTION pg_temp.sync_test_fail()');
      const first=await f.run();assert.equal(first.receipt.status,'failed');assert(first.receipt.issues.some(i=>i.code==='database_apply_rejected'));
      assert.equal(await f.head(),undefined);
      assert.equal((await one('SELECT count(*)::integer AS n FROM public.sync_runs WHERE request_key=$1 AND raw_snapshot IS NOT NULL',[first.key])).n,2);
    });
    await check('Sync role can execute only eight exports; cannot write core, binding or audit', async () => {
      const relation=(await sql(`SELECT c.relname,has_table_privilege('luahoa_n8n_sync',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS writable
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'`)).rows;
      assert.equal(relation.length,9);assert(relation.every(r=>!r.writable));
      const functions=(await sql(`SELECT p.proname,p.prosecdef,has_function_privilege('luahoa_n8n_sync',p.oid,'EXECUTE') AS callable,
        p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname LIKE 'lean_%'`)).rows;
      const callable=functions.filter(f=>f.callable);assert.equal(callable.length,8);assert(callable.every(f=>f.prosecdef));
      assert(callable.every(f=>f.proconfig.includes('search_path=pg_catalog, public')));
      assert(functions.filter(f=>f.proname.startsWith('lean_sync_')).every(f=>!f.callable));
      const publicGrants=await one(`SELECT count(*)::integer AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace,
        LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname='public' AND p.proname LIKE 'lean_%' AND a.grantee=0`);
      assert.equal(publicGrants.n,0);
    });
    await t.test('Concurrent workers retry after real commit and concurrent approvals change fullname once',async()=>{
      const name='Concurrent workers retry after real commit and concurrent approvals change fullname once';
      let f;const worker=await connect('dev');
      const remote=async(name,values)=>(await worker.query(`SELECT public.${name}(${values.map((_,i)=>`$${i+1}`).join(',')}) AS value`,values)).rows[0].value;
      try {
        await sql('BEGIN');f=await fixture();f.state.vh[0].full_name='Concurrent candidate';await sql('COMMIT');
        const key=randomUUID();const registrations=await Promise.all([
          call('lean_register_sync_batch',[key,f.mapping]),remote('lean_register_sync_batch',[key,f.mapping])]);
        assert(registrations.every(r=>r.status==='running'));
        assert.deepEqual(registrations[0].runs.map(r=>r.sync_run_id),registrations[1].runs.map(r=>r.sync_run_id));
        const env=JSON.stringify(f.envelopes());await Promise.all([call('lean_capture_sync_batch',[key,env]),remote('lean_capture_sync_batch',[key,env])]);
        const receipts=await Promise.all([call('lean_apply_sync_batch',[key]),remote('lean_apply_sync_batch',[key])]);
        assert(receipts.every(r=>r.status==='succeeded'));assert.deepEqual(receipts[0],receipts[1]);
        assert.equal(receipts[0].counts.customers_created,1);assert.equal(receipts[0].counts.enrollments_created,2);
        assert.deepEqual(await call('lean_fail_sync_batch',[key,[{severity:'blocking',code:'post_commit_timeout'}]]),receipts[0]);
        const proposal={...receipts[0].name_candidates[0],attempt_id:randomUUID()};
        const approved=await Promise.all([call('lean_apply_name_decision',[proposal]),remote('lean_apply_name_decision',[proposal])]);
        assert.deepEqual(approved.map(r=>r.status).sort(),['already_applied','applied']);
        assert.equal((await f.head()).full_name,'Concurrent candidate');
        checks.push({name,status:'passed'});
      } catch(error) { checks.push({name,status:'failed',error:{name:error.name,code:error.code,message:error.message}});throw error; }
      finally {
        await worker.end();await sql('ROLLBACK');
        if(f) {
          await sql('BEGIN');
          try {
            for(const table of ['vh1_weekly_progress','vh1_stage_assessments'])await sql(`DELETE FROM public.${table} child USING public.enrollments e,public.customers c
              WHERE child.enrollment_id=e.enrollment_id AND e.customer_id=c.customer_id AND c.customer_code=$1`,[f.code]);
            await sql('DELETE FROM public.enrollments e USING public.customers c WHERE e.customer_id=c.customer_id AND c.customer_code=$1',[f.code]);
            await sql('DELETE FROM public.customers WHERE customer_code=$1',[f.code]);
            await sql('DELETE FROM public.sync_runs WHERE source_id=ANY($1::uuid[])',[f.sources.map(s=>s.source_id)]);
            await sql('DELETE FROM public.sync_sources WHERE source_id=ANY($1::uuid[])',[f.sources.map(s=>s.source_id)]);
            await sql('DELETE FROM public.employees WHERE employee_id=$1',[f.employee.employee_id]);
            await sql('COMMIT');
          }catch(error){await sql('ROLLBACK');throw error;}
        }
      }
    });
    const after=await verify(client);assert.deepEqual(after.counts,before.counts,'Sync test fixture leaked');
    await saveArtifact('dev-sync-tests',{project:PROJECT,branch:BRANCHES.dev,checked_at:new Date().toISOString(),checksum,version:VERSION,
      passed:checks.filter(c=>c.status==='passed').length,failed:checks.filter(c=>c.status==='failed').length,checks,
      fixture_cleanup_verified:true,counts:after.counts});
  } finally { await client.query('ROLLBACK').catch(()=>{});await client.end(); }
});
