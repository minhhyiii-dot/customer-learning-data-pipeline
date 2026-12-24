import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const source=['core.js','batch-core.js','runtime.gs','batch-runtime.gs'].map(n=>readFileSync(new URL('../../apps-script/'+n,import.meta.url),'utf8')).join('\n');
const id='DEMO_TEST_SPREADSHEET_ID';
const plain=x=>JSON.parse(JSON.stringify(x));
function fixture(size=400){
 const calls={read:0,write:0,flush:0,format:0,validation:0};let failFlush=0,lock=false,uuid=0;
 class Range{
  constructor(s,r,c,h=1,w=1){Object.assign(this,{s,r,c,h,w});}
  getSheet(){return this.s;}getRow(){return this.r;}getNumRows(){return this.h;}
  getValues(){calls.read++;return Array.from({length:this.h},(_,i)=>Array.from({length:this.w},(_,j)=>this.s.data[this.r-1+i]?.[this.c-1+j]??''));}
  getDisplayValues(){return this.getValues().map(row=>row.map(v=>v===true?'TRUE':v===false?'FALSE':v instanceof Date?'19/10/2026':String(v).startsWith('=ROW()')?String(this.r-5):String(v).startsWith("'=")?String(v).slice(1):String(v)));}
  getFormulas(){return this.getValues().map(row=>row.map(v=>typeof v==='string'&&v.startsWith('=')?v:''));}
  setValues(rows){calls.write++;assert.equal(rows.length,this.h);rows.forEach((row,i)=>{assert.equal(row.length,this.w);const a=this.s.data[this.r-1+i]||(this.s.data[this.r-1+i]=[]);row.forEach((v,j)=>a[this.c-1+j]=v);});if(this.s.afterWrite)this.s.afterWrite(this);return this;}
  setValue(v){return this.setValues([[v]]);}setNumberFormat(){return this;}
  getDataValidations(){return Array.from({length:this.h},()=>Array(this.w).fill('validation'));}
  setDataValidations(rows){assert.equal(rows.length,this.h);calls.validation++;return this;}
  copyFormatToRange(){calls.format++;return this;}activate(){return this;}copyTo(){return this;}
 }
 class Sheet{
  constructor(name,n){this.name=name;this.id=n;this.max=size;this.data=[['header']];this.afterWrite=null;if(/^K/.test(name)){this.data=Array.from({length:size},(_,i)=>i<5?Array(29).fill(''):['=ROW()-5','','','','','','','',false,false,false,...Array(18).fill('')]);}}
  getName(){return this.name;}getSheetId(){return this.id;}getMaxRows(){return this.max;}
  getLastRow(){return this.data.length;}getRange(...a){return new Range(this,...a);}appendRow(row){this.data.push(row);return this;}
  insertRowsAfter(after,count){this.max+=count;return this;}
 }
 const sheets=['K23','K25','K26','_LH_CODES','_LH_LOG','_LH_BACKUP','_LH_TEMPLATE'].map((n,i)=>new Sheet(n,i+1));
 const book={getId:()=>id,getSheets:()=>sheets,getSheetByName:n=>sheets.find(s=>s.name===n),getSheetById:n=>sheets.find(s=>s.id===n),setActiveSheet(){},getActiveRangeList:()=>({getRanges:()=>[sheets[1].getRange(6,3,1,1)]})};
 const props={};
 const c=vm.createContext({console,Date,SpreadsheetApp:{getActiveSpreadsheet:()=>book,flush(){calls.flush++;if(failFlush&&--failFlush===0)throw Error('lost flush response');}},LockService:{getDocumentLock:()=>({tryLock(){if(lock)return false;lock=true;return true;},releaseLock(){lock=false;}})},PropertiesService:{getDocumentProperties:()=>({getProperty:k=>props[k],setProperty(k,v){props[k]=v;}})},Utilities:{getUuid:()=>`batch-uuid-${++uuid}`,formatDate:()=> '19/10/2026'}});
 vm.runInContext(source,c);const[src,dest,target]=sheets;
 for(let n=21;n<=28;n++){const row=Array(31).fill('');row[8]=row[9]=row[10]=false;row[30]='K'+n;book.getSheetByName('_LH_TEMPLATE').data[n-20]=row;}
 function profile(s,row,name,phone='',email='',code=''){s.data[row-1][1]=code;s.data[row-1][2]=name;s.data[row-1][3]=phone;s.data[row-1][4]=email;return s.data[row-1];}
 function prepare(kind='new',s=dest,start=6,count=1){return c.LH_prepareBatch({kind,sheetId:s.id,start,count,batchId:`batch-uuid-${++uuid}`});}
 function prepareRows(rows,kind='new',s=dest){return c.LH_prepareBatch({kind,sheetId:s.id,rows,batchId:`batch-uuid-${++uuid}`});}
 function commit(p,decisions=p.items.filter(r=>r.selected&&r.choice!=='SKIP').map(r=>({id:r.id,choice:r.choice})),options={}){return c.LH_commitBatch(p.batch.id,decisions,options);}
 return {c,book,sheets,src,dest,target,props,calls,profile,prepare,prepareRows,commit,failFlush(n=1){failFlush=n;},locked(v){lock=v;}};
}

