import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const core=readFileSync(new URL('../../apps-script/core.js',import.meta.url),'utf8');
const runtime=readFileSync(new URL('../../apps-script/runtime.gs',import.meta.url),'utf8');
const id='DEMO_TEST_SPREADSHEET_ID';
class Range {
 constructor(s,r,c,h=1,w=1){Object.assign(this,{s,r,c,h,w});}
 getValues(){return Array.from({length:this.h},(_,i)=>Array.from({length:this.w},(_,j)=>this.s.data[this.r+i-1]?.[this.c+j-1]??''));}
 getDisplayValues(){return this.getValues().map(row=>row.map(v=>v===true?'TRUE':v===false?'FALSE':v instanceof Date?v.toISOString():typeof v==='string'&&v.startsWith('=ROW()')?'1':String(v)));}
 getFormulas(){return this.getValues().map(row=>row.map(v=>typeof v==='string'&&v.startsWith('=')?v:''));}
 setValues(rows){rows.forEach((row,i)=>{this.s.data[this.r+i-1]??=[];row.forEach((v,j)=>this.s.data[this.r+i-1][this.c+j-1]=v);});if(this.s.afterWrite)this.s.afterWrite(this);return this;}
 setValue(v){return this.setValues([[v]]);} setNumberFormat(){return this;} copyTo(dest,type){dest.s.copies.push(type);return this;} activate(){this.s.active=this.r;return this;}
}
class Sheet {
 constructor(name,id){Object.assign(this,{name,id,data:[],copies:[]});}
 getName(){return this.name;}getSheetId(){return this.id;}getMaxRows(){return Math.max(this.data.length,20);}
 getLastRow(){return this.data.length;}getRange(...args){return new Range(this,...args);}appendRow(row){this.data.push(row);return this;}
}
function fixture(){
 const sheets=['K23','K25','K26','_LH_CODES','_LH_LOG','_LH_BACKUP','_LH_TEMPLATE'].map((n,i)=>new Sheet(n,i+1));
 const book={id,getId(){return this.id;},getSheets:()=>sheets,getSheetByName:n=>sheets.find(s=>s.name===n),getSheetById:n=>sheets.find(s=>s.id===n),setActiveSheet(s){this.active=s;}};
 const [src,dest]=sheets;src.data[5]=['=ROW()-5','K23001','An','0912345678','an@x','Zalo','Ads','Old note',true,true,true,'Duy'];
 for(const s of sheets.filter(s=>/^K/.test(s.name)))for(let i=6;i<20;i++)s.data[i]=['=ROW()-5','','','','','','','',false,false,false,''];
 for(const n of ['_LH_CODES','_LH_LOG','_LH_BACKUP','_LH_TEMPLATE'])book.getSheetByName(n).data[0]=['header'];
 for(let n=21;n<=28;n++){const a=Array(31).fill('');a[30]='K'+n;book.getSheetByName('_LH_TEMPLATE').data[n-20]=a;}
 let locked=false,failAt='';const counters={};
 const context=vm.createContext({console,Date,SpreadsheetApp:{getActiveSpreadsheet:()=>book,flush(){if(failAt){const x=failAt;failAt='';throw Error(x);}},CopyPasteType:{PASTE_FORMAT:'format',PASTE_DATA_VALIDATION:'validation'}},
  LockService:{getDocumentLock:()=>({tryLock(){if(locked)return false;locked=true;return true;},releaseLock(){locked=false;}})},
  PropertiesService:{getDocumentProperties:()=>({getProperty:k=>counters[k],setProperty(k,v){counters[k]=v;}})},Utilities:{formatDate:()=> '19/10/2026'}});
 vm.runInContext(core+'\n'+runtime,context);
 function request(kind,s,row=6){const values=s.getRange(row,1,1,29).getDisplayValues()[0];const r={id:kind+'-'+s.id+'-'+row,kind,sheetId:s.id,sheet:s.name,row,code:values[1],profile:context.LH_profile_(values),fingerprint:context.LH_fp_(values),fingerprintWithoutCode:context.LH_fp_(values,true)};context.LH_journal_(book,r,'PREPARED');return r;}
 return {context,book,sheets,src,dest,request,counters,failOnce(){failAt='unknown response';},setLocked(v){locked=v;}};
}
test('runtime guard rejects other workbooks and overlapping operations',()=>{const f=fixture();f.book.id='production';assert.throws(()=>f.context.LH_commitNew('x','NEW'),/chưa được cấu hình/);f.book.id=id;f.setLocked(true);assert.throws(()=>f.context.LH_commitNew('x','NEW'),/thao tác khác/);assert.equal(f.book.getSheetByName('_LH_CODES').data.length,1);});
test('runtime allocates, retries after write failure and skips deleted high-water IDs',()=>{
 const f=fixture();f.dest.data[5]=['=ROW()-5','','New','','','Zalo'];const r=f.request('new',f.dest);
 f.dest.afterWrite=range=>{if(range.c===2){f.dest.afterWrite=null;throw Error('unknown write response');}};
 assert.throws(()=>f.context.LH_commitNew(r.id,'NEW'),/unknown/);
 assert.equal(f.context.LH_commitNew(r.id,'NEW').code,'K25001');
 assert.equal(f.context.LH_commitNew(r.id,'NEW').code,'K25001');
 f.dest.data.splice(5,1);f.dest.data[5]=['=ROW()-5','','Next','','','Zalo'];
 const r2=f.request('new',f.dest);r2.id='second';f.context.LH_journal_(f.book,r2,'PREPARED');
 assert.equal(f.context.LH_commitNew(r2.id,'NEW').code,'K25002');
});
test('transfer reacquires source by code after movement, resets flags and repeats safely',()=>{
 const f=fixture(),r=f.request('transfer',f.src);const original=JSON.stringify(f.src.data[5]);
 f.src.data.splice(5,0,Array(29).fill(''));
 const x=f.context.LH_commitTransfer(r.id,f.dest.id,'Duy');assert.equal(x.code,'K23001');
 const row=f.dest.data.find(x=>x&&x[1]==='K23001');assert(row);assert.deepEqual(Array.from(row.slice(2,7)),['An','0912345678','an@x','Zalo','Ads']);assert.deepEqual(Array.from(row.slice(8,11)),[false,false,false]);assert.equal(row[11],'Duy');assert(row[7].includes('K23'));assert.equal(JSON.stringify(f.src.data[6]),original);
 f.context.LH_commitTransfer(r.id,f.dest.id,'Duy');assert.equal(f.dest.data.filter(x=>x&&x[1]==='K23001').length,1);assert.deepEqual(f.dest.copies,['format','validation']);
});
test('transfer blocks duplicate source/destination and stale profile',()=>{
 for(const mode of ['source','target','stale']){const f=fixture(),r=f.request('transfer',f.src);
  if(mode==='source')f.src.data[6]=f.src.data[5].slice();
  if(mode==='target'){f.dest.data[5]=f.src.data[5].slice();f.dest.data[6]=f.src.data[5].slice();}
  if(mode==='stale')f.src.data[5][2]='Changed';
  assert.throws(()=>f.context.LH_commitTransfer(r.id,f.dest.id,'Duy'),/trùng|thay đổi/);
 }
});
test('allocation refuses a changed selected row and a duplicate existing ID in target',()=>{
 const f=fixture();f.dest.data[5]=['=ROW()-5','','New'];const r=f.request('new',f.dest);f.dest.data[5][2]='Changed';assert.throws(()=>f.context.LH_commitNew(r.id,'NEW'),/thay đổi/);
 assert.equal(f.book.getSheetByName('_LH_CODES').data.length,1);
});
test('runtime recovers a reserved code before the RESERVED journal event exists',()=>{
 const f=fixture();f.dest.data[5]=['=ROW()-5','','New'];const r=f.request('new',f.dest);
 f.failOnce();assert.throws(()=>f.context.LH_commitNew(r.id,'NEW'),/unknown/);
 assert.equal(f.context.LH_commitNew(r.id,'NEW').code,'K25001');
 assert.equal(f.book.getSheetByName('_LH_CODES').data.length,2);
});
test('transfer recovers unknown write outcome without duplicating the customer',()=>{
 const f=fixture(),r=f.request('transfer',f.src);f.dest.afterWrite=range=>{if(range.w===29){f.dest.afterWrite=null;throw Error('unknown write response');}};
 assert.throws(()=>f.context.LH_commitTransfer(r.id,f.dest.id,'Duy'),/unknown/);
 f.context.LH_commitTransfer(r.id,f.dest.id,'Duy');
 assert.equal(f.dest.data.filter(x=>x&&x[1]==='K23001').length,1);
});
