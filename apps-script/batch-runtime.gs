/** @OnlyCurrentDoc */
const LH_BATCH_VERSION = 2;
function LH_batchSelection_(b,kind) {
  const list=b.getActiveRangeList(),ranges=list?list.getRanges():[b.getActiveRange()];
  if(!ranges.length||ranges.some(r=>!r))throw Error('Hãy chọn các dòng khách cần xử lý.');
  const s=ranges[0].getSheet(),selected=new Set();LH_cohort_(s.getName());
  ranges.forEach(r=>{
    if(r.getSheet().getSheetId()!==s.getSheetId())throw Error('Chỉ chọn các dòng trong cùng một tab khóa.');
    const first=r.getRow(),height=r.getNumRows();
    if(first<6||height>300)throw Error('Chọn từ hàng 6 trở xuống, tối đa 300 dòng riêng biệt mỗi lượt.');
    for(let n=first;n<first+height;n++){
      selected.add(n);if(selected.size>300)throw Error('Tối đa 300 dòng riêng biệt mỗi lượt.');
    }
  });
  const rows=LH_selectionRows_({rows:Array.from(selected)},s.getMaxRows());
  return {kind,sheetId:s.getSheetId(),rows,start:rows[0],count:rows.length,batchId:Utilities.getUuid()};
}
function LH_showBatch_(kind,selection) {
  try {
    const b=LH_book_(),data=selection||LH_batchSelection_(b,kind);
    const json=JSON.stringify(data).replace(/</g,'\\u003c');
    SpreadsheetApp.getUi().showModalDialog(HtmlService.createHtmlOutput(LH_DIALOG_HTML.replace('/*LH_DATA*/',json)).setWidth(1100).setHeight(720),kind==='transfer'?'Đăng ký sang khóa khác':'Cấp mã khách');
  }catch(e){SpreadsheetApp.getUi().alert(e.message);}
}
function LH_append_(sheet,rows) {
  if(!rows.length)return 0;
  const start=Math.max(2,sheet.getLastRow()+1),end=start+rows.length-1;
  if(end>sheet.getMaxRows())sheet.insertRowsAfter(sheet.getMaxRows(),Math.max(500,end-sheet.getMaxRows()));
  sheet.getRange(start,1,rows.length,rows[0].length).setValues(rows);return start;
}
function LH_batchSave_(b,batch,items,status) {
  batch.status=status;batch.updated=new Date().toISOString();
  const row=r=>[r.id,r.kind,r.status,r.code||'',r.sheetId||batch.sheetId,r.sheet||batch.sheet,r.row||0,r.fingerprint||'',JSON.stringify(r),batch.updated];
  const parent={...batch,id:batch.id,version:2,kind:batch.kind};
  const rows=[row(parent)].concat(items.map(r=>row({...r,version:2,batchId:batch.id,kind:batch.kind+'_item'})));
  if(rows.some(r=>String(r[8]).length>45000))throw Error('Một hồ sơ quá dài để lưu nhật ký an toàn. Rút gọn ghi chú rồi mở lại.');
  const start=LH_append_(b.getSheetByName('_LH_LOG'),rows);
  PropertiesService.getDocumentProperties().setProperty('LH_BATCH_'+batch.id,JSON.stringify({start,count:rows.length}));
  return {batch,items};
}
function LH_batchLoad_(b,id) {
  if(typeof id!=='string'||!id||id.length>100)throw Error('Mã lượt chạy không hợp lệ.');
  const props=PropertiesService.getDocumentProperties(),raw=props.getProperty('LH_BATCH_'+id);let rows=[];
  if(raw){const p=JSON.parse(raw);rows=b.getSheetByName('_LH_LOG').getRange(p.start,1,p.count,10).getValues();}
  if(!rows.length||String(rows[0][0])!==id){rows=LH_data_(b,'_LH_LOG',10).filter(r=>String(r[0])===id||String(r[0]).startsWith(id+':'));}
  const latest=new Map();rows.forEach(r=>{if(r[8]){const x=JSON.parse(r[8]);if(x.version===2)latest.set(x.id,x);}});
  const batch=latest.get(id);if(!batch)throw Error('Không tìm thấy lượt chạy.');
  return {batch,items:Array.from(latest.values()).filter(x=>x.batchId===id).sort((a,b)=>a.row-b.row)};
}
function LH_batchSnapshot_(b,sourceId,targetId) {
  const tables=new Map(),records=[],liveCodes=new Set(),byCode=new Map(),owners=new Set();
  LH_cohorts_(b).forEach(s=>{
    const full=s.getSheetId()===sourceId||s.getSheetId()===targetId;
    const width=full?29:13,n=s.getMaxRows()-5;
    const values=n>0?s.getRange(6,1,n,width).getDisplayValues():[];
    const t={s,rows:values.map((v,i)=>({row:i+6,values:v,code:LH_text_(v[1]).toUpperCase()})),byCode:new Map()};
    t.rows.forEach(r=>{
      if(r.values[11])owners.add(r.values[11]);
      if(r.code){liveCodes.add(r.code);if(!t.byCode.has(r.code))t.byCode.set(r.code,[]);t.byCode.get(r.code).push(r);if(!byCode.has(r.code))byCode.set(r.code,[]);byCode.get(r.code).push({...r,sheetId:s.getSheetId()});records.push({...LH_profile_(r.values),code:r.code,location:s.getName()+':'+r.row});}
    });tables.set(s.getSheetId(),t);
  });
  const ledger=LH_ledgers_(b),reserved=new Map();
  ledger.forEach(x=>{
    if(x.op)reserved.set(x.op,x);
    (x.profiles||[]).forEach(p=>{
      if(/^Neon snapshot\b/i.test(p.location||''))return;
      // Locations on old ledger profiles can be stale after sorting. Current Sheet locations win.
      records.push({...p,code:x.code,location:liveCodes.has(x.code)?'':(p.location||'Sổ mã lịch sử'),unavailable:x.status==='RESERVED'&&!liveCodes.has(x.code)});
    });
  });
  return {tables,records,ledger,reserved,byCode,liveCodes,owners:Array.from(owners).sort()};
}
function LH_batchView_(batch,items,extra) {
  return {batch:{id:batch.id,kind:batch.kind,sheet:batch.sheet,start:batch.start,count:batch.count,rows:batch.rows||items.map(r=>r.row),status:batch.status,targetId:batch.targetId||null},
    targets:batch.targets||[],owners:batch.owners||[],
    items:items.map(r=>({id:r.id,row:r.row,name:r.profile.name,phone:r.profile.phone,email:r.profile.email,code:r.code||'',owner:r.owner||'',state:r.state,status:r.status,message:r.message||'',choice:r.choice||'SKIP',selected:!!r.selected,candidates:r.candidates||[],recoveryCode:r.recovery?r.recovery.code:'',destinationRow:r.destinationRow||null})),...extra};
}
// Undo changes the Sheet, not the durable ledger. Offer an explicit, row-bound
// restoration instead of silently allocating again or recreating deleted rows.
function LH_codeRecoveries_(items,snap,source) {
  const byRow=new Map(items.map(r=>[r.row,r])),found=new Map(),pending=new Map();
  snap.ledger.filter(x=>['RESERVED','REUSE_RESERVED','WRITTEN'].includes(x.status)).forEach(x=>(x.profiles||[]).forEach(p=>{
    const saved=p.reservation;
    if(saved&&saved.kind==='new_batch_item'&&saved.sheetId===source.s.getSheetId()){
      const r=byRow.get(saved.row);
      if(r&&!r.code&&r.fingerprint===saved.fingerprint){
        if(!found.has(r.row))found.set(r.row,new Map());
        found.get(r.row).set(x.op,{op:x.op,code:x.code});
      }
    }else if(!saved&&['RESERVED','REUSE_RESERVED'].includes(x.status)){
      const r=items.find(y=>!y.code&&p.location===y.sheet+':'+y.row&&JSON.stringify(y.profile)===JSON.stringify({name:p.name||'',phone:p.phone||'',email:p.email||'',zalo:p.zalo||''}));
      if(r)pending.set(r.row,x.op);
    }
  }));
  found.forEach((matches,row)=>{
    const r=byRow.get(row),values=Array.from(matches.values());
    if(values.length!==1){r.recoveryConflict='Có nhiều mã giữ chỗ cho dòng này. Cần đối soát; không cấp mã khác.';pending.set(row,'');return;}
    const recovery=values[0],existing=source.byCode.get(recovery.code)||[];
    if(existing.length){r.recoveryConflict='Mã '+recovery.code+' đã có tại dòng '+existing.map(x=>x.row).join(', ')+'. Cần đối soát; không ghi thêm.';pending.set(row,'');return;}
    r.recovery=recovery;pending.set(row,recovery.op);
  });
  return pending;
}
function LH_prepareBatch(selection) {
  const started=Date.now();
  return LH_lock_(b=>{
    const kind=selection&&selection.kind,id=selection&&selection.batchId,s=b.getSheetById(Number(selection&&selection.sheetId));
    if(!s||!['new','transfer'].includes(kind)||!id||!/^[\w-]{8,100}$/.test(id))throw Error('Yêu cầu chuẩn bị lô không hợp lệ.');
    LH_cohort_(s.getName());const rows=LH_selectionRows_(selection,s.getMaxRows()),start=rows[0],count=rows.length;
    const old=PropertiesService.getDocumentProperties().getProperty('LH_BATCH_'+id);
    if(old){const x=LH_batchLoad_(b,id);return LH_batchView_(x.batch,x.items,{prepareMs:Date.now()-started});}
    const snap=LH_batchSnapshot_(b,s.getSheetId()),table=snap.tables.get(s.getSheetId());
    const batch={id,version:2,kind:kind+'_batch',sheetId:s.getSheetId(),sheet:s.getName(),start,count,rows,created:new Date().toISOString()};
    let items=rows.map(row=>table.rows[row-6]).map(r=>({id:id+':'+r.row,version:2,batchId:id,kind:kind+'_batch_item',status:'PREPARED',sheetId:s.getSheetId(),sheet:s.getName(),row:r.row,code:r.code,profile:LH_profile_(r.values),owner:r.values[11],values:r.values,fingerprint:LH_fp_(r.values),fingerprintWithoutCode:LH_fp_(r.values,true)}));
    const duplicates=new Set(Array.from(table.byCode).filter(x=>x[1].length>1).map(x=>x[0])),pending=kind==='new'?LH_codeRecoveries_(items,snap,table):new Map();
    if(kind==='new')items=LH_classify_(items,snap.records,duplicates,pending).map(r=>{
      if(r.recovery){r.state='RECOVERABLE';r.choice='RESTORE';r.selected=true;r.message='Ô mã đang trống. Xác nhận để khôi phục đúng '+r.recovery.code+' đã giữ; không cấp số mới.';}
      else if(r.recoveryConflict){r.state='CONFLICT';r.message=r.recoveryConflict;}
      return r;
    });
    else items=items.map(r=>({...r,state:!r.code?'NO_CODE':duplicates.has(r.code)?'DUPLICATE':'READY',selected:!!r.code&&!duplicates.has(r.code),choice:'TRANSFER'}));
    const targets=Array.from(snap.tables.values()).filter(t=>t.s.getSheetId()!==s.getSheetId()).map(t=>({id:t.s.getSheetId(),name:t.s.getName()}));
    batch.targets=targets;batch.owners=snap.owners;
    items.forEach(r=>{if(['EXISTING','EMPTY','DUPLICATE','NO_CODE','PENDING','CONFLICT'].includes(r.state))r.status=r.state;});
    LH_batchSave_(b,batch,items,'PREPARED');
    return LH_batchView_(batch,items,{targets,owners:snap.owners,prepareMs:Date.now()-started});
  });
}
function LH_batchOutcome_(r,status,message) {r.status=status;r.state=status;r.message=message;return r;}
function LH_batchReservations_(snap,items) {
  items.forEach(r=>{const saved=snap.reserved.get(r.id);if(saved){const info=(saved.profiles||[]).map(p=>p.reservation).find(Boolean);if(info){const status=r.status;Object.assign(r,info);r.ledgerRow=saved.row;r.code=saved.code;r.status=status==='DONE'||saved.status==='WRITTEN'?'DONE':'RESERVED';if(r.status==='DONE')r.state='DONE';}}
    else if(r.recovery){const held=snap.reserved.get(r.recovery.op);if(held&&held.code===r.recovery.code){r.ledgerRow=held.row;r.code=held.code;}}
  });
}
function LH_batchWriteRuns_(s,items,column,width,values) {
  LH_runs_(items,'destinationRow').forEach(run=>{
    const range=s.getRange(run[0].destinationRow,column,run.length,width);
    if(column===2&&width===1)range.setNumberFormat('@');
    range.setValues(run.map(values));
  });
}
function LH_batchFinish_(b,batch,items,finished) {
  const changed=finished.filter(r=>r.ledgerRow);
  LH_runs_(changed,'ledgerRow').forEach(run=>b.getSheetByName('_LH_CODES').getRange(run[0].ledgerRow,2,run.length,1).setValues(run.map(()=>['WRITTEN'])));
  const status=items.every(r=>['DONE','EXISTS','EXISTING','EMPTY','DUPLICATE','NO_CODE','SKIPPED'].includes(r.status))?'DONE':'PARTIAL';
  LH_batchSave_(b,batch,items,status);SpreadsheetApp.flush();
}
function LH_commitBatch(id,decisions,options) {
  const started=Date.now();
  return LH_lock_(b=>{
    const loaded=LH_batchLoad_(b,id),batch=loaded.batch,items=loaded.items;
    const chosen=LH_decisions_(items,decisions||[]),targetId=batch.kind==='transfer_batch'?Number((options||{}).targetId):batch.sheetId;
    items.forEach(r=>r.selected=chosen.has(r.id));
    if(batch.kind==='transfer_batch'&&(!targetId||targetId===batch.sheetId||(batch.targetId&&batch.targetId!==targetId)))throw Error('Khóa đích không hợp lệ hoặc khác lần ghi trước.');
    const snap=LH_batchSnapshot_(b,batch.sheetId,targetId),source=snap.tables.get(batch.sheetId),target=snap.tables.get(targetId);
    if(!source||!target)throw Error('Không còn tab nguồn/đích.');
    LH_batchReservations_(snap,items);
    if(batch.kind==='transfer_batch')LH_planTransfers_(b,batch,items,chosen,options||{},snap,source,target);
    else LH_planAllocations_(b,batch,items,chosen,snap,source);
    const writes=items.filter(r=>r.status==='RESERVED'&&r.writeReady),finished=[];
    // Reservations and their per-row decisions must be durable before any business write.
    LH_batchSave_(b,batch,items,'RESERVED');SpreadsheetApp.flush();
    if(writes.length){
      // Re-read immediately before writing; DocumentLock does not prevent manual Sheet edits.
      const check=target.s.getRange(6,1,target.s.getMaxRows()-5,29).getDisplayValues();
      const formulas=batch.kind==='transfer_batch'?target.s.getRange(6,1,target.s.getMaxRows()-5,29).getFormulas():null;
      writes.forEach(r=>{
        const row=check[r.destinationRow-6];
        if(!row||(batch.kind==='new_batch'?LH_fp_(row)!==r.fingerprint:!LH_blankRow_(row.map((v,i)=>i>=8&&i<=10&&v==='FALSE'?false:v),formulas[r.destinationRow-6])))LH_batchOutcome_(r,'STALE','Dòng vừa thay đổi; mã giữ chỗ vẫn được bảo lưu.');
      });
      const valid=writes.filter(r=>r.status==='RESERVED');
      if(batch.kind==='new_batch')LH_batchWriteRuns_(target.s,valid,2,1,r=>[r.code]);
      else LH_writeTransfers_(b,target.s,valid);
      SpreadsheetApp.flush();
      const actual=target.s.getRange(6,1,target.s.getMaxRows()-5,29).getDisplayValues(),seen=new Map();
      actual.forEach((v,i)=>{const code=LH_text_(v[1]).toUpperCase();if(code){if(!seen.has(code))seen.set(code,[]);seen.get(code).push({row:i+6,values:v});}});
      valid.forEach(r=>{const matches=seen.get(r.code)||[];if(matches.length===1&&matches[0].row===r.destinationRow&&LH_batchWrittenMatches_(r,matches[0].values)){LH_batchOutcome_(r,'DONE','Đã ghi '+r.code+' tại '+target.s.getName()+':'+r.destinationRow);finished.push(r);}else LH_batchOutcome_(r,'VERIFY','Cần phục hồi để kiểm tra kết quả ghi.');});
    }
    // Recovered rows already present also need their reservation status finalized.
    items.filter(r=>r.status==='DONE'&&r.ledgerRow&&!finished.includes(r)).forEach(r=>finished.push(r));
    LH_batchFinish_(b,batch,items,finished);
    const written=items.filter(r=>r.status==='DONE').length,existing=items.filter(r=>r.status==='EXISTS'||r.status==='EXISTING').length,empty=items.filter(r=>r.status==='EMPTY'||r.status==='SKIPPED').length;
    return LH_batchView_(batch,items,{commitMs:Date.now()-started,message:'Đã ghi '+written+' dòng · '+existing+' dòng đã có · '+empty+' dòng bỏ qua · '+(items.length-written-existing-empty)+' dòng chờ/cần đối soát.'});
  });
}
function LH_batchWrittenMatches_(r,values) {
  if(r.kind==='new_batch_item')return LH_fp_(values,true)===r.fingerprintWithoutCode;
  return JSON.stringify(values.slice(2,7))===JSON.stringify(r.values.slice(2,7))&&values[11]===r.transferOwner&&values[7]===r.transferNote&&values.slice(8,11).every(v=>v==='FALSE');
}
function LH_planAllocations_(b,batch,items,chosen,snap,source) {
  const used=new Set(snap.ledger.map(x=>x.code).concat(Array.from(snap.liveCodes))),props=PropertiesService.getDocumentProperties(),prefix=LH_cohort_(source.s.getName());
  const counterBefore=props.getProperty('LH_COUNTER_'+prefix);
  if(batch.counterBefore===undefined)batch.counterBefore=counterBefore;
  let counter=counterBefore==null?0:Number(counterBefore);
  used.forEach(code=>{const tail=code.slice(prefix.length);if(code.startsWith(prefix)&&/^\d{3,}$/.test(tail))counter=Math.max(counter,Number(tail));});
  if(!Number.isSafeInteger(counter)||counter<0||!Number.isSafeInteger(counter+items.length))throw Error('Bộ đếm không hợp lệ.');
  const currentIndex=LH_index_(snap.records.concat(items.filter(r=>!r.code&&LH_eligible_(r.profile)).map(r=>({...r.profile,itemId:r.id,location:r.sheet+':'+r.row}))));
  const recoveryChecks=items.map(r=>({...r})),freshPending=LH_codeRecoveries_(recoveryChecks,snap,source),recoveriesById=new Map(recoveryChecks.map(r=>[r.id,r]));
  const byId=new Map(items.map(r=>[r.id,r])),planned=new Map(),reservations=[];
  function plan(r){
    if(planned.has(r.id))return;planned.set(r.id,true);r.writeReady=false;
    if(r.recovery){
      if(r.status==='DONE'){
        const matches=source.byCode.get(r.code)||[];
        if(matches.length!==1||matches[0].row!==r.row||!LH_batchWrittenMatches_(r,matches[0].values))LH_batchOutcome_(r,'MISSING','Mã đã khôi phục bị xóa/thay đổi. Chọn lại dòng và mở menu để xác nhận khôi phục.');
        return;
      }
      const choice=chosen.get(r.id);
      if(!choice){r.status='DEFERRED';r.message='Chưa xác nhận khôi phục mã đã giữ.';return;}
      if(choice!=='RESTORE'){LH_batchOutcome_(r,'CONFLICT','Dòng này phải khôi phục mã đã giữ, không cấp mã khác.');return;}
      const held=snap.reserved.get(r.recovery.op),saved=held&&(held.profiles||[]).map(p=>p.reservation).find(p=>p&&p.id===r.recovery.op);
      if(!held||!['RESERVED','REUSE_RESERVED','WRITTEN'].includes(held.status)||held.code!==r.recovery.code||!saved||saved.kind!=='new_batch_item'||saved.sheetId!==batch.sheetId||saved.row!==r.row||saved.fingerprint!==r.fingerprint){LH_batchOutcome_(r,'CONFLICT','Bằng chứng giữ chỗ đã thay đổi. Mở lại để đối soát.');return;}
      const matches=source.byCode.get(held.code)||[],live=source.rows[r.row-6];
      if(matches.length){
        if(matches.length===1&&matches[0].row===r.row&&LH_batchWrittenMatches_(r,matches[0].values)){r.destinationRow=r.row;LH_batchOutcome_(r,'DONE','Mã đã được khôi phục.');}
        else LH_batchOutcome_(r,'CONFLICT','Mã đã xuất hiện ở dòng khác hoặc hồ sơ đã đổi. Không ghi thêm.');
        return;
      }
      if(!live||LH_fp_(live.values)!==r.fingerprint){LH_batchOutcome_(r,'STALE','Hồ sơ hoặc vị trí dòng đã thay đổi. Không khôi phục tự động; mở lại để đối soát.');return;}
      r.code=held.code;r.ledgerRow=held.row;r.destinationRow=r.row;r.status='RESERVED';r.writeReady=true;return;
    }
    const held=snap.reserved.get(r.id),matches=source.byCode.get(r.code)||[];
    if(r.status==='DONE'){
      if(matches.length!==1||!LH_batchWrittenMatches_(r,matches[0].values))LH_batchOutcome_(r,'MISSING','Dòng đã ghi không còn khớp; cần đối soát, không tự tạo lại.');
      return;
    }
    if(held){
      if(matches.length){if(matches.length===1&&LH_batchWrittenMatches_(r,matches[0].values)){r.destinationRow=matches[0].row;LH_batchOutcome_(r,'DONE','Đã tìm thấy mã đã ghi.');}else LH_batchOutcome_(r,'CONFLICT','Mã giữ chỗ đã xuất hiện ở hồ sơ khác.');return;}
      const live=source.rows[r.row-6];if(!live||LH_fp_(live.values)!==r.fingerprint){LH_batchOutcome_(r,'STALE','Hồ sơ đã thay đổi; không ghi lại mã giữ chỗ.');return;}
      r.status='RESERVED';r.destinationRow=r.row;r.writeReady=true;return;
    }
    if(['EXISTING','EXISTS','EMPTY','DUPLICATE','PENDING','MISSING','CONFLICT'].includes(r.state))return;
    const choice=chosen.get(r.id);if(!choice){r.status='DEFERRED';r.message='Chưa xác nhận';return;}
    if(freshPending.has(r.row)){
      const check=recoveriesById.get(r.id);
      LH_batchOutcome_(r,'CONFLICT',check.recoveryConflict||'Dòng vừa có mã giữ chỗ từ lượt khác. Mở lại menu để khôi phục mã cũ.');return;
    }
    const live=source.rows[r.row-6];
    if(!live||LH_fp_(live.values)!==r.fingerprint){LH_batchOutcome_(r,'STALE','Hồ sơ hoặc vị trí dòng đã thay đổi. Mở lại menu.');return;}
    const fresh=LH_lookup_(r.profile,currentIndex,r.id),previous=r.candidates||[];
    const newlyConflicting=fresh.some(c=>(c.phoneMatch||c.emailMatch)&&!previous.some(p=>(p.key===c.key||(p.itemId&&byId.get(p.itemId)&&byId.get(p.itemId).code===c.code))&&(p.phoneMatch||p.emailMatch)));
    if(newlyConflicting){LH_batchOutcome_(r,'REVIEW','Vừa xuất hiện liên hệ trùng. Mở lại menu để đối soát.');return;}
    r.choice=choice;
    if(choice==='RESTORE'){LH_batchOutcome_(r,'CONFLICT','Không có bằng chứng mã giữ chỗ cho dòng này.');return;}
    if(choice==='NEW'){
      do{counter++;r.code=prefix+String(counter).padStart(3,'0');}while(used.has(r.code));used.add(r.code);r.sequence=counter;
    }else{
      const referenced=choice.startsWith('ROW:')?byId.get(choice.slice(4)):null;
      const candidate=fresh.find(c=>c.key===choice||(referenced&&c.code&&c.code===referenced.code));
      if(!candidate||candidate.unavailable){LH_batchOutcome_(r,'REVIEW','Khách cũ không còn khả dụng. Mở lại để kiểm tra.');return;}
      if(choice.startsWith('ROW:')){
        const root=byId.get(choice.slice(4));if(!root){LH_batchOutcome_(r,'REVIEW','Không tìm thấy dòng đại diện.');return;}plan(root);
        if(!root.code||!['RESERVED','DONE','EXISTS'].includes(root.status)){LH_batchOutcome_(r,'DEFERRED','Dòng đại diện chưa thể ghi.');return;}
        r.code=root.code;
      }else r.code=candidate.code;
      const existing=source.byCode.get(r.code)||[];
      if(existing.length>1){LH_batchOutcome_(r,'DUPLICATE','Mã trùng trong tab nguồn.');return;}
      const other=items.find(x=>x.id!==r.id&&x.code===r.code&&['RESERVED','DONE','EXISTS'].includes(x.status));
      if(existing.length||other){r.destinationRow=existing.length?existing[0].row:other.destinationRow;LH_batchOutcome_(r,'EXISTS','Mã đã có/được xác nhận tại dòng '+r.destinationRow+'. Giữ nguyên dòng vừa dán.');return;}
    }
    r.destinationRow=r.row;r.status='RESERVED';r.writeReady=true;
    const saved={...r,candidates:undefined,writeReady:undefined,ledgerRow:undefined};
    reservations.push({r,row:[r.code,choice==='NEW'?'RESERVED':'REUSE_RESERVED',prefix,r.sequence||'',r.id,JSON.stringify([{...r.profile,location:r.sheet+':'+r.row,reservation:saved}]),new Date().toISOString()]});
  }
  items.forEach(plan);
  if(reservations.length){
    const start=LH_append_(b.getSheetByName('_LH_CODES'),reservations.map(x=>x.row));
    reservations.forEach((x,i)=>x.r.ledgerRow=start+i);
    props.setProperty('LH_COUNTER_'+prefix,String(counter));
  }
}
function LH_planTransfers_(b,batch,items,chosen,options,snap,source,target) {
  const override=options.ownerMode==='override',owner=String(options.owner||'');
  if(override&&owner&&!snap.owners.includes(owner))throw Error('Người quản lý không nằm trong danh sách hiện có.');
  batch.targetId=target.s.getSheetId();const create=[];
  items.forEach(r=>{
    r.writeReady=false;const existing=target.byCode.get(r.code)||[];
    if(r.status==='DONE'){
      if(existing.length!==1||!LH_batchWrittenMatches_(r,existing[0].values))LH_batchOutcome_(r,'MISSING','Dòng đích đã ghi bị xóa hoặc thay đổi; không tự tạo lại.');return;
    }
    if(['EXISTS','DUPLICATE','NO_CODE','MISSING'].includes(r.state))return;
    if(!chosen.has(r.id)&&r.status!=='RESERVED'){r.status='DEFERRED';return;}
    const sources=source.byCode.get(r.code)||[];
    if(sources.length!==1){LH_batchOutcome_(r,'CONFLICT','Không tìm được một dòng nguồn duy nhất cho mã này.');return;}
    if(LH_fp_(sources[0].values)!==r.fingerprint){LH_batchOutcome_(r,'STALE','Hồ sơ nguồn đã thay đổi. Mở lại menu.');return;}
    if(existing.length>1){LH_batchOutcome_(r,'DUPLICATE','Mã trùng trong khóa đích.');return;}
    if(existing.length){
      if(r.status==='RESERVED'&&!LH_batchWrittenMatches_(r,existing[0].values)){LH_batchOutcome_(r,'CONFLICT','Dòng đích không khớp lần ghi trước.');return;}
      r.destinationRow=existing[0].row;LH_batchOutcome_(r,r.status==='RESERVED'?'DONE':'EXISTS','Đã đăng ký tại dòng '+r.destinationRow+', không ghi đè.');return;
    }
    const selectedOwner=r.status==='RESERVED'&&options.recover?r.transferOwner:(override?owner:r.owner);
    if(r.status==='RESERVED'&&r.transferOwner!==selectedOwner)throw Error('Lần thử trước đã chọn người quản lý khác. Dùng phục hồi theo lựa chọn đã lưu.');
    r.transferOwner=selectedOwner;r.transferNote=r.transferNote||('Đăng ký từ '+source.s.getName()+' ngày '+Utilities.formatDate(new Date(),'Asia/Ho_Chi_Minh','dd/MM/yyyy'));
    r.transferDate=r.transferDate||new Date().toISOString();create.push(r);
  });
  if(!create.length)return;
  const formulas=target.s.getRange(6,1,target.s.getMaxRows()-5,29).getFormulas();
  const rows=target.rows.map((r,i)=>({...r,values:r.values.map((v,j)=>j>=8&&j<=10&&v==='FALSE'?false:v),formulas:formulas[i]}));
  const heldRows=new Set();
  create.filter(r=>r.status==='RESERVED'&&r.destinationRow).forEach(r=>{
    const dest=rows[r.destinationRow-6];
    if(!dest||!LH_blankRow_(dest.values,dest.formulas)||heldRows.has(r.destinationRow))LH_batchOutcome_(r,'CONFLICT','Dòng đích giữ chỗ đã thay đổi.');
    else heldRows.add(r.destinationRow);
  });
  const fresh=create.filter(r=>r.status!=='RESERVED'&&r.status!=='CONFLICT');
  const available=LH_chooseEmpty_(rows.filter(r=>!heldRows.has(r.row)),fresh.length);
  fresh.forEach((r,i)=>r.destinationRow=available[i].row);
  create.filter(r=>r.status!=='CONFLICT').forEach(r=>{r.status='RESERVED';r.writeReady=true;});
}
function LH_writeTransfers_(b,target,items) {
  if(!items.length)return;
  const template=b.getSheetByName('_LH_TEMPLATE'),labels=template.getRange(2,31,8,1).getDisplayValues().flat(),idx=labels.indexOf(target.getName());
  if(idx<0)throw Error('Thiếu mẫu khóa đích.');
  const exemplar=template.getRange(idx+2,1,1,29),validation=exemplar.getDataValidations()[0];
  LH_runs_(items,'destinationRow').forEach(run=>{
    const start=run[0].destinationRow,end=start+run.length-1,range=target.getRange(start,1,run.length,29);
    exemplar.copyFormatToRange(target,1,29,start,end);
    range.setDataValidations(run.map(()=>validation.slice()));target.getRange(start,2,run.length,6).setNumberFormat('@');
    const values=run.map(r=>{const row=Array(29).fill('');row[0]='=ROW()-5';row[1]=r.code;for(let i=2;i<=6;i++)row[i]=LH_literal_(r.values[i]);row[7]=r.transferNote;row[8]=row[9]=row[10]=false;row[11]=LH_literal_(r.transferOwner);row[12]=new Date(r.transferDate);return row;});
    range.setValues(values);
  });
}
function LH_getBatch(id) {
  const b=LH_book_(),x=LH_batchLoad_(b,id);return LH_batchView_(x.batch,x.items,{});
}
function LH_recoverBatch(id) {
  const x=LH_batchLoad_(LH_book_(),id);
  const decisions=x.items.filter(r=>r.status==='RESERVED'||r.status==='VERIFY'||r.status==='DONE').map(r=>({id:r.id,choice:r.choice||'TRANSFER'}));
  const owner=x.items.find(r=>r.transferOwner!==undefined);
  return LH_commitBatch(id,decisions,{targetId:x.batch.targetId,ownerMode:'source',owner:owner?owner.transferOwner:'',recover:true});
}