test('Ctrl selection collects exact unique rows across cells and ranges in the same tab',()=>{
 const f=fixture();f.book.getActiveRangeList=()=>({getRanges:()=>[f.dest.getRange(14,3),f.dest.getRange(9,3,2,1),f.dest.getRange(10,5)]});
 const x=f.c.LH_batchSelection_(f.book,'transfer');assert.deepEqual(Array.from(x.rows),[9,10,14]);assert.equal(x.count,3);assert.equal(x.start,9);assert.equal(x.sheetId,f.dest.id);
 const p=f.c.LH_prepareBatch(x);assert.deepEqual(Array.from(p.items,r=>r.row),[9,10,14]);assert.deepEqual(Array.from(p.batch.rows),[9,10,14]);
});

test('selection rejects header, mixed tabs and over 300 unique rows before data reads',()=>{
 const f=fixture(700),cases=[[],[f.dest.getRange(5,3)],[f.src.getRange(6,3),f.dest.getRange(9,3)],[f.dest.getRange(6,3,300),f.dest.getRange(400,3)],[f.dest.getRange(6,3,500)]];
 for(const ranges of cases){f.book.getActiveRangeList=()=>({getRanges:()=>ranges});assert.throws(()=>f.c.LH_batchSelection_(f.book,'new'),/chọn|300|cùng|Chọn|Hãy/);}
 assert.equal(f.calls.read,0);
 f.book.getActiveRangeList=()=>({getRanges:()=>[f.dest.getRange(6,3,300),f.dest.getRange(6,5,300)]});assert.equal(f.c.LH_batchSelection_(f.book,'new').count,300);
 for(const rows of [[],[5],[701],['9'],null,Array.from({length:301},(_,i)=>i+6)])assert.throws(()=>f.prepareRows(rows),/Vùng chọn|300/);
});

test('allocation writes only selected rows and deduplicates overlapping selections',()=>{
 const f=fixture();for(let r=6;r<=10;r++)f.profile(f.dest,r,'Person '+r);const untouched=JSON.stringify([f.dest.data[6],f.dest.data[8]]);
 const p=f.prepareRows([10,6,8,8]);assert.deepEqual(Array.from(p.items,r=>r.row),[6,8,10]);
 const x=f.commit(p);assert(x.items.every(r=>r.status==='DONE'));assert.deepEqual([6,8,10].map(r=>f.dest.data[r-1][1]),['K25001','K25002','K25003']);
 assert.equal(JSON.stringify([f.dest.data[6],f.dest.data[8]]),untouched);assert.equal(f.book.getSheetByName('_LH_CODES').data.length,4);
});

test('non-contiguous allocation recovers partial failure and Undo without touching gaps',()=>{
 const f=fixture();[6,8,10].forEach(r=>f.profile(f.dest,r,'Person '+r));f.profile(f.dest,7,'Gap');const gap=JSON.stringify(f.dest.data[6]);
 const p=f.prepareRows([6,8,10]);f.failFlush();assert.throws(()=>f.commit(p),/lost/);
 const x=f.c.LH_recoverBatch(p.batch.id);assert(x.items.every(r=>r.status==='DONE'));assert.deepEqual(Array.from(x.batch.rows),[6,8,10]);
 [6,10].forEach(r=>f.dest.data[r-1][1]='');const restore=f.prepareRows([10,6]);assert(restore.items.every(r=>r.state==='RECOVERABLE'));f.commit(restore);
 assert.equal(f.dest.data[5][1],'K25001');assert.equal(f.dest.data[9][1],'K25003');assert.equal(f.book.getSheetByName('_LH_CODES').data.length,4);assert.equal(JSON.stringify(f.dest.data[6]),gap);
});

