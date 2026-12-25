import {SCENARIOS,runScenario,sourcePreview} from './demo/scenarios.mjs';
const $=id=>document.getElementById(id);
let selected='valid',previous=null;
const node=(tag,text,className)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(className)e.className=className;return e;};
function rows(target,values){$(target).replaceChildren(...values.map(cells=>{const tr=node('tr');for(const value of cells)tr.append(node('td',value));return tr;}));}
function choose(id){
 selected=id;previous=null;const item=SCENARIOS.find(s=>s.id===id);
 for(const b of $('scenarios').querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.scenario===id));
 $('scenario-title').textContent=item.title;$('scenario-description').textContent=item.description;$('scenario-expected').textContent=item.expected;
 rows('source-rows',sourcePreview(id).map(r=>[`${r.source} / ${r.tab}:${r.row}`,r.code,r.name,r.contact||'—']));
 $('status').className='status ready';$('status').dataset.state='ready';$('status').replaceChildren(node('strong','Ready to inspect'),node('span','Run the adapter to calculate this scenario.'));
 for(const key of ['identities','weeks','assessments','blocking'])$(key).textContent='—';
 $('repeat').disabled=true;$('output').hidden=true;$('repeat-result').textContent='';
}
async function execute(repeat=false){
 $('run').disabled=true;$('repeat').disabled=true;
 try{
  await new Promise(resolve=>setTimeout(resolve,20));
  const result=runScenario(selected),s=result.summary,serialized=JSON.stringify(result.batch.normalized);
  const title=s.status==='blocked'?'Batch blocked':s.status==='partial'?'Eligible rows retained · warning':'Validation passed';
  const message=s.status==='blocked'?'Blocking issues prevent business apply. Inspect the source coordinates below.':s.status==='partial'?'The incomplete learning slot is skipped; valid recruitment records remain eligible.':'Both source envelopes are complete. The normalized candidates are ready for the SQL validation stage.';
  $('status').className='status '+s.status;$('status').dataset.state=s.status;$('status').replaceChildren(node('strong',title),node('span',message));
  for(const key of ['identities','weeks','assessments','blocking'])$(key).textContent=String(s[key]);
  rows('customer-rows',result.customers.map(c=>[c.code,c.name,c.programs.join(' + '),c.cohort??'—']));
  const labels={passed:'Passed',needs_support:'Needs support',not_passed:'Not passed'};
  $('weekly').replaceChildren(...result.batch.normalized.weekly_progress.map(w=>{const e=node('div',undefined,'week '+(w.result_code??''));e.append(node('strong','Week '+w.week_number),node('span',labels[w.result_code]??'Ungraded'));return e;}));
  if(!result.batch.normalized.weekly_progress.length)$('weekly').append(node('p','No weekly rows emitted for this scenario.','empty'));
  $('issues').replaceChildren(...result.batch.issues.map(i=>{const e=node('div',undefined,'issue '+i.severity);e.append(node('strong',i.severity.toUpperCase()+' · '+i.code),node('p',i.message),node('small',[i.tab,i.row?'row '+i.row:null,i.slot,i.field].filter(Boolean).join(' · ')||'Source/batch policy'));return e;}));
  if(!result.batch.issues.length)$('issues').append(node('p','No issues in this fixture.','empty'));
  $('json').textContent=JSON.stringify({summary:s,customers:result.customers,normalized:result.batch.normalized,issues:result.batch.issues},null,2);
  $('output').hidden=false;
  $('repeat-result').textContent=repeat?(previous===serialized?'Same normalized output on repeat. This checks adapter determinism; SQL idempotence is demonstrated separately.':'Normalized output changed unexpectedly.'):'Browser preview complete. No records have been written to a database.';
  previous=serialized;
 }catch(error){$('status').className='status blocked';$('status').dataset.state='error';$('status').replaceChildren(node('strong','Demo could not run'),node('span',error.message));}
 finally{$('run').disabled=false;$('repeat').disabled=previous===null;}
}
SCENARIOS.forEach((s,i)=>{const b=node('button');b.type='button';b.dataset.scenario=s.id;b.setAttribute('aria-pressed','false');b.append(node('span','0'+(i+1),'scenario-number'),node('span',s.title));b.addEventListener('click',()=>choose(s.id));$('scenarios').append(b);});
$('run').addEventListener('click',()=>execute());$('repeat').addEventListener('click',()=>execute(true));$('reset').addEventListener('click',()=>choose('valid'));choose('valid');
