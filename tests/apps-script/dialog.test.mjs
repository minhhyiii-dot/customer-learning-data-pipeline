import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const html=readFileSync(new URL('../../apps-script/Dialog.html',import.meta.url),'utf8'),script=html.match(/<script>([\s\S]*)<\/script>/)[1];
function browser(){
 const elements=new Map(),calls=[];
 const get=id=>{if(!elements.has(id))elements.set(id,{id,value:id==='filter'?'all':'',textContent:'',innerHTML:'',disabled:id==='apply',hidden:['recover','transfer'].includes(id),handlers:{},addEventListener(k,fn){this.handlers[k]=fn;}});return elements.get(id);};
 function runner(success,failure){return new Proxy({}, {get(t,key){if(key==='withSuccessHandler')return fn=>runner(fn,failure);if(key==='withFailureHandler')return fn=>runner(success,fn);return(...args)=>calls.push({name:key,args,success,failure});}});}
 const ctx=vm.createContext({document:{getElementById:get,querySelectorAll:()=>[]},google:{script:{run:runner(),host:{close(){}}}},performance:{now:()=>100}});
 vm.runInContext(script.replace('/*LH_DATA*/',JSON.stringify({kind:'new',batchId:'batch-test',sheetId:1,start:6,count:2})),ctx);
 const prepared={batch:{id:'batch-test',kind:'new_batch',sheet:'K25',start:6,count:2,status:'PREPARED'},items:[{id:'batch-test:6',row:6,name:'<img src=x onerror=bad()>',state:'READY',status:'PREPARED',choice:'NEW',selected:true,candidates:[]},{id:'batch-test:7',row:7,name:'Second',state:'READY',status:'PREPARED',choice:'NEW',selected:true,candidates:[]}]};
 return {ctx,get,calls,prepared};
}
test('dialog loads once, filters locally, escapes user text and sends only selected rows',()=>{
 const b=browser();assert.equal(b.calls.length,1);assert.equal(b.calls[0].name,'LH_prepareBatch');assert.equal(b.get('apply').disabled,true);b.calls[0].success(b.prepared);
 assert.equal(b.get('apply').disabled,false);assert(b.get('rows').innerHTML.includes('&lt;img'));assert(!b.get('rows').innerHTML.includes('<img'));assert.equal(b.get('all').checked,true);
 b.get('search').value='Second';b.get('search').handlers.input();assert.equal(b.calls.length,1);
 b.get('rows').handlers.change({target:{dataset:{id:'batch-test:7'},checked:false,classList:{contains:k=>k==='pick'}}});assert.equal(b.get('all').indeterminate,true);
 b.get('apply').onclick();assert.equal(b.calls[1].name,'LH_commitBatch');assert.equal(b.calls[1].args[1].length,1);assert.equal(b.calls[1].args[1][0].id,'batch-test:6');assert.equal(b.get('apply').disabled,true);
});
test('server failure leaves a usable recovery action and does not allow blind resubmission',()=>{
 const b=browser();b.calls[0].success(b.prepared);b.get('apply').onclick();b.calls[1].failure({message:'Lost response'});assert(b.get('status').textContent.includes('Lost response'));assert.equal(b.get('apply').disabled,true);assert.equal(b.get('recover').hidden,false);assert.equal(b.get('recover').disabled,false);
 b.get('recover').onclick();assert.equal(b.calls[2].name,'LH_recoverBatch');b.calls[2].success({...b.prepared,items:b.prepared.items.map(r=>({...r,state:'DONE',status:'DONE'})),message:'Recovered'});assert.equal(b.get('status').textContent,'Recovered');assert(b.get('counts').textContent.includes('2 đã ghi'));
});

test('Undo recovery is offered directly in a new selection without allowing a new code',()=>{
 const b=browser();const p={...b.prepared,items:[{...b.prepared.items[0],state:'RECOVERABLE',choice:'RESTORE',recoveryCode:'K25001'}]};
 b.calls[0].success(p);assert(b.get('rows').innerHTML.includes('Khôi phục mã K25001 đã giữ'));
 assert(!b.get('rows').innerHTML.includes('Xác nhận khách mới'));assert(b.get('status').textContent.includes('hoàn tác'));
 b.get('apply').onclick();assert.equal(b.calls[1].args[1][0].choice,'RESTORE');assert.equal(b.get('close').disabled,true);
 b.calls[1].success({...p,items:p.items.map(r=>({...r,state:'DONE',status:'DONE'})),message:'Restored'});
 assert.equal(b.get('close').disabled,false);assert.equal(b.get('apply').disabled,true);
});

test('dialog shows exact separated rows, and long selections keep the table usable',()=>{
 const b=browser(),p={...b.prepared,batch:{...b.prepared.batch,rows:[9,11,14],count:3},items:[9,11,14].map(r=>({...b.prepared.items[0],id:'batch-test:'+r,row:r}))};
 b.calls[0].success(p);assert(b.get('scope').textContent.includes('3 dòng đã chọn: 9, 11, 14'));assert(!b.get('scope').textContent.includes('9–14'));
 const rows=Array.from({length:300},(_,i)=>6+2*i);b.calls[0].success({...p,batch:{...p.batch,rows,count:300}});
 assert(b.get('scope').textContent.length<250);assert(b.get('scope').textContent.includes('…'));assert(b.get('scope').title.endsWith('602, 604'));
 assert.equal(b.calls.length,1);
});