test('300 separated transfers use the same number of data reads and writes as contiguous rows',()=>{
 function run(separated){
  const f=fixture(700),rows=Array.from({length:300},(_,i)=>6+i*(separated?2:1));
  rows.forEach((r,i)=>{const v=f.profile(f.src,r,'Source '+i,'0901234567',`person${i}@example.test`,'K23'+String(i+1).padStart(3,'0'));v[6]='Ads';v[11]='Owner';v[8]=v[9]=v[10]=true;});
  const source=JSON.stringify(f.src.data),before={...f.calls},p=f.prepareRows(rows,'transfer',f.src),x=f.commit(p,undefined,{targetId:f.target.id});
  assert.equal(x.items.length,300);assert(x.items.every(r=>r.status==='DONE'));assert.equal(f.target.data.filter(r=>r[1]).length,300);assert.equal(JSON.stringify(f.src.data),source);
  assert.equal(f.target.data[5][3],'0901234567');assert.deepEqual(f.target.data[5].slice(8,11),[false,false,false]);
  const delta=Object.fromEntries(Object.keys(before).map(k=>[k,f.calls[k]-before[k]]));
  f.c.LH_recoverBatch(p.batch.id);assert.equal(f.target.data.filter(r=>r[1]).length,300);return delta;
 }
 assert.deepEqual(run(true),run(false));
});

