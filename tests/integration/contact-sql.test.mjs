import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {connect,verify,saveArtifact,PROJECT,BRANCHES,checksum} from '../../src/database.mjs';
import {normalizeAndValidate} from '../../src/sync/adapter.mjs';
import {contactObservations,contactPhoneKey,contactEmailKey} from '../../src/sync/contact-identity.mjs';
import {fixtures,addPc,addVh1,put,errorCell} from '../../demo/fixtures/sheets.mjs';
import {registerSources} from './support.mjs';

test('Contact v3 SQL: authoritative quarantine, pair decisions, immutable recovery and clean fixtures',async t=>{
 const db=await connect('dev'),before=await verify(db);let passed=0,failed=0;
 const call=async(name,...values)=>{
  await db.query('SET LOCAL ROLE luahoa_n8n_sync');
  try{return (await db.query(`SELECT public.${name}(${values.map((_,i)=>`$${i+1}`).join(',')}) AS r`,values.map(v=>v!==null&&typeof v==='object'?JSON.stringify(v):v))).rows[0].r;}
  finally{await db.query('RESET ROLE').catch(()=>{});}
 };
 const fnew=()=>{const f=fixtures({employeeAliases:{}});f.config.mapping.version='pc-vh1-v3';return f;};
 const head=async code=>(await db.query('SELECT to_jsonb(c) AS r FROM public.customers c WHERE customer_code=$1',[code])).rows[0]?.r;
 const codes=async()=>(await db.query('SELECT customer_code FROM public.customers ORDER BY customer_code')).rows.map(x=>x.customer_code);
 const run=async(f,memory=[],edit=null)=>{
  const key=randomUUID(),ctx=await call('lean_get_sync_context',null,null);
  const batch=normalizeAndValidate([f.pc,f.vh1],{...ctx,memory_rows:memory},f.config);
  if(edit)edit(batch);
  await call('lean_register_sync_batch',key,f.config.mapping);await call('lean_capture_sync_batch',key,batch.envelopes);
  const receipt=await call('lean_apply_sync_batch',key);
  assert.notEqual(receipt.status,'failed',JSON.stringify(receipt.issues));return{key,batch,receipt};
 };
 const proposal=r=>({...r.receipt.contact_identity_candidates[0],attempt_id:randomUUID(),decision:'approve'});
 const memory=p=>[{id:100,entry_kind:'contact_identity_proposal',state:'approved',context_json:JSON.stringify(p)}];
 const check=async(name,fn)=>t.test(name,async()=>{
  await db.query('SAVEPOINT contact_case');
  try{await fn();passed++;}catch(error){failed++;throw error;}finally{await db.query('ROLLBACK TO SAVEPOINT contact_case');await db.query('RELEASE SAVEPOINT contact_case');}
 });
 try{
  await db.query('BEGIN');await db.query('GRANT luahoa_n8n_sync TO portfolio WITH SET TRUE');
  await registerSources(db,fixtures().config.mapping.sources);
  await check('SQL and JS normalize contact keys identically without rewriting stored text',async()=>{
   for(const value of ['+84 (912) 345-678','0084912345678','0912345678','\u00a0+84\u2003912\uFEFF345678\r','Zalo 0912345678','',null])assert.equal((await db.query('SELECT public.lean_sync_contact_phone($1) AS v',[value])).rows[0].v,contactPhoneKey(value));
   for(const value of [' A.B+tag@Example.COM ','\r\nA.B+tag@Example.COM\r','\u00a0A.B+tag@Example.COM\uFEFF','a\u2003b@example.com','không có','',null])assert.equal((await db.query('SELECT public.lean_sync_contact_email($1) AS v',[value])).rows[0].v,contactEmailKey(value));
  });
  await check('CR/tab/Unicode whitespace in stored or source email has the same identity evidence in JS and SQL',async()=>{
   await db.query("INSERT INTO public.customers(customer_code,full_name,email) VALUES('CONTACT_OLD',E'  Anh\\r Nam  ',E' \tperson@example.com\\r')");
   const rows=[{customer_code:'CONTACT_NEW',full_name:'Anh Nam',phone_raw:null,email:'PERSON@example.com\r',source_id:'fixture',source_sheet_id:1,source_row:6}];
   const people=(await db.query('SELECT customer_code,customer_id,full_name,phone_raw,email FROM public.customers')).rows;
   const js=contactObservations(rows,people),sql=(await db.query('SELECT public.lean_sync_contact_observe($1::jsonb) AS r',[JSON.stringify(rows)])).rows[0].r;
   assert.equal(js.length,1);assert.deepEqual(js.map(x=>x.contact_group),sql.map(x=>x.contact_group));
  });
  await check('same-batch duplicates are withheld while another customer commits and raw capture remains complete',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});addPc(f.pc,{row:8,code:'CONTACT_GOOD',phone:'0987654321'});addVh1(f.vh1,{code:'CONTACT_B'});
   const r=await run(f);assert.deepEqual(await codes(),['CONTACT_GOOD']);assert.equal(r.receipt.contact_identity_candidates.length,1);
   assert.deepEqual(r.receipt.counts.contact_identity_skipped_codes,['CONTACT_A','CONTACT_B']);
   assert.equal(+(await db.query('SELECT count(*) AS n FROM public.vh1_weekly_progress')).rows[0].n,0);
   const capture=(await db.query('SELECT raw_snapshot FROM public.sync_runs WHERE request_key=$1 AND source_id=$2',[r.key,f.pc.source.source_id])).rows[0].raw_snapshot;
   assert.equal(capture.normalized.contact_source_rows.length,3);assert(capture.raw.grid.sheets.length>0);
  });
  await check('new code colliding with a DB-only old code cannot create a duplicate or modify the original',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_OLD'});await run(f);const old=await head('CONTACT_OLD');
   put(f.pc,'K21',6,1,'CONTACT_NEW');addVh1(f.vh1,{code:'CONTACT_NEW'});
   const r=await run(f);assert.equal(await head('CONTACT_NEW'),undefined);assert.deepEqual(await head('CONTACT_OLD'),old);
   assert.deepEqual(r.receipt.counts.contact_identity_skipped_codes,['CONTACT_NEW','CONTACT_OLD']);
  });
  await check('different-person decision is nonmutating, applies next batch and binds newly created UUIDs',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const first=await run(f),p=proposal(first);
   assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'approved');assert.deepEqual(await codes(),[]);
   const r=await run(f,memory(p));assert.deepEqual(await codes(),['CONTACT_A','CONTACT_B']);assert.equal(r.receipt.counts.contact_identity_pending,0);
   assert.equal(r.receipt.counts.contact_identity_bindings.length,2);
   assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'approved');
   const stable=await head('CONTACT_A');const noop=await run(f,memory(p));assert.equal(noop.receipt.status,'no_change');assert.equal(noop.receipt.counts.contact_identity_pending,0);assert.deepEqual(await head('CONTACT_A'),stable);
   assert.deepEqual(await call('lean_apply_sync_batch',first.key),first.receipt,'Terminal pending receipt remains unchanged');
  });
  await check('same-person/rejected decision does not create either record or perform a merge',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const p={...proposal(await run(f)),decision:'reject'};
   assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'rejected');
   await run(f,[{...memory(p)[0],state:'rejected'}]);assert.deepEqual(await codes(),[]);
  });
  await check('pair exception does not authorize a third code; connected group remains intact',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const p=proposal(await run(f));await run(f,memory(p));
   const oldA=await head('CONTACT_A'),oldB=await head('CONTACT_B');addPc(f.pc,{row:8,code:'CONTACT_C'});
   const r=await run(f,memory(p));assert.equal(await head('CONTACT_C'),undefined);assert.deepEqual(await head('CONTACT_A'),oldA);assert.deepEqual(await head('CONTACT_B'),oldB);
   assert.deepEqual(r.receipt.counts.contact_identity_skipped_codes,['CONTACT_A','CONTACT_B','CONTACT_C']);
  });
  await check('phone/email pointing to different people display both and freeze all group members',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A',phone:'0911111111'});put(f.pc,'K21',6,4,'first@example.com');
   addPc(f.pc,{row:7,code:'CONTACT_B',phone:'0922222222'});put(f.pc,'K21',7,4,'second@example.com');
   addPc(f.pc,{row:8,code:'CONTACT_C',phone:'0911111111'});put(f.pc,'K21',8,4,'second@example.com');
   const r=await run(f);assert.equal(r.receipt.contact_identity_candidates.length,2);assert.deepEqual(await codes(),[]);
   assert(r.receipt.contact_identity_candidates.every(p=>p.group_codes.length===3));
  });
  await check('name-only matches and the same code across cohorts are not contact duplicates',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{title:'K22',code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B',phone:'0987654321'});
   const r=await run(f);assert.equal(r.receipt.contact_identity_candidates.length,0);assert.deepEqual(await codes(),['CONTACT_A','CONTACT_B']);
   assert.equal((await db.query("SELECT e.cohort_code FROM public.enrollments e JOIN public.customers c USING(customer_id) WHERE c.customer_code='CONTACT_A'")).rows[0].cohort_code,'K22');
  });
  await check('source position, notes and cohort do not invalidate a different-person exception',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const p=proposal(await run(f));
   const values=f.pc.grid.sheets.find(s=>s.properties.title==='K21').data[0].rowData[6].values;
   f.pc.grid.sheets.find(s=>s.properties.title==='K21').data[0].rowData[6].values=[];
   for(let i=0;i<values.length;i++)put(f.pc,'K22',9,i,values[i]);put(f.pc,'K22',9,7,'New note');
   const r=await run(f,memory(p));assert.equal(r.receipt.counts.contact_identity_pending,0);assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'approved');
  });
  await check('A to B to A name observations make the old approval stale',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const p=proposal(await run(f));
   put(f.pc,'K21',7,2,'Tên tạm khác');await run(f,memory(p));put(f.pc,'K21',7,2,'Nguyễn Minh');await run(f,memory(p));
   assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'stale');assert.deepEqual(await codes(),[]);
  });
  await check('SQL independently quarantines a conflict that appeared after preview',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_NEW'});
   const context=await call('lean_get_sync_context',null,null),batch=normalizeAndValidate([f.pc,f.vh1],context,f.config),key=randomUUID();
   assert.equal(batch.normalized.customers.length,1);
   await db.query("INSERT INTO public.customers(customer_code,full_name,phone_raw) VALUES('CONTACT_OLD','Nguyễn Minh','0912345678')");
   await call('lean_register_sync_batch',key,f.config.mapping);await call('lean_capture_sync_batch',key,batch.envelopes);const r=await call('lean_apply_sync_batch',key);
   assert.notEqual(r.status,'failed');assert.equal(await head('CONTACT_NEW'),undefined);assert.equal(r.contact_identity_candidates.length,1);
  });
  await check('tampered pre-write mask cannot bypass SQL; forged exemption is not accepted',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});
   const r=await run(f,[],batch=>{for(const e of batch.envelopes){e.normalized.customers=e.normalized.contact_prepared_payload.customers;e.normalized.contact_skipped_customer_codes=[];e.normalized.contact_identity_decisions=[{review_type:'contact_identity',customer_codes:['CONTACT_A','CONTACT_B'],proposal_key:'forged',observed_run_id:randomUUID(),attempt_id:randomUUID()}];}});
   assert.deepEqual(await codes(),[]);assert.equal(r.receipt.contact_identity_candidates.length,1);
  });
  await check('truly blank PC codes warn and skip, while formula errors still fail',async()=>{
   const f=fnew();addPc(f.pc,{code:''});addPc(f.pc,{row:7,code:'CONTACT_GOOD',phone:'0987654321'});
   const r=await run(f);assert.deepEqual(await codes(),['CONTACT_GOOD']);assert(r.receipt.issues.some(i=>i.code==='MISSING_CUSTOMER_CODE'&&i.severity==='warning'));
   put(f.pc,'K21',6,1,errorCell());assert.equal(normalizeAndValidate([f.pc,f.vh1],{},f.config).can_apply,false);
  });
  await check('callback reports busy during another active batch and role has only eight routine exports',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const p=proposal(await run(f));
   await call('lean_register_sync_batch',randomUUID(),f.config.mapping);assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'busy');
   const perms=(await db.query("SELECT p.proname,has_function_privilege('luahoa_n8n_sync',p.oid,'EXECUTE') AS allowed FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname LIKE 'lean_%'")).rows;
   assert.equal(perms.filter(p=>p.allowed).length,8);assert(perms.filter(p=>p.proname.startsWith('lean_sync_')).every(p=>!p.allowed));
   assert.equal((await db.query("SELECT has_table_privilege('luahoa_n8n_sync','public.customers','UPDATE') AS allowed")).rows[0].allowed,false);
  });
  await check('a customer deleted and recreated with a new UUID cannot inherit an old contact exception',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const p=proposal(await run(f));await run(f,memory(p));
   const old=await head('CONTACT_A');await db.query('DELETE FROM public.enrollments WHERE customer_id=$1',[old.customer_id]);await db.query('DELETE FROM public.customers WHERE customer_id=$1',[old.customer_id]);
   await db.query("INSERT INTO public.customers(customer_code,full_name,phone_raw) VALUES('CONTACT_A','Nguyễn Minh','0912345678')");
   const replacement=await head('CONTACT_A');assert.notEqual(replacement.customer_id,old.customer_id);
   assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'stale');const r=await run(f,memory(p));
   assert.equal(r.receipt.counts.contact_identity_pending,1);assert.deepEqual(await head('CONTACT_A'),replacement);
  });
  await check('a changed complete failed capture prevents A to B to A from reusing a decision',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_A'});addPc(f.pc,{row:7,code:'CONTACT_B'});const p=proposal(await run(f));
   put(f.pc,'K21',7,2,'Tên tạm B');const changed=normalizeAndValidate([f.pc,f.vh1],await call('lean_get_sync_context',null,null),f.config),key=randomUUID();
   await call('lean_register_sync_batch',key,f.config.mapping);await call('lean_capture_sync_batch',key,changed.envelopes);
   await call('lean_fail_sync_batch',key,[{code:'fixture-stop',severity:'blocking'}]);put(f.pc,'K21',7,2,'Nguyễn Minh');await run(f,memory(p));
   assert.equal((await call('lean_validate_contact_identity_decision',p)).status,'stale');assert.deepEqual(await codes(),[]);
  });
  await check('a late v3 business error rolls back customer, enrollments and prior weekly updates atomically',async()=>{
   const f=fnew();addPc(f.pc,{code:'CONTACT_ROLLBACK'});addVh1(f.vh1,{code:'CONTACT_ROLLBACK'});put(f.vh1,'CHANG_1',7,8,'Đạt');put(f.vh1,'CHANG_1',7,12,'Đạt');
   await db.query("CREATE FUNCTION pg_temp.contact_rollback_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.week_number=2 THEN RAISE EXCEPTION 'fixture rollback'; END IF; RETURN NEW; END $$");
   await db.query('CREATE TRIGGER contact_fixture_rollback BEFORE UPDATE ON public.vh1_weekly_progress FOR EACH ROW EXECUTE FUNCTION pg_temp.contact_rollback_guard()');
   const normalized=normalizeAndValidate([f.pc,f.vh1],await call('lean_get_sync_context',null,null),f.config),key=randomUUID();
   await call('lean_register_sync_batch',key,f.config.mapping);await call('lean_capture_sync_batch',key,normalized.envelopes);const r=await call('lean_apply_sync_batch',key);
   assert.equal(r.status,'failed');assert.deepEqual(await codes(),[]);assert.equal(+(await db.query('SELECT count(*) AS n FROM public.enrollments')).rows[0].n,0);
   assert.equal(+(await db.query('SELECT count(*) AS n FROM public.vh1_weekly_progress')).rows[0].n,0);
   assert.deepEqual(await call('lean_apply_sync_batch',key),r,'Failed terminal receipt is immutable');
  });
  await db.query('ROLLBACK');const after=await verify(db);assert.deepEqual(after.counts,before.counts);assert.equal(failed,0);
  await saveArtifact('dev-contact-sql-tests',{project:PROJECT,branch:BRANCHES.dev,checked_at:new Date().toISOString(),checksum,passed,failed,fixture_cleanup_verified:true,table_count:9,counts:after.counts});
 }finally{await db.query('ROLLBACK').catch(()=>{});await db.end();}
});
