import fs from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
const root=new URL('./',import.meta.url);
export async function build(spreadsheetId='DEMO_TEST_SPREADSHEET_ID'){
 if(!/^[a-zA-Z0-9_-]{20,}$/.test(spreadsheetId))throw new Error('Supply a demo spreadsheet ID, not a URL');
 const [core,batchCore,runtime,batchRuntime,html,setup]=await Promise.all(['core.js','batch-core.js','runtime.gs','batch-runtime.gs','Dialog.html','demo-setup.gs'].map(n=>fs.readFile(new URL(n,root),'utf8')));
 const configured=runtime.replace("const LH_TEST_ID = 'DEMO_TEST_SPREADSHEET_ID';",'const LH_TEST_ID = '+JSON.stringify(spreadsheetId)+';');
 if(!configured.includes('const LH_TEST_ID = '+JSON.stringify(spreadsheetId)+';'))throw new Error('Workbook guard not configured');
 return '/** @OnlyCurrentDoc */\n// Portfolio build: configure a fresh demo workbook.\n'+core+'\n'+batchCore+'\nconst LH_DIALOG_HTML = '+JSON.stringify(html)+';\n'+configured+'\n'+batchRuntime+'\n'+setup;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const source=await build(process.argv[2]);await fs.mkdir(new URL('generated/',root),{recursive:true});await fs.writeFile(new URL('generated/CustomerIds.gs',root),source);await fs.copyFile(new URL('appsscript.json',root),new URL('generated/appsscript.json',root));console.log('Built apps-script/generated/CustomerIds.gs and appsscript.json');}
