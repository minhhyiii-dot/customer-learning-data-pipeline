import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {startDemoServer} from '../../scripts/serve-demo.mjs';

// CI uses its dedicated Chromium. Local checks may use an installed executable,
// always headless, with a temporary isolated profile managed by Playwright.
const server=process.env.DEMO_URL?null:await startDemoServer();
const url=process.env.DEMO_URL??server.url;
let browser;
try{
 browser=await chromium.launch({headless:true,...(process.env.DEMO_BROWSER_PATH?{executablePath:process.env.DEMO_BROWSER_PATH}:{})});
 for(const viewport of [{width:1440,height:1000},{width:390,height:844}]){
  const context=await browser.newContext({viewport});
  const page=await context.newPage(),errors=[],external=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
  page.on('request',req=>{if(new URL(req.url()).origin!==new URL(url).origin)external.push(req.url());});
  await page.goto(url);
  await page.locator('[data-scenario]').last().waitFor();
  assert.equal(await page.locator('[data-scenario]').count(),4);
  await page.locator('#run').click();
  await page.locator('#status[data-state="valid"]').waitFor();
  assert.equal(await page.locator('#identities').textContent(),'2');
  assert.equal(await page.locator('#weekly .week').count(),8);
  assert.equal(await page.locator('#weekly .passed').count(),1);
  assert.equal(await page.locator('#weekly .needs_support').count(),1);
  await page.locator('#repeat').click();
  await page.waitForFunction(()=>document.getElementById('repeat-result').textContent.startsWith('Same normalized output'));
  for(const [id,state,code]of[['formula','blocked','CELL_ERROR'],['duplicate','blocked','DUPLICATE_CUSTOMER_CODE'],['missing','partial','MISSING_CUSTOMER_CODE']]){
   await page.locator(`[data-scenario="${id}"]`).click();
   assert.equal(await page.locator('#status').getAttribute('data-state'),'ready');
   assert.equal(await page.locator('#repeat').isDisabled(),true);
   await page.locator('#run').click();
   await page.locator(`#status[data-state="${state}"]`).waitFor();
   assert((await page.locator('#issues').textContent()).includes(code));
   await page.locator('summary').click();
   const json=JSON.parse(await page.locator('#json').textContent());
   assert.equal(json.summary.status,state);
   assert.equal(json.summary.canApply,id==='missing');
   if(id==='missing')assert.equal(await page.locator('#weekly .week').count(),0);
  }
  await page.locator('#reset').click();
  assert.equal(await page.locator('#output').isHidden(),true);
  assert.equal(await page.locator('[data-scenario="valid"]').getAttribute('aria-pressed'),'true');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'Page must fit its viewport');
  assert.deepEqual(errors,[],'Browser runtime/console errors');
  assert.deepEqual(external,[],'Demo must not contact external services');
  if(process.env.DEMO_SCREENSHOTS==='1'){
   await page.locator('#run').click();await page.locator('#status[data-state="valid"]').waitFor();
   await fs.mkdir('artifacts/browser',{recursive:true});
   await page.screenshot({path:path.join('artifacts/browser',`demo-${viewport.width}.png`),fullPage:true});
  }
  await context.close();
  console.log(`Browser demo passed: ${viewport.width}px, four scenarios, repeat/reset, JSON, no external requests.`);
 }
}finally{await browser?.close();await server?.close();}
