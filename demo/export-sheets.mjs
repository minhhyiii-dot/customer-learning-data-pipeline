import fs from 'node:fs/promises';
import {demoInput} from './input.mjs';
const f=demoInput();await fs.mkdir('outputs/sheets',{recursive:true});
for(const [name,input] of [['phocap',f.pc],['vh1',f.vh1]]){
 const requests=[];
 for(const sheet of input.grid.sheets){
  requests.push({addSheet:{properties:sheet.properties}});
  for(const block of sheet.data??[]){const rows=(block.rowData??[]).map(row=>({values:(row.values??[]).map(cell=>({userEnteredValue:cell.effectiveValue??cell.userEnteredValue??{}}))}));requests.push({updateCells:{start:{sheetId:sheet.properties.sheetId,rowIndex:block.startRow??0,columnIndex:block.startColumn??0},rows,fields:'userEnteredValue'}});}
 }
 await fs.writeFile('outputs/sheets/'+name+'.batch-update.json',JSON.stringify({requests}));
}
console.log('Wrote two synthetic Sheets API batchUpdate templates to outputs/sheets/; no API requests were sent.');
