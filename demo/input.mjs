import {fixtures,addPc,addVh1,put,EMPLOYEE_ID} from './fixtures/sheets.mjs';
import {sourceReadPlan} from '../src/sync/adapter.mjs';
export {EMPLOYEE_ID};
export function demoInput(){
  const f=fixtures({pcOwnerColumn:11,employeeAliases:{'mentor demo':EMPLOYEE_ID}});
  Object.assign(f.config.mapping,{version:'pc-vh1-v3',customer_identity_policy:'code_only',pc_two_session_registration:true});
  f.pc.covered_ranges=sourceReadPlan(f.pc.metadata,f.pc.source,f.config.mapping).ranges;
  addPc(f.pc,{code:'DEMO001',name:'Demo Customer One',phone:'0900000001',owner:'Mentor Demo'});
  addPc(f.pc,{title:'K22',code:'DEMO002',name:'Demo Customer Two',phone:'0900000002',owner:'Mentor Demo'});
  addVh1(f.vh1,{code:'DEMO001',name:'Demo Customer One',contact:'demo-zalo-01',account:'000001',mentor:'Mentor Demo'});
  put(f.pc,'K21',6,7,'Synthetic workshop lead; all identities are fictional.');
  put(f.vh1,'CHANG_1',7,8,'Đạt');
  put(f.vh1,'CHANG_1',7,12,'Cần hỗ trợ');
  return f;
}
