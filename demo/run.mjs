import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {normalizeAndValidate} from '../src/sync/adapter.mjs';
import {demoInput,EMPLOYEE_ID} from './input.mjs';
import {put,errorCell} from './fixtures/sheets.mjs';
const f=demoInput(),normal=normalizeAndValidate([f.pc,f.vh1],{},f.config);
assert(normal.can_apply,JSON.stringify(normal.issues));
const codes=new Set(normal.normalized.customers.map(c=>c.customer_code));
const invalid=demoInput();put(invalid.pc,'K21',6,1,errorCell('REF','Synthetic formula failure'));
const blocked=normalizeAndValidate([invalid.pc,invalid.vh1],{},invalid.config);
assert.equal(blocked.can_apply,false);
console.log(JSON.stringify({mode:'synthetic-offline',customerCodes:[...codes].sort(),sourceEnvelopes:normal.envelopes.length,weeklyRows:normal.normalized.weekly_progress.length,assessmentRows:normal.normalized.stage_assessments.length,blockingIssues:normal.issues.filter(i=>i.severity==='blocking').length,formulaFailureBlocked:!blocked.can_apply},null,2));
if(process.argv.includes('--database')){
 const {connect,migrate}=await import('../src/database.mjs');const db=await connect();
 try{
  await migrate(db);
  await db.query('GRANT luahoa_n8n_sync TO portfolio WITH SET TRUE');
  await db.query('INSERT INTO public.employees(employee_id,full_name) VALUES($1,$2) ON CONFLICT DO NOTHING',[EMPLOYEE_ID,'Mentor Demo']);
  for(const s of f.config.mapping.sources)await db.query(`INSERT INTO public.sync_sources(source_id,name,spreadsheet_id,program_id,layout_version)
    SELECT $1,$2,$3,program_id,$4 FROM public.programs WHERE code=$5 ON CONFLICT(source_id) DO NOTHING`,[s.source_id,'Demo '+s.program_code,s.spreadsheet_id,s.layout_version,s.program_code]);
  const call=async(name,args)=>{await db.query('SET ROLE luahoa_n8n_sync');try{return(await db.query(`SELECT public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) result`,args.map(v=>v!==null&&typeof v==='object'?JSON.stringify(v):v))).rows[0].result;}finally{await db.query('RESET ROLE');}};
  const run=async()=>{const context=await call('lean_get_sync_context',[null,null]);const prepared=normalizeAndValidate([f.pc,f.vh1],context,f.config);assert(prepared.can_apply,JSON.stringify(prepared.issues));const key=randomUUID();await call('lean_register_sync_batch',[key,f.config.mapping]);await call('lean_capture_sync_batch',[key,prepared.envelopes]);return{key,receipt:await call('lean_apply_sync_batch',[key])};};
  const first=await run();assert(['succeeded','no_change'].includes(first.receipt.status));
  assert.deepEqual(await call('lean_apply_sync_batch',[first.key]),first.receipt);
  const again=await run();assert.equal(again.receipt.status,'no_change');assert.equal(again.receipt.counts.business_changes,0);
  const counts=(await db.query(`SELECT (SELECT count(*) FROM public.customers WHERE customer_code IN ('DEMO001','DEMO002'))::int customers,
   (SELECT count(*) FROM public.enrollments e JOIN public.customers c USING(customer_id) WHERE c.customer_code IN ('DEMO001','DEMO002'))::int enrollments,
   (SELECT count(*) FROM public.vh1_weekly_progress w JOIN public.enrollments e USING(enrollment_id) JOIN public.customers c USING(customer_id) WHERE c.customer_code='DEMO001')::int weekly_rows,
   (SELECT count(*) FROM public.vh1_stage_assessments a JOIN public.enrollments e USING(enrollment_id) JOIN public.customers c USING(customer_id) WHERE c.customer_code='DEMO001')::int assessment_rows`)).rows[0];
  assert.deepEqual(counts,{customers:2,enrollments:3,weekly_rows:8,assessment_rows:3});
  console.log(JSON.stringify({mode:'postgresql-integration',firstStatus:first.receipt.status,sameRequestRetry:'same receipt',freshIdenticalSnapshot:again.receipt.status,businessChangesOnRepeat:0,...counts},null,2));
 }finally{await db.end();}
}
