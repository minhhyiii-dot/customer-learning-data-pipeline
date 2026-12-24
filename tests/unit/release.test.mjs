import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
const root=new URL('../../',import.meta.url);
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
test('historical release has nine migrations and five inactive, syntactically valid workflows',async()=>{
 const manifest=JSON.parse(await fs.readFile(new URL('docs/release-manifest.json',root),'utf8'));
 assert.equal(manifest.migrations.length,9);assert.equal(manifest.migrations.at(-1).version,'009_pc_two_session_registration');
 assert.equal(manifest.workflows.length,5);
 for(const m of manifest.migrations){const s=await fs.readFile(new URL('database/migrations/'+m.version+'.sql',root));assert.equal(createHash('sha256').update(s).digest('hex'),m.publishedSha256);}
 for(const entry of manifest.workflows){
  const s=await fs.readFile(new URL(entry.file,root));assert.equal(createHash('sha256').update(s).digest('hex'),entry.publishedSha256);
  const w=JSON.parse(s);assert.equal(w.active,false);assert.equal(w.nodes.length,entry.capturedNodeCount);
  for(const n of w.nodes){if(n.parameters.jsCode)new AsyncFunction(n.parameters.jsCode);if(n.type==='n8n-nodes-base.scheduleTrigger')assert.equal(n.disabled,true);}
 }
});
