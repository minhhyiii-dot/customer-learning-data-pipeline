import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAndValidate,sourceReadPlan} from '../../src/sync/adapter.mjs';
import {fixtures,addPc,put,EMPLOYEE_ID} from '../../demo/fixtures/sheets.mjs';
test('v009 reads two-session registration on the selected cohort and retains unknown on old layouts',()=>{
 const f=fixtures({pcOwnerColumn:11});Object.assign(f.config.mapping,{version:'pc-vh1-v3',customer_identity_policy:'code_only',pc_two_session_registration:true});
 f.pc.covered_ranges=sourceReadPlan(f.pc.metadata,f.pc.source,f.config.mapping).ranges;
 addPc(f.pc,{code:'REG001',name:'Demo Registration',owner:'Mentor Minh'});
 let result=normalizeAndValidate([f.pc,f.vh1],{},f.config);assert(result.can_apply,JSON.stringify(result.issues));
 assert.equal(result.normalized.customers[0].registered_for_two_sessions,null);
 ['Vào nhóm lớp','Đăng kí 2 buổi','Đóng tiền','Nộp bài kiểm tra','Ai quản lý'].forEach((v,i)=>put(f.pc,'K22',5,8+i,v));
 addPc(f.pc,{title:'K22',code:'REG001',name:'Demo Registration'});
 [false,true,false,false,'Mentor Minh'].forEach((v,i)=>put(f.pc,'K22',6,8+i,v));
 result=normalizeAndValidate([f.pc,f.vh1],{},f.config);assert(result.can_apply,JSON.stringify(result.issues));
 assert.equal(result.normalized.customers[0].cohort_code,'K22');assert.equal(result.normalized.customers[0].registered_for_two_sessions,true);assert.equal(result.normalized.customers[0].owner_employee_id,EMPLOYEE_ID);
 put(f.pc,'K22',6,9,'TRUE');result=normalizeAndValidate([f.pc,f.vh1],{},f.config);assert.equal(result.can_apply,false);
});
