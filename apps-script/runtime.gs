/** @OnlyCurrentDoc */
const LH_TEST_ID = 'DEMO_TEST_SPREADSHEET_ID';
const LH_WIDTH = 29;
function LH_book_() {
  const b=SpreadsheetApp.getActiveSpreadsheet();
  if(!b || b.getId()!==LH_TEST_ID) throw Error('Chức năng này chưa được cấu hình cho bảng tính này.');
  ['_LH_BACKUP','_LH_CODES','_LH_LOG','_LH_TEMPLATE'].forEach(n=>{if(!b.getSheetByName(n))throw Error('Thiếu tab quản trị '+n);});
  return b;
}
function LH_lock_(fn) {
  const b=LH_book_(), lock=LockService.getDocumentLock();
  if(!lock || !lock.tryLock(5000)) throw Error('Đang có thao tác khác. Vui lòng thử lại sau vài giây.');
  try {return fn(b);} finally {lock.releaseLock();}
}
function onOpen() { LH_openMenu(); }
function LH_openMenu() {
  if(SpreadsheetApp.getActiveSpreadsheet().getId()!==LH_TEST_ID) return;
  SpreadsheetApp.getUi().createMenu('Lúa Hóa')
    .addItem('Cấp mã các dòng đã chọn','LH_newCustomer')
    .addItem('Đăng ký các dòng đã chọn sang khóa khác','LH_registerCohort')
    .addSeparator().addItem('Kiểm tra / phục hồi thao tác','LH_recoverOperation')
    .addItem('Hướng dẫn sử dụng','LH_help').addToUi();
}
function LH_cohorts_(b) {return b.getSheets().filter(s=>/^K\d+$/i.test(s.getName()));}
function LH_rows_(s, withFormulas) {
  const n=s.getMaxRows()-5;if(n<1)return [];
  const r=s.getRange(6,1,n,LH_WIDTH), values=r.getDisplayValues(), formulas=withFormulas?r.getFormulas():[];
  return values.map((row,i)=>({sheetId:s.getSheetId(),sheet:s.getName(),row:i+6,values:row,formulas:formulas[i],code:LH_text_(row[1]).toUpperCase()}));
}
function LH_owners_(b) {return [...new Set(LH_cohorts_(b).flatMap(s=>s.getRange(6,12,s.getMaxRows()-5,1).getDisplayValues().flat()).filter(Boolean))].sort();}
function LH_fp_(row,withoutCode) {return JSON.stringify(row.slice(withoutCode?2:1));}
function LH_row_(s,row) {return s.getRange(row,1,1,LH_WIDTH).getDisplayValues()[0];}
function LH_data_(b,name,width) {const s=b.getSheetByName(name);return s.getLastRow()>1?s.getRange(2,1,s.getLastRow()-1,width).getValues():[];}
function LH_ledgers_(b) {
  return LH_data_(b,'_LH_CODES',7).map((r,i)=>({row:i+2,code:String(r[0]),status:r[1],origin:r[2],sequence:r[3],op:r[4],profiles:JSON.parse(r[5]||'[]'),created:r[6]}));
}
function LH_records_(b) {
  const records=[];
  LH_ledgers_(b).forEach(x=>x.profiles.forEach(p=>records.push({...p,code:x.code,location:p.location||'Sổ mã lịch sử'})));
  LH_cohorts_(b).forEach(s=>s.getRange(6,2,s.getMaxRows()-5,5).getDisplayValues().forEach((r,i)=>{
    if(LH_text_(r[0]))records.push({code:LH_text_(r[0]).toUpperCase(),name:r[1],phone:r[2],email:r[3],zalo:r[4],location:s.getName()+':'+(i+6)});
  }));
  return records;
}
function LH_journal_(b,r,status) {
  LH_book_();r.status=status;r.updated=new Date().toISOString();
  b.getSheetByName('_LH_LOG').appendRow([r.id,r.kind,status,r.code||'',r.sheetId,r.sheet,r.row,r.fingerprint,JSON.stringify(r),r.updated]);
  SpreadsheetApp.flush();return r;
}
function LH_request_(b,id) {
  const rows=LH_data_(b,'_LH_LOG',10).filter(r=>String(r[0])===id);
  if(!rows.length)throw Error('Không tìm thấy mã thao tác.');
  return JSON.parse(rows[rows.length-1][8]);
}
function LH_selected_(b,kind) {
  const range=b.getActiveRange(),s=range.getSheet();LH_cohort_(s.getName());
  if(range.getRow()<6 || range.getNumRows()!==1)throw Error('Chọn một dòng khách từ hàng 6 trở xuống.');
  const row=LH_row_(s,range.getRow()),profile=LH_profile_(row);
  if(!LH_eligible_(profile))throw Error('Cần nhập ít nhất tên, SĐT, email hoặc Zalo.');
  const code=LH_text_(row[1]).toUpperCase();
  if(kind==='transfer'&&!code)throw Error('Khách chưa có mã. Hãy cấp mã trước.');
  return {id:Utilities.getUuid(),kind,status:'PREPARED',sheetId:s.getSheetId(),sheet:s.getName(),row:range.getRow(),code,
    profile,fingerprint:LH_fp_(row),fingerprintWithoutCode:LH_fp_(row,true)};
}
function LH_newCustomer() {LH_showBatch_('new');}
function LH_registerCohort() {LH_showBatch_('transfer');}
function LH_show_(kind) {
  try {
    const data=LH_lock_(b=>{
      let r=LH_selected_(b,kind);
      if(kind==='new'&&r.code)return {existing:r.code};
      const old=LH_pendingRequest_(LH_data_(b,'_LH_LOG',10),r);
      if(old)r=JSON.parse(old[8]);else LH_journal_(b,r,'PREPARED');
      return {request:r,candidates:kind==='new'?LH_candidates_(r.profile,LH_records_(b)):[],
        targets:LH_cohorts_(b).filter(s=>s.getSheetId()!==r.sheetId).map(s=>({id:s.getSheetId(),name:s.getName()})),
        owner:LH_row_(b.getSheetById(r.sheetId),r.row)[11],
        owners:kind==='transfer'?LH_owners_(b):[]};
    });
    if(data.existing){SpreadsheetApp.getUi().alert('Dòng này đã có mã '+data.existing+'. Không cấp lại.');return;}
    const json=JSON.stringify(data).replace(/</g,'\\u003c');
    const html=LH_DIALOG_HTML.replace('/*LH_DATA*/',json);
    SpreadsheetApp.getUi().showModalDialog(HtmlService.createHtmlOutput(html).setWidth(650).setHeight(580),kind==='new'?'Cấp mã khách':'Đăng ký sang khóa khác');
  } catch(e) {SpreadsheetApp.getUi().alert(e.message);}
}
function LH_literal_(v) {return typeof v==='string'&&v.startsWith('=')?"'"+v:v;}
function LH_openRow_(b,s,row) {b.setActiveSheet(s);s.getRange(row,2).activate();}
function LH_matches_(s,code) {
  const out=[];
  s.getRange(6,2,s.getMaxRows()-5,1).getDisplayValues().forEach((r,i)=>{if(LH_text_(r[0]).toUpperCase()===code)out.push({row:i+6,code,values:LH_row_(s,i+6)});});
  return out;
}
function LH_unique_(s,code) {
  const x=LH_matches_(s,code);
  if(x.length>1)throw Error('Mã '+code+' trùng trong '+s.getName()+', dòng '+x.map(r=>r.row).join(', ')+'. Cần đối soát trước.');
  return x[0];
}
function LH_commitNew(id,choice) {
  return LH_lock_(b=>{
    const r=LH_request_(b,id);if(r.kind!=='new')throw Error('Sai loại thao tác.');
    const s=b.getSheetById(r.sheetId);if(!s)throw Error('Tab nguồn đã mất.');LH_cohort_(s.getName());
    const ledger=()=>LH_ledgers_(b), reserved=()=>ledger().find(x=>x.op===id);
    const result=LH_allocate_({
      readTarget(){
        const res=reserved();if(res){const actual=LH_unique_(s,res.code);if(actual&&LH_fp_(actual.values,true)===r.fingerprintWithoutCode)r.row=actual.row;}
        const row=LH_row_(s,r.row);return {code:LH_text_(row[1]).toUpperCase(),fingerprint:LH_fp_(row),fingerprintWithoutCode:LH_fp_(row,true)};
      },reservation:reserved,
      reserve(){
        let code,sequence='',origin=LH_cohort_(s.getName());
        if(choice==='NEW') {
          const currentCodes=LH_cohorts_(b).flatMap(tab=>tab.getRange(6,2,tab.getMaxRows()-5,1).getDisplayValues().flat());
          const counters=PropertiesService.getDocumentProperties(),next=LH_nextCode_(origin,ledger().map(x=>x.code).concat(currentCodes),counters.getProperty('LH_COUNTER_'+origin));
          code=next.code;sequence=next.sequence;
          // Reservation is authoritative; a failure updating the counter cannot reuse it.
          b.getSheetByName('_LH_CODES').appendRow([code,'RESERVED',origin,sequence,id,JSON.stringify([{...r.profile,location:s.getName()+':'+r.row}]),new Date().toISOString()]);SpreadsheetApp.flush();
          counters.setProperty('LH_COUNTER_'+origin,String(sequence));
        } else {
          code=LH_text_(choice).toUpperCase();
          if(!LH_records_(b).some(x=>x.code===code))throw Error('Mã khách cũ không tồn tại trong hồ sơ/sổ mã.');
          const existing=LH_unique_(s,code);if(existing){LH_openRow_(b,s,existing.row);throw Error('Mã đã có trong tab này tại dòng '+existing.row+'. Đã mở dòng hiện có; không ghi thêm.');}
          // Reuse records have a distinct op reservation; global IDs are never reissued.
          b.getSheetByName('_LH_CODES').appendRow([code,'REUSE_RESERVED',origin,'',id,JSON.stringify([{...r.profile,location:s.getName()+':'+r.row}]),new Date().toISOString()]);SpreadsheetApp.flush();
        }
        r.code=code;LH_journal_(b,r,'RESERVED');return {code};
      },
      write(request,code){
        if(LH_unique_(s,code))throw Error('Mã đã xuất hiện ở dòng khác. Hãy mở lại menu.');
        const row=LH_row_(s,r.row);if(LH_fp_(row)!==r.fingerprint)throw Error('Dòng vừa bị thay đổi. Mã giữ chỗ được bảo lưu.');
        s.getRange(r.row,2).setNumberFormat('@').setValue(code);SpreadsheetApp.flush();
      },
      finish(request,code){
        const res=reserved();if(res)b.getSheetByName('_LH_CODES').getRange(res.row,2).setValue('WRITTEN');
        r.code=code;LH_journal_(b,r,'DONE');LH_openRow_(b,s,r.row);
      }
    },r,{code:choice==='NEW'?'':LH_text_(choice).toUpperCase()});
    return {...result,message:'Đã lưu mã '+result.code+'.'};
  });
}
function LH_commitTransfer(id,targetId,owner) {
  return LH_lock_(b=>{
    const r=LH_request_(b,id);if(r.kind!=='transfer')throw Error('Sai loại thao tác.');
    if(r.targetId&&Number(r.targetId)!==Number(targetId))throw Error('Thao tác này đã chọn khóa khác. Mở lại menu.');
    const source=b.getSheetById(r.sheetId),target=b.getSheetById(Number(targetId));
    if(!source||!target||source.getSheetId()===target.getSheetId())throw Error('Khóa đích không hợp lệ.');
    LH_cohort_(source.getName());LH_cohort_(target.getName());
    const src=LH_unique_(source,r.code);if(!src)throw Error('Không còn mã ở khóa nguồn.');
    const existing=LH_unique_(target,r.code);
    if(existing){
      if(r.status!=='DONE'&&r.status!=='RESERVED'&&LH_fp_(src.values)!==r.fingerprint)throw Error('Hồ sơ nguồn đã đổi. Hãy mở lại menu.');
      LH_openRow_(b,target,existing.row);r.targetId=target.getSheetId();r.destinationRow=existing.row;LH_journal_(b,r,'DONE');
      return {code:r.code,message:'Mã đã có tại '+target.getName()+', dòng '+existing.row+'. Đã mở dòng hiện có; không ghi đè.'};
    }
    if(r.status==='DONE')throw Error('Dòng đã ghi trước đây nay bị xóa. Cần đối soát; không tự tạo lại.');
    if(LH_fp_(src.values)!==r.fingerprint)throw Error('Hồ sơ nguồn đã thay đổi. Hãy mở lại menu.');
    const allowed=LH_owners_(b);
    if(owner&&allowed.indexOf(owner)<0)throw Error('Người quản lý không nằm trong danh sách hiện có.');
    if(r.status==='RESERVED'&&r.owner!==owner)throw Error('Lần thử trước đã chọn người quản lý khác.');
    const rows=LH_rows_(target,true),empty=rows.find(x=>LH_blankRow_(x.values.map((v,i)=>i>=8&&i<=10&&v==='FALSE'?false:v),x.formulas));
    if(!empty)throw Error('Khóa đích chưa có dòng trống sạch. Hãy thêm dòng theo mẫu.');
    r.targetId=target.getSheetId();r.owner=owner;r.destinationRow=empty.row;LH_journal_(b,r,'RESERVED');
    const current=LH_row_(target,empty.row);
    if(!LH_blankRow_(current.map((v,i)=>i>=8&&i<=10&&v==='FALSE'?false:v),target.getRange(empty.row,1,1,LH_WIDTH).getFormulas()[0]))throw Error('Dòng đích vừa thay đổi. Hãy thử lại.');
    const template=b.getSheetByName('_LH_TEMPLATE'),labels=template.getRange(2,31,8,1).getDisplayValues().flat();
    const idx=labels.indexOf(target.getName());if(idx<0)throw Error('Thiếu mẫu khóa đích.');
    template.getRange(idx+2,1,1,LH_WIDTH).copyTo(target.getRange(empty.row,1,1,LH_WIDTH),SpreadsheetApp.CopyPasteType.PASTE_FORMAT,false);
    template.getRange(idx+2,1,1,LH_WIDTH).copyTo(target.getRange(empty.row,1,1,LH_WIDTH),SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION,false);
    // Apps Script otherwise coerces phone-like strings to numbers and drops 0.
    target.getRange(empty.row,3,1,5).setNumberFormat('@');
    const row=Array(LH_WIDTH).fill('');row[0]='=ROW()-5';row[1]=r.code;
    for(let i=2;i<=6;i++)row[i]=LH_literal_(src.values[i]);
    row[7]='Đăng ký từ '+source.getName()+' ngày '+Utilities.formatDate(new Date(),'Asia/Ho_Chi_Minh','dd/MM/yyyy');
    row[8]=row[9]=row[10]=false;row[11]=LH_literal_(owner);row[12]=new Date();
    target.getRange(empty.row,1,1,LH_WIDTH).setValues([row]);SpreadsheetApp.flush();
    const verified=LH_unique_(target,r.code);
    if(!verified || verified.row!==empty.row)throw Error('Cần kiểm tra kết quả ghi bằng mã thao tác.');
    LH_journal_(b,r,'DONE');LH_openRow_(b,target,empty.row);
    return {code:r.code,message:'Đã đăng ký '+r.code+' sang '+target.getName()+', dòng '+empty.row+'. Giữ nguyên dòng nguồn.'};
  });
}
function LH_recoverOperation() {
  const ui=SpreadsheetApp.getUi(),a=ui.prompt('Kiểm tra lượt chạy','Nhập mã lượt chạy hiển thị trong hộp thoại (hoặc mã thao tác cũ):',ui.ButtonSet.OK_CANCEL);
  if(a.getSelectedButton()!==ui.Button.OK)return;
  try {
  const batchId=a.getResponseText().trim();
  if(PropertiesService.getDocumentProperties().getProperty('LH_BATCH_'+batchId)){LH_showBatch_('recover',{kind:'recover',batchId});return;}
  const result=LH_lock_(b=>{
    const r=LH_request_(b,a.getResponseText().trim());
    if(r.kind==='new') {const res=LH_ledgers_(b).find(x=>x.op===r.id);return {r,res};}return {r};
  });
  if(result.r.kind==='new'&&result.res){const x=LH_commitNew(result.r.id,result.res.code);ui.alert(x.message);}
  else if(result.r.kind==='transfer'&&result.r.targetId){const x=LH_commitTransfer(result.r.id,result.r.targetId,result.r.owner);ui.alert(x.message);}
  else ui.alert('Chưa ghi hoặc giữ chỗ. Trạng thái: '+result.r.status+'. Mở lại menu trên dòng khách.');
  }catch(e){ui.alert(e.message);}
}
function LH_help() {SpreadsheetApp.getUi().alert('HƯỚNG DẪN\n1. Dán hồ sơ C:G, quản lý L; chọn 1–300 dòng trong một tab (giữ Ctrl để chọn các dòng cách nhau) → Lúa Hóa → Cấp mã các dòng đã chọn.\n2. Xem bảng, xử lý các dòng trùng hoặc để chờ; áp dụng những dòng đã xác nhận.\n3. Nếu Ctrl+Z/xóa ô mã: chọn lại dòng → Cấp mã các dòng đã chọn → Khôi phục mã đã giữ → Áp dụng. Chỉ khôi phục khi hồ sơ và vị trí còn khớp. Không cần truy lịch sử từng ô.\n4. Chuyển khóa: chọn nhiều dòng có mã → Đăng ký các dòng đã chọn sang khóa khác.\n5. Sau lỗi/mất phản hồi: dùng mã lượt chạy tại Kiểm tra / phục hồi thao tác. Đóng dấu X không hủy lượt ghi trên server.\n6. Xem sổ ẩn: Xem → Trang tính bị ẩn. Chỉ xem, tránh sửa/xóa sổ mã.\nVùng chọn gồm cả hàng ẩn. Mã cố định không phải STT. Không tự cấp mã khi nhập liệu. Sắp xếp cả hàng; tránh sắp xếp riêng cột mã.');}
