import {demoInput} from './input.mjs';
import {addPc,put,errorCell} from './fixtures/sheets.mjs';
import {normalizeAndValidate} from '../src/sync/adapter.mjs';

export const SCENARIOS=Object.freeze([
 {id:'valid',title:'Valid import',description:'Two people across recruitment and learning. One person participates in both programs.',expected:'2 customer identities, 8 weekly rows, 3 assessments; no blocking issues.'},
 {id:'formula',title:'Formula error',description:'The customer-code cell in K21 contains a synthetic #REF! error.',expected:'The batch is blocked. An error cell is not treated as an empty value or permission to erase data.'},
 {id:'duplicate',title:'Duplicate code',description:'The same customer code appears twice within K21. Participation across different programs is still valid.',expected:'The batch is blocked until the within-cohort duplicate is reconciled.'},
 {id:'missing',title:'Missing VH1 code',description:'A learning roster row has no customer code, while its stage rows are still present.',expected:'The incomplete VH1 slot is skipped with a warning. Valid recruitment profiles remain eligible.'},
]);

export function createScenario(id){
 const scenario=SCENARIOS.find(s=>s.id===id);if(!scenario)throw new Error('Unknown demo scenario');
 const input=demoInput();
 if(id==='formula')put(input.pc,'K21',6,1,errorCell('REF','Synthetic formula failure'));
 if(id==='duplicate')addPc(input.pc,{row:7,code:'DEMO001',name:'Demo duplicate row',phone:'0900000003',owner:'Mentor Demo'});
 if(id==='missing')put(input.vh1,'DANH_SACH_GOC',17,1,'');
 return{scenario,input};
}

export function runScenario(id){
 const {scenario,input}=createScenario(id);
 const batch=normalizeAndValidate([input.pc,input.vh1],{},input.config);
 const identities=new Map();
 for(const e of batch.envelopes)for(const row of e.normalized.customers){
  let value=identities.get(row.customer_code);
  if(!value){value={code:row.customer_code,name:row.full_name??'',programs:[],cohort:row.cohort_code??null};identities.set(row.customer_code,value);}
  if(!value.programs.includes(e.source.program_code))value.programs.push(e.source.program_code);
 }
 const blocking=batch.issues.filter(i=>i.severity==='blocking'),warnings=batch.issues.filter(i=>i.severity==='warning');
 return{scenario,batch,customers:[...identities.values()],summary:{status:blocking.length?'blocked':warnings.length?'partial':'valid',canApply:batch.can_apply,identities:identities.size,sources:batch.envelopes.length,weeks:batch.normalized.weekly_progress.length,assessments:batch.normalized.stage_assessments.length,blocking:blocking.length,warnings:warnings.length}};
}

export function sourcePreview(id){
 const {input}=createScenario(id),rows=[];
 for(const [name,source] of [['PHO_CAP',input.pc],['VH1',input.vh1]]){
  for(const sheet of source.grid.sheets){
   if(name==='PHO_CAP'&&!/^K\d+$/.test(sheet.properties.title))continue;
   if(name==='VH1'&&sheet.properties.title!=='DANH_SACH_GOC')continue;
   const first=name==='PHO_CAP'?5:16;
   for(const [index,row]of(sheet.data[0].rowData??[]).entries()){
    if(index<first)continue;
    const text=c=>c?.effectiveValue?.errorValue?'#'+c.effectiveValue.errorValue.type+'!':String(c?.effectiveValue?.stringValue??c?.effectiveValue?.numberValue??c?.userEnteredValue?.stringValue??'');
    const code=text(row.values?.[1]),person=text(row.values?.[name==='PHO_CAP'?2:3]);
    if(!code&&!person)continue;
    rows.push({source:name,tab:sheet.properties.title,row:index+1,code:code||'(missing)',name:person,contact:text(row.values?.[name==='PHO_CAP'?3:4])});
   }
  }
 }
 return rows;
}