test('separated transfer stops a changed customer separately and keeps legacy batches recoverable',()=>{
 const f=fixture();[6,8,10].forEach((r,i)=>f.profile(f.src,r,'Source '+r,'','','K2300'+i));f.profile(f.src,7,'Not selected','','','K23999');
 const p=f.prepareRows([6,8,10],'transfer',f.src);f.src.data[7][2]='Changed';const x=f.commit(p,undefined,{targetId:f.target.id});
 assert.deepEqual(Array.from(x.items,r=>r.status),['DONE','STALE','DONE']);assert.equal(f.target.data.some(r=>r[1]==='K23999'),false);
 const g=fixture();g.profile(g.dest,6,'Legacy');const old=g.prepare();g.commit(old);
 // A journal written before this change has start/count/items, with no rows field.
 const log=g.book.getSheetByName('_LH_LOG');log.data.forEach(r=>{if(r[0]===old.batch.id){const payload=JSON.parse(r[8]);delete payload.rows;r[8]=JSON.stringify(payload);}});
 assert.deepEqual(Array.from(g.c.LH_getBatch(old.batch.id).batch.rows),[6]);assert.equal(g.c.LH_recoverBatch(old.batch.id).items[0].status,'DONE');
});
test('bulk 300 allocations use bounded reads/writes and three flushes; retry and deleted IDs remain safe',()=>{
 const f=fixture();for(let i=0;i<300;i++)f.profile(f.dest,6+i,'New '+i,'',`new${i}@example.test`);
 const p=f.prepare('new',f.dest,6,300);assert.equal(p.items.filter(r=>r.state==='READY').length,300);
 const before={...f.calls},x=f.commit(p);assert.equal(x.items.filter(r=>r.status==='DONE').length,300);assert.equal(f.dest.data[5][1],'K25001');assert.equal(f.dest.data[304][1],'K25300');
 assert.equal(f.calls.flush-before.flush,3);assert(f.calls.read-before.read<20);assert(f.calls.write-before.write<12);
 const repeated=f.commit(p);assert(repeated.items.every(r=>r.state==='DONE'));assert.equal(f.book.getSheetByName('_LH_CODES').data.length,301);
 f.dest.data[304][1]='';const r=f.c.LH_recoverBatch(p.batch.id);assert.equal(r.items.at(-1).status,'MISSING');assert.equal(f.dest.data[304][1],'');
 f.profile(f.dest,307,'Next');const p2=f.prepare('new',f.dest,307);assert.equal(f.commit(p2).items[0].code,'K25301');
});
test('bulk classifies name-only, contact conflicts, new-list duplicates and empty/source-only rows',()=>{
 const f=fixture();f.profile(f.src,6,'Same','0912345678','a@x','K23001');f.profile(f.src,7,'Other','0987654321','b@x','K23002');
 f.profile(f.dest,6,'Same');f.profile(f.dest,7,'Conflict','+84 912.345.678','B@X');f.profile(f.dest,8,'Twin','0901111111');f.profile(f.dest,9,'Twin 2','0901 111 111');f.dest.data[9][6]='Ads';f.dest.data[10][5]='Zalo only';
 const p=f.prepare('new',f.dest,6,6);assert.deepEqual(Array.from(p.items,r=>r.state),['NAME_HINT','REVIEW','REVIEW','REVIEW','EMPTY','READY']);assert.equal(p.items[1].candidates.length,2);
 const result=f.commit(p);assert.equal(result.items.filter(r=>r.status==='DONE').length,2);assert.equal(f.dest.data[6][1],'');assert.equal(f.dest.data[7][1],'');
});
test('reuse is explicit; one representative in pasted rows produces only one coded row',()=>{
 const f=fixture();f.profile(f.dest,6,'One','0912345678');f.profile(f.dest,7,'One','0912345678');
 const p=f.prepare('new',f.dest,6,2),a=p.items[0],b=p.items[1];
 assert.throws(()=>f.commit(p,[{id:a.id,choice:'ROW:'+b.id},{id:b.id,choice:'ROW:'+a.id}]),/vòng/);
 const x=f.commit(p,[{id:a.id,choice:'NEW'},{id:b.id,choice:'ROW:'+a.id}]);assert.equal(x.items[0].status,'DONE');assert.equal(x.items[1].status,'EXISTS');assert.equal(f.dest.data[6][1],'');
 const f2=fixture();f2.profile(f2.dest,6,'Different A','0912345678');f2.profile(f2.dest,7,'Different B','0912345678');const p2=f2.prepare('new',f2.dest,6,2);const x2=f2.commit(p2,p2.items.map(r=>({id:r.id,choice:'NEW'})));assert.equal(x2.items.filter(r=>r.status==='DONE').length,2);assert.notEqual(x2.items[0].code,x2.items[1].code);
});
test('existing same-tab reuse leaves raw duplicate untouched; cross-tab reuse keeps old code',()=>{
 for(const sameTab of [false,true]){const f=fixture();f.profile(sameTab?f.dest:f.src,7,'An','0912345678','','K23001');f.profile(f.dest,6,'An','0912345678');const p=f.prepare();const x=f.commit(p,[{id:p.items[0].id,choice:'K23001'}]);assert.equal(x.items[0].status,sameTab?'EXISTS':'DONE');assert.equal(f.dest.data[5][1],sameTab?'':'K23001');}
});
test('new conflicts or manual row changes stop only affected customers',()=>{
 const f=fixture();f.profile(f.dest,6,'An','0912345678');f.profile(f.dest,7,'Binh');const p=f.prepare('new',f.dest,6,2);f.profile(f.src,6,'New record','0912345678','','K23001');const x=f.commit(p);assert.equal(x.items[0].status,'REVIEW');assert.equal(x.items[1].status,'DONE');
 const f2=fixture();f2.profile(f2.dest,6,'Before');const p2=f2.prepare();f2.profile(f2.dest,6,'After');assert.equal(f2.commit(p2).items[0].status,'STALE');assert.equal(f2.book.getSheetByName('_LH_CODES').data.length,1);
});
test('loss after reserving/writing/completion can recover without another code',()=>{
 for(const stage of ['reserved','written','done']){const f=fixture();f.profile(f.dest,6,'An');const p=f.prepare();
  const sheet=stage==='reserved'?f.book.getSheetByName('_LH_CODES'):stage==='written'?f.dest:f.book.getSheetByName('_LH_LOG');
  sheet.afterWrite=r=>{if(stage!=='done'||r.s.data[r.r-1][2]==='DONE'){sheet.afterWrite=null;throw Error('unknown response');}};
  assert.throws(()=>f.commit(p),/unknown/);const x=f.c.LH_recoverBatch(p.batch.id);assert.equal(x.items[0].status,'DONE',stage);assert.equal(f.dest.data[5][1],'K25001');assert.equal(f.book.getSheetByName('_LH_CODES').data.length,2);
 }
});
test('uncompleted reservation is detected by a new dialog and stale profile never receives its code',()=>{
 const f=fixture();f.profile(f.dest,6,'An');const p=f.prepare();f.failFlush();assert.throws(()=>f.commit(p),/lost/);const p2=f.prepare();assert.equal(p2.items[0].state,'RECOVERABLE');f.profile(f.dest,6,'Changed');const x=f.c.LH_recoverBatch(p.batch.id);assert.equal(x.items[0].status,'STALE');assert.equal(f.dest.data[5][1],'');
});

