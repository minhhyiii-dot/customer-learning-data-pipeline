/* Bulk planning is pure: service calls stay in batch-runtime.gs. */
function LH_selectionRows_(selection,maxRow) {
  let rows=selection.rows;
  if(rows===undefined){
    const start=Number(selection.start),count=Number(selection.count);
    if(!Number.isInteger(start)||!Number.isInteger(count)||start<6||count<1||count>300||start+count-1>maxRow)throw Error('Vùng chọn không hợp lệ.');
    rows=Array.from({length:count},(_,i)=>start+i);
  }
  if(!Array.isArray(rows)||rows.some(r=>!Number.isInteger(r)||r<6||r>maxRow))throw Error('Vùng chọn không hợp lệ.');
  rows=Array.from(new Set(rows)).sort((a,b)=>a-b);
  if(!rows.length||rows.length>300)throw Error('Chọn từ 1 đến 300 dòng riêng biệt, từ hàng 6 trở xuống.');
  return rows;
}
function LH_runs_(items, key) {
  const sorted=items.slice().sort((a,b)=>a[key]-b[key]), out=[];
  sorted.forEach(x=>{const last=out[out.length-1];if(last&&last[last.length-1][key]+1===x[key])last.push(x);else out.push([x]);});
  return out;
}
function LH_index_(records) {
  const index={phone:new Map(),email:new Map(),name:new Map()};
  records.forEach(r=>['phone','email','name'].forEach(k=>{
    const value=(k==='phone'?LH_phone_:k==='email'?LH_email_:LH_name_)(r[k]);
    if(value){if(!index[k].has(value))index[k].set(value,[]);index[k].get(value).push(r);}
  }));return index;
}
function LH_lookup_(p,index,ownId) {
  const found=new Map();
  ['phone','email','name'].forEach(k=>{
    const value=(k==='phone'?LH_phone_:k==='email'?LH_email_:LH_name_)(p[k]);
    (index[k].get(value)||[]).forEach(r=>{
      if(r.itemId&&r.itemId===ownId)return;
      const key=r.code||('ROW:'+r.itemId);let c=found.get(key);
      if(!c){c={key,code:r.code||'',itemId:r.itemId||'',name:r.name,phone:r.phone,email:r.email,locations:[],phoneMatch:false,emailMatch:false,nameMatch:false,unavailable:!!r.unavailable};found.set(key,c);}
      c[k+'Match']=true;
      if(r.location&&c.locations.indexOf(r.location)<0)c.locations.push(r.location);
    });
  });
  return Array.from(found.values()).sort((a,b)=>(Number(b.phoneMatch)+Number(b.emailMatch))-(Number(a.phoneMatch)+Number(a.emailMatch))||a.key.localeCompare(b.key));
}
function LH_classify_(items,records,duplicates,pending) {
  const drafts=items.filter(r=>!r.code&&LH_eligible_(r.profile)).map(r=>({...r.profile,itemId:r.id,location:r.sheet+':'+r.row}));
  const index=LH_index_(records.concat(drafts));
  return items.map(r=>{
    const x={...r,candidates:[],choice:'SKIP',selected:false};
    if(r.code){x.state=duplicates.has(r.code)?'DUPLICATE':'EXISTING';return x;}
    if(!LH_eligible_(r.profile)){x.state='EMPTY';return x;}
    if(pending.has(r.row)){x.state='PENDING';x.message='Phục hồi thao tác '+pending.get(r.row);return x;}
    x.candidates=LH_lookup_(r.profile,index,r.id);
    const contacts=x.candidates.some(c=>c.phoneMatch||c.emailMatch);
    x.state=contacts?'REVIEW':x.candidates.length?'NAME_HINT':'READY';
    x.choice=contacts?'SKIP':'NEW';x.selected=true;return x;
  });
}
function LH_chooseEmpty_(rows,count) {
  const empty=rows.filter(r=>LH_blankRow_(r.values,r.formulas));
  if(empty.length<count)throw Error('Khóa đích thiếu '+(count-empty.length)+' dòng trống sạch. Hãy bổ sung dòng theo mẫu trước khi ghi.');
  const run=LH_runs_(empty,'row').find(r=>r.length>=count);
  return (run||empty).slice(0,count);
}
function LH_decisions_(items,decisions) {
  if(!Array.isArray(decisions)||decisions.length>300)throw Error('Danh sách xác nhận không hợp lệ.');
  const byId=new Map(items.map(r=>[r.id,r])), chosen=new Map();
  decisions.forEach(d=>{
    if(!byId.has(d.id)||chosen.has(d.id)||typeof d.choice!=='string')throw Error('Dòng xác nhận không hợp lệ hoặc bị lặp.');
    if(d.choice!=='SKIP')chosen.set(d.id,d.choice);
  });
  const visiting=new Set(),done=new Set();
  function visit(id){if(done.has(id))return;if(visiting.has(id))throw Error('Các dòng đại diện đang tham chiếu vòng. Hãy chọn một khách mới hoặc mã đã có.');visiting.add(id);const ch=chosen.get(id);if(ch&&ch.startsWith('ROW:')){const ref=ch.slice(4),target=byId.get(ref);if(ref===id||(!chosen.has(ref)&&(!target||!target.code||!['DONE','EXISTS','EXISTING'].includes(target.status))))throw Error('Dòng đại diện chưa được xác nhận.');if(chosen.has(ref))visit(ref);}visiting.delete(id);done.add(id);}
  chosen.forEach((v,k)=>visit(k));return chosen;
}
