import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const c=vm.createContext({}); vm.runInContext(readFileSync(new URL('../../apps-script/core.js',import.meta.url),'utf8'),c);
const plain=x=>JSON.parse(JSON.stringify(x));
test('comparison normalizes Vietnamese phones, email and NFC; retains accents',()=>{
  for(const p of ['+84 912.345.678','0084912345678','84912345678','0912-345-678']) assert.equal(c.LH_phone_(p),'0912345678');
  assert.equal(c.LH_email_(' A@Example.COM\r '),'a@example.com');
  assert.equal(c.LH_name_('  NGUYỄN   Anh '),c.LH_name_('Nguyễn Anh'));
  assert.notEqual(c.LH_name_('Nguyễn Anh'),c.LH_name_('Nguyen Anh'));
});
test('candidate conflicts, shared contact and name-only remain explicit choices',()=>{
  const rs=[{code:'K23001',name:'An',phone:'0912345678',email:'a@x',location:'K23:6'},{code:'K23001',name:'An',phone:'0912345678',email:'a@x',location:'K24:6'},{code:'K24001',name:'An',email:'b@x'},{code:'K22001',name:'Bình',phone:'0912345678'}];
  const x=plain(c.LH_candidates_({name:'An',phone:'+84912345678',email:'B@x'},rs));
  assert.equal(x.length,3);assert.equal(x.find(r=>r.code==='K23001').locations.length,2);
  assert.equal(x.find(r=>r.code==='K24001').emailMatch,true);
  assert.equal(c.LH_candidates_({name:'An'},rs).length,2);
  assert(c.LH_eligible_({zalo:'only zalo'}));assert(!c.LH_eligible_({source:'ads',owner:'Duy',note:'abc'}));
});
test('reservations and deleted high-water IDs are not reused; prefix and >999',()=>{
 assert.deepEqual(plain(c.LH_nextCode_('k025',['K25001','K25007'],2)),{code:'K25008',sequence:8});
 assert.equal(c.LH_nextCode_('K26',['K25099'],0).code,'K26001');
 assert.equal(c.LH_nextCode_('K25',['K25999'],0).code,'K251000');
 assert.equal(c.LH_nextCode_('K25',[],1000).code,'K251001');
});
test('duplicate scope is one tab; checkbox-only templates are empty',()=>{
 assert.equal(c.LH_sameTabDuplicates_([{sheetId:1,code:'A',row:6},{sheetId:2,code:'A',row:6},{sheetId:1,code:'A',row:9}])[0].remove.row,9);
 assert(c.LH_blankRow_([1,'','','',false]));assert(!c.LH_blankRow_([1,'','','',true]));
 assert(!c.LH_blankRow_([1,'',''],['','=X()','']));
});
function storeFixture(fail) {
 const row={code:'',fingerprint:'f',fingerprintWithoutCode:'p'},reservations=[],writes=[],state={};
 return {row,reservations,writes,state,readTarget:()=>({...row}),reservation:id=>reservations.find(x=>x.id===id),
 reserve(r){const x={id:r.id,code:'K25001'};reservations.push(x);if(fail==='reserved'){fail='';throw Error('lost response');}return x;},
 write(r,code){row.code=code;writes.push(code);if(fail==='written'){fail='';throw Error('lost response');}},
 finish(r,code){state.status=r.status='DONE';r.code=code;}};
}
test('retry after reservation or write loss consumes one code and one row',()=>{
 for(const fail of ['reserved','written']){const s=storeFixture(fail),r={id:'op',fingerprint:'f',fingerprintWithoutCode:'p'};
  assert.throws(()=>c.LH_allocate_(s,r,{new:true}));assert.equal(c.LH_allocate_(s,r,{new:true}).code,'K25001');
  c.LH_allocate_(s,r,{new:true});assert.equal(s.reservations.length,1);assert.equal(s.writes.length,1);
 }
});
test('changed row cannot receive a reserved code',()=>{const s=storeFixture(),r={id:'op',fingerprint:'old'};assert.throws(()=>c.LH_allocate_(s,r,{new:true}),/thay đổi/);assert.equal(s.reservations.length,0);});
test('completed request history does not reopen an earlier RESERVED event',()=>{
 const r={kind:'transfer',sheetId:1,row:6,fingerprint:'f'},row=status=>['id','transfer',status,'K23001',1,'K23',6,'f'];
 assert.equal(c.LH_pendingRequest_([row('PREPARED'),row('RESERVED'),row('DONE')],r),undefined);
 assert.equal(c.LH_pendingRequest_([row('PREPARED'),row('RESERVED')],r)[2],'RESERVED');
});