test('a fresh selection restores unfinished reservations without tracing old operation IDs',()=>{
 const f=fixture();f.profile(f.dest,6,'An');f.profile(f.dest,7,'Binh');
 const original=f.prepare('new',f.dest,6,2);f.failFlush();assert.throws(()=>f.commit(original),/lost/);
 const before=JSON.stringify(f.dest.data),count=f.book.getSheetByName('_LH_CODES').data.length,counter=f.props.LH_COUNTER_K25;
 const p=f.prepare('new',f.dest,6,2);assert(p.items.every(r=>r.state==='RECOVERABLE'&&r.choice==='RESTORE'&&r.selected));
 assert.equal(JSON.stringify(f.dest.data),before);assert.equal(p.items[0].recoveryCode,'K25001');
 const x=f.commit(p,[{id:p.items[0].id,choice:'RESTORE'}]);
 assert.equal(x.items[0].status,'DONE');assert.equal(f.dest.data[5][1],'K25001');assert.equal(f.dest.data[6][1],'');
 assert.equal(f.book.getSheetByName('_LH_CODES').data.length,count);assert.equal(f.props.LH_COUNTER_K25,counter);
 const again=f.commit(p,[{id:p.items[1].id,choice:'RESTORE'}]);assert(again.items.every(r=>r.status==='DONE'));assert.equal(f.dest.data[6][1],'K25002');
 assert.equal(f.c.LH_recoverBatch(original.batch.id).items.filter(r=>r.status==='DONE').length,2);
});

test('Undo after completion requires confirmation and reuses the same code even after another batch',()=>{
 const f=fixture();f.profile(f.dest,6,'An');const old=f.prepare();f.commit(old);f.dest.data[5][1]='';
 f.profile(f.dest,7,'Other');assert.equal(f.commit(f.prepare('new',f.dest,7)).items[0].code,'K25002');
 const p=f.prepare();assert.equal(p.items[0].state,'RECOVERABLE');assert.equal(p.items[0].recoveryCode,'K25001');
 assert.equal(f.dest.data[5][1],'');const n=f.book.getSheetByName('_LH_CODES').data.length;
 assert.equal(f.commit(p).items[0].code,'K25001');assert.equal(f.dest.data[5][1],'K25001');
 assert.equal(f.book.getSheetByName('_LH_CODES').data.length,n);assert.equal(f.props.LH_COUNTER_K25,'2');
 assert.equal(f.c.LH_recoverBatch(p.batch.id).items[0].status,'DONE');
 f.dest.data[5][1]='';assert.equal(f.c.LH_recoverBatch(p.batch.id).items[0].status,'MISSING');assert.equal(f.dest.data[5][1],'');
 assert.equal(f.commit(f.prepare()).items[0].code,'K25001');
});

test('restoration stops changed/moved rows, conflicting codes and attempts to allocate another code',()=>{
 for(const mode of ['changed','moved','elsewhere','different-code','force-new']){
  const f=fixture();f.profile(f.dest,6,'An');const original=f.prepare();f.commit(original);f.dest.data[5][1]='';const p=f.prepare();
  if(mode==='changed')f.dest.data[5][2]='Changed';
  if(mode==='moved'){f.dest.data.splice(5,0,Array(29).fill(''));f.dest.data.pop();}
  if(mode==='elsewhere')f.profile(f.dest,9,'Wrong owner','','','K25001');
  if(mode==='different-code')f.dest.data[5][1]='K25099';
  const x=f.commit(p,[{id:p.items[0].id,choice:mode==='force-new'?'NEW':'RESTORE'}]);
  assert(['STALE','CONFLICT'].includes(x.items[0].status),mode);assert.notEqual(f.dest.data[5][1],'K25001',mode);
  assert.equal(f.book.getSheetByName('_LH_CODES').data.length,2);assert.equal(f.props.LH_COUNTER_K25,'1');
 }
});

