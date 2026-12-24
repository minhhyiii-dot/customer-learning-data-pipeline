/** Portfolio-only initializer. It refuses any workbook with existing content. */
function LH_setupDemo() {
  const b=SpreadsheetApp.getActiveSpreadsheet();
  if(b.getId()!==LH_TEST_ID)throw Error('Configure this fresh demo workbook ID in the build first.');
  if(b.getSheets().some(s=>s.getLastRow()>0))throw Error('Demo setup requires a completely blank workbook.');
  const headers=['STT','Mã Khách','Họ và tên','SĐT','Email','Zalo ID','Nguồn tham gia','Note','Vào nhóm lớp','Đóng tiền','Nộp bài kiểm tra','Ai quản lý','Ngày nhận data'];
  for(const title of ['K21','K22']){
    const s=b.insertSheet(title);if(s.getMaxColumns()<31)s.insertColumnsAfter(s.getMaxColumns(),31-s.getMaxColumns());
    s.getRange(5,1,1,headers.length).setValues([headers]);s.setFrozenRows(5);
    s.getRange(6,1,95,1).setFormula('=ROW()-5');s.getRange(6,2,95,6).setNumberFormat('@');s.getRange(6,9,95,3).insertCheckboxes();
    s.getRange(6,3,1,5).setValues([['Demo Customer '+title,'0900000001','customer@example.test','demo-zalo','Synthetic workshop']]);s.getRange(6,12).setValue('Mentor Demo');
  }
  const definitions={_LH_CODES:['code','status','origin','sequence','operation_id','profiles_json','created_at'],_LH_LOG:['id','kind','status','code','sheet_id','sheet','row','fingerprint','payload_json','updated_at'],_LH_BACKUP:['Portfolio demo backup'],_LH_TEMPLATE:['Portfolio demo templates']};
  for(const name of Object.keys(definitions)){const s=b.insertSheet(name);if(s.getMaxColumns()<31)s.insertColumnsAfter(s.getMaxColumns(),31-s.getMaxColumns());s.getRange(1,1,1,definitions[name].length).setValues([definitions[name]]);s.hideSheet();}
  const template=b.getSheetByName('_LH_TEMPLATE');['K21','K22'].forEach((name,i)=>{b.getSheetByName(name).getRange(7,1,1,29).copyTo(template.getRange(i+2,1,1,29));template.getRange(i+2,31).setValue(name);});
  SpreadsheetApp.flush();
}
