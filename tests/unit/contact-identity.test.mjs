import test from 'node:test';
import assert from 'node:assert/strict';
import { contactPhoneKey, contactEmailKey, contactObservations } from '../../src/sync/contact-identity.mjs';
import { normalizeAndValidate } from '../../src/sync/adapter.mjs';
import { fixtures, addPc, addVh1, put, errorCell } from '../../demo/fixtures/sheets.mjs';

function fixture() { const f=fixtures();f.config.mapping.version='pc-vh1-v3';return f; }
const run=(f,context={})=>normalizeAndValidate([f.pc,f.vh1],context,f.config);
const db=(code,phone,email=null)=>({customer_code:code,customer_id:`id-${code}`,full_name:`Tên ${code}`,phone_raw:phone,email});

test('contact keys normalize presentation only, ignore blank/free text and retain email +tags',()=>{
 assert.equal(contactPhoneKey('+84 (912) 345-678'),'0912345678');
 assert.equal(contactPhoneKey('0084912345678'),'0912345678');
 assert.equal(contactPhoneKey('0912345678'),'0912345678');
 assert.equal(contactPhoneKey('Zalo Minh 0912345678'),null);
 assert.equal(contactPhoneKey(''),null);assert.equal(contactEmailKey('không có'),null);
 assert.equal(contactEmailKey(' A.B+tag@Example.COM '),'a.b+tag@example.com');
});

test('different codes sharing phone/email with DB are quarantined across both programs; another customer proceeds',()=>{
 const f=fixture();addPc(f.pc,{code:'NEW',phone:'+84 912 345 678'});addVh1(f.vh1,{code:'NEW'});
 addPc(f.pc,{row:7,code:'OTHER',phone:'0987654321'});
 const result=run(f,{contact_customers:[db('OLD','0912345678')]});
 assert.equal(result.can_apply,true);
 assert.deepEqual([...new Set(result.normalized.customers.map(r=>r.customer_code))],['OTHER']);
 assert.equal(result.normalized.weekly_progress.length,0);assert.equal(result.normalized.vh1_enrollments.length,0);
 assert.deepEqual(result.envelopes[0].normalized.contact_skipped_customer_codes,['NEW','OLD']);
 assert.equal(result.envelopes[0].normalized.contact_source_rows[0].customer_code,'NEW');
 assert.equal(result.envelopes[0].raw.grid.spreadsheetId,f.pc.source.spreadsheet_id);
});

test('same-batch transitive conflicts retain all members; one approval cannot bless a third person',()=>{
 const f=fixture();addPc(f.pc,{code:'A',phone:'0911111111'});put(f.pc,'K21',6,4,'a@example.com');
 addPc(f.pc,{row:7,code:'B',phone:'0911111111'});put(f.pc,'K21',7,4,'c@example.com');
 addPc(f.pc,{row:8,code:'C',phone:'0922222222'});put(f.pc,'K21',8,4,'c@example.com');
 const pending=run(f),o=pending.envelopes[0].normalized.contact_identity_observations;
 assert.equal(o.length,2);assert.deepEqual(o[0].group_codes,['A','B','C']);
 const context={memory_rows:[{id:1,entry_kind:'contact_identity_proposal',state:'approved',context_json:JSON.stringify({proposal_key:'approved-ab',observed_run_id:'run-ab'})}],
  contact_identity_valid_observations:[{proposal_key:'approved-ab',observed_run_id:'run-ab',current_contact_group:o.find(x=>x.customer_codes.includes('A')).contact_group}]};
 assert.equal(run(f,context).normalized.customers.length,0);
});

test('approved exception is scoped to evidence, rejection does not unlock; row/owner changes preserve evidence',()=>{
 const f=fixture();addPc(f.pc,{code:'A',phone:'0911111111'});addPc(f.pc,{row:7,code:'B',phone:'0911111111'});
 const group=run(f).envelopes[0].normalized.contact_identity_observations[0].contact_group;
 const decision={proposal_key:'key',observed_run_id:'observed'};
 const context={memory_rows:[{id:1,entry_kind:'contact_identity_proposal',state:'approved',context_json:JSON.stringify(decision)}],
  contact_identity_valid_observations:[{...decision,current_contact_group:group}]};
 assert.equal(run(f,context).normalized.customers.length,2);
 put(f.pc,'K21',7,7,'changed note');assert.equal(run(f,context).normalized.customers.length,2);
 context.memory_rows[0].state='rejected';assert.equal(run(f,context).normalized.customers.length,0);
 context.memory_rows[0].state='approved';put(f.pc,'K21',7,2,'Tên khác');assert.equal(run(f,context).normalized.customers.length,0);
});

test('same customer across cohorts is not a contact conflict; same name without contact is not hard blocked',()=>{
 const f=fixture();addPc(f.pc,{code:'A'});addPc(f.pc,{title:'K22',code:'A'});
 addPc(f.pc,{row:7,code:'B',phone:'0987654321'});
 const result=run(f);assert.equal(result.can_apply,true);assert.equal(result.normalized.customers.length,2);
 assert.equal(result.envelopes[0].normalized.contact_identity_observations.length,0);
});

test('PC truly blank codes skip only in v3; formula errors remain blocking; v2 behavior is immutable',()=>{
 const f=fixture();addPc(f.pc,{code:''});addPc(f.pc,{row:7,code:'GOOD',phone:'0987654321'});
 let r=run(f);assert.equal(r.can_apply,true);assert.equal(r.normalized.customers.length,1);
 assert(r.issues.some(i=>i.code==='MISSING_CUSTOMER_CODE'&&i.row_skipped&&i.severity==='warning'));
 f.config.mapping.version='pc-vh1-v2';assert.equal(run(f).can_apply,false);
 f.config.mapping.version='pc-vh1-v3';put(f.pc,'K21',6,1,errorCell());assert.equal(run(f).can_apply,false);
});

test('invalid/unstructured contacts do not collide; contacts on older cohort rows remain evidence',()=>{
 const f=fixture();addPc(f.pc,{code:'A',phone:'0911111111'});addPc(f.pc,{title:'K22',code:'A',phone:'0922222222'});
 addPc(f.pc,{row:7,code:'B',phone:'0911111111'});
 assert.equal(run(f).normalized.customers.length,0);
 assert.equal(contactObservations([{customer_code:'A',phone_raw:'không có'},{customer_code:'B',phone_raw:'không có'}]).length,0);
});
