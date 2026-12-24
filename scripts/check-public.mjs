import fs from 'node:fs/promises';
import path from 'node:path';
const excluded=new Set(['.git','node_modules','outputs','artifacts','generated','.runtime']);
const files=[];
async function walk(dir='.'){
 for(const entry of await fs.readdir(dir,{withFileTypes:true})){
  if(excluded.has(entry.name))continue;const p=path.join(dir,entry.name);
  if(entry.isDirectory())await walk(p);else files.push(p);
 }
}
await walk();
const patterns=[
 ['GitHub token',/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/],
 ['Google API key',/\bAIza[A-Za-z0-9_-]{30,}\b/],
 ['private key',/-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/],
 ['deployed Railway URL',/https:\/\/[^\s"'`]+\.up\.railway\.app/],
 ['personal mailbox',/[A-Za-z0-9._%+-]+@(?:gmail|yahoo|outlook|hotmail)\.com/i],
 ['live Sheet URL',/docs\.google\.com\/spreadsheets\/d\/[a-zA-Z0-9_-]{35,}/],
 ['machine-specific Windows path',/[A-Z]:[\\/](?:Users|Desktop2)[\\/]/i],
];
const findings=[];
for(const p of files){
 if(/(?:^|[\\/])(?:\.env|\.clasprc\.json|\.clasp\.json)$/.test(p)||/\.(?:url|key|sqlite|xlsx)$/.test(p))findings.push({file:p,rule:'private runtime file'});
 if(/\.(png|jpg|gif|svg)$/i.test(p))continue;
 const text=await fs.readFile(p,'utf8');for(const [rule,pattern] of patterns)if(pattern.test(text))findings.push({file:p,rule});
}
for(const file of await fs.readdir('n8n/workflows')){
 const w=JSON.parse(await fs.readFile('n8n/workflows/'+file,'utf8'));
 if(w.active!==false)findings.push({file,rule:'export must be inactive'});
 for(const n of w.nodes){if(n.type==='n8n-nodes-base.scheduleTrigger'&&!n.disabled)findings.push({file,rule:'schedule must be disabled'});}
}
if(findings.length){console.error(JSON.stringify(findings,null,2));process.exitCode=1;}
else console.log(JSON.stringify({status:'passed',filesChecked:files.length,checks:'runtime files, common secrets, production references, inactive schedules'}));