test('a preview reports ambiguous reservations or a code already elsewhere without offering restoration',()=>{
 for(const mode of ['ambiguous','elsewhere']){
  const f=fixture();f.profile(f.dest,6,'An');f.commit(f.prepare());f.dest.data[5][1]='';
  if(mode==='ambiguous'){
   const ledger=f.book.getSheetByName('_LH_CODES'),row=ledger.data[1].slice(),p=JSON.parse(row[5]);
   row[0]='K25002';row[4]='another-operation:6';p[0].reservation.id=row[4];p[0].reservation.code=row[0];row[5]=JSON.stringify(p);ledger.data.push(row);
  }else f.profile(f.dest,9,'An','','','K25001');
  const p=f.prepare();assert.equal(p.items[0].state,'CONFLICT');assert.equal(p.items[0].selected,false);assert.equal(f.commit(p).items[0].status,'CONFLICT');assert.equal(f.dest.data[5][1],'');
 }
});

test('restoration retries unknown writes without a new reservation and bulk I/O stays bounded',()=>{
 const f=fixture();for(let i=0;i<300;i++)f.profile(f.dest,6+i,'Undo '+i);f.commit(f.prepare('new',f.dest,6,300));
 for(let i=0;i<300;i++)f.dest.data[5+i][1]='';
 const p=f.prepare('new',f.dest,6,300),before={...f.calls};
 f.dest.afterWrite=()=>{f.dest.afterWrite=null;throw Error('unknown restoration write');};assert.throws(()=>f.commit(p),/unknown/);
 const x=f.c.LH_recoverBatch(p.batch.id);assert(x.items.every(r=>r.status==='DONE'));assert.equal(f.book.getSheetByName('_LH_CODES').data.length,301);assert.equal(f.props.LH_COUNTER_K25,'300');
 assert(f.calls.read-before.read<40);assert(f.calls.write-before.write<20);assert(f.calls.flush-before.flush<7);
});

