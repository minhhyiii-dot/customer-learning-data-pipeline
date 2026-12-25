import test from 'node:test';
import assert from 'node:assert/strict';
import {runScenario,sourcePreview} from '../../demo/scenarios.mjs';

test('browser fixture shares one identity across two programs and preserves unknown weekly results',()=>{
 const r=runScenario('valid');
 assert.equal(r.summary.canApply,true);
 assert.equal(r.summary.identities,2);
 assert.equal(r.summary.weeks,8);
 assert.equal(r.summary.assessments,3);
 assert.deepEqual(r.customers.find(c=>c.code==='DEMO001').programs,['PHO_CAP','VH1']);
 assert.equal(r.batch.normalized.weekly_progress.filter(w=>w.result_code===null).length,6);
 assert.deepEqual(runScenario('valid').batch.normalized,r.batch.normalized);
});

test('formula error retains its source coordinate and prevents apply',()=>{
 const r=runScenario('formula');
 assert.equal(r.summary.canApply,false);
 assert(r.batch.issues.some(i=>i.code==='CELL_ERROR'&&i.severity==='blocking'&&i.tab==='K21'&&i.row===6&&i.field==='B'));
 assert.equal(sourcePreview('formula').find(row=>row.tab==='K21').code,'#REF!');
});

test('within-cohort duplicate is blocked even though cross-program participation is valid',()=>{
 const r=runScenario('duplicate');
 assert.equal(r.summary.canApply,false);
 assert(r.batch.issues.some(i=>i.code==='DUPLICATE_CUSTOMER_CODE'&&i.row===7));
 assert.equal(sourcePreview('duplicate').filter(r=>r.tab==='K21'&&r.code==='DEMO001').length,2);
});

test('missing roster code isolates its stage data while valid recruitment rows survive',()=>{
 const r=runScenario('missing');
 assert.equal(r.summary.canApply,true);
 assert.equal(r.summary.status,'partial');
 assert.equal(r.summary.weeks,0);
 assert.equal(r.summary.assessments,0);
 assert.equal(r.summary.identities,2);
 assert(r.batch.issues.some(i=>i.code==='MISSING_CUSTOMER_CODE'&&i.row_skipped===true&&i.severity==='warning'));
 assert(r.customers.every(c=>c.programs.length===1&&c.programs[0]==='PHO_CAP'));
 assert.equal(sourcePreview('missing').find(row=>row.source==='VH1').code,'(missing)');
});