test('two prepared dialogs cannot allocate distinct codes for the same row after one reserves',()=>{
 const f=fixture();f.profile(f.dest,6,'An');const first=f.prepare(),second=f.prepare();
 f.failFlush();assert.throws(()=>f.commit(first),/lost/);const x=f.commit(second);
 assert.equal(x.items[0].status,'CONFLICT');assert.equal(f.dest.data[5][1],'');assert.equal(f.book.getSheetByName('_LH_CODES').data.length,2);
 assert.equal(f.commit(f.prepare()).items[0].code,'K25001');assert.equal(f.props.LH_COUNTER_K25,'1');
});
test('bulk transfers preserve source, leading zero, owner and template; duplicates do not block others',()=>{
 const f=fixture();for(let i=0;i<3;i++){const r=f.profile(f.src,6+i,'An '+i,'0912345678','a@x','K2300'+i);r[6]='Ads';r[8]=r[9]=r[10]=true;r[11]='Owner '+i;}
 f.profile(f.target,6,'Existing','','','K23000');const original=JSON.stringify(f.src.data);
 const p=f.prepare('transfer',f.src,6,3),x=f.commit(p,undefined,{targetId:f.target.id});assert.equal(x.items[0].status,'EXISTS');assert.equal(x.items.filter(r=>r.status==='DONE').length,2);
 const row=f.target.data.find(r=>r[1]==='K23001');assert.equal(row[3],'0912345678');assert.equal(row[11],'Owner 1');assert.deepEqual(row.slice(8,11),[false,false,false]);assert(row[7].includes('K23'));assert.equal(JSON.stringify(f.src.data),original);assert.equal(f.calls.validation,1);assert.equal(f.calls.format,1);
 assert.equal(x.batch.status,'DONE');const again=f.c.LH_recoverBatch(p.batch.id);assert.equal(f.target.data.filter(r=>r[1]==='K23001').length,1);assert.equal(again.items[1].status,'DONE');assert.equal(again.items[0].status,'EXISTS');assert.equal(again.batch.status,'DONE');
});
test('transfer missing capacity aborts before writing and unknown write recovery checks exact result',()=>{
 const f=fixture(8);f.profile(f.src,6,'A','','','K23001');f.profile(f.src,7,'B','','','K23002');f.profile(f.target,6,'Used','','','K26001');f.profile(f.target,7,'Used2','','','K26002');const p=f.prepare('transfer',f.src,6,2);assert.throws(()=>f.commit(p,undefined,{targetId:f.target.id}),/thiếu 1/);assert.equal(f.target.data.filter(r=>r[1]==='K23001').length,0);
 const g=fixture();const row=g.profile(g.src,6,'An','0912345678','','K23001');row[11]='Owner';const pg=g.prepare('transfer',g.src);g.target.afterWrite=r=>{g.target.afterWrite=null;throw Error('unknown write');};assert.throws(()=>g.commit(pg,undefined,{targetId:g.target.id,ownerMode:'override',owner:'Owner'}),/unknown/);assert.equal(g.c.LH_recoverBatch(pg.batch.id).items[0].status,'DONE');
});
test('scope limit, workbook guard, duplicate IDs and overlap are enforced',()=>{
 const f=fixture();assert.throws(()=>f.prepare('new',f.dest,6,301),/Vùng chọn/);f.locked(true);assert.throws(()=>f.prepare(),/thao tác khác/);f.locked(false);f.book.getId=()=> 'production';assert.throws(()=>f.prepare(),/chưa được cấu hình/);
 const g=fixture();g.profile(g.dest,6,'A','','','K23001');g.profile(g.dest,7,'B','','','K23001');const p=g.prepare('new',g.dest,6,2);assert(p.items.every(r=>r.state==='DUPLICATE'));
});
test('skipped rows remain deselected, historical reservations block reissue, and counters exceed 999',()=>{
 const f=fixture();f.profile(f.dest,6,'One');f.profile(f.dest,7,'Two');const p=f.prepare('new',f.dest,6,2),x=f.commit(p,[{id:p.items[0].id,choice:'NEW'}]);assert.equal(x.items[1].selected,false);assert.equal(f.dest.data[6][1],'');
 const g=fixture();g.props.LH_COUNTER_K25='999';g.profile(g.dest,6,'After 999');assert.equal(g.commit(g.prepare()).items[0].code,'K251000');
 const h=fixture();h.profile(h.dest,6,'Old pending');h.book.getSheetByName('_LH_CODES').data.push(['K25001','RESERVED','K25',1,'old-op',JSON.stringify([{name:'Old pending',phone:'',email:'',zalo:'',location:'K25:6'}]),'']);assert.equal(h.prepare().items[0].state,'PENDING');
});
test('a moved coded source is found by code, and formula/checkmark destinations are never overwritten',()=>{
 const f=fixture();f.profile(f.src,6,'One','','','K23001');const p=f.prepare('transfer',f.src);f.src.data.splice(5,0,Array(29).fill(''));f.src.data.pop();f.target.data[5][8]=true;f.target.data[6][7]='=SOME_FORMULA()';const x=f.commit(p,undefined,{targetId:f.target.id});assert.equal(x.items[0].status,'DONE');assert.equal(x.items[0].destinationRow,8);assert.equal(f.target.data[5][8],true);assert.equal(f.target.data[6][7],'=SOME_FORMULA()');
});
test('a deferred duplicate can use its completed representative in a later confirmation',()=>{
 const f=fixture();f.profile(f.dest,6,'One','0912345678');f.profile(f.dest,7,'One','0912345678');const p=f.prepare('new',f.dest,6,2);
 const first=f.commit(p,[{id:p.items[0].id,choice:'NEW'}]);assert.equal(first.items[0].status,'DONE');assert.equal(first.items[1].status,'DEFERRED');
 const second=f.commit(p,[{id:p.items[1].id,choice:'ROW:'+p.items[0].id}]);assert.equal(second.items[1].status,'EXISTS');assert.equal(f.dest.data[6][1],'');assert.equal(f.book.getSheetByName('_LH_CODES').data.length,2);
});
