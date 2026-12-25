import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const project=fileURLToPath(new URL('../',import.meta.url));
// Only these browser-safe, synthetic assets enter the published artifact.
export const SITE_FILES=Object.freeze([
 ['demo/web/index.html','index.html'],
 ['demo/web/styles.css','styles.css'],
 ['demo/web/app.mjs','app.mjs'],
 ['demo/scenarios.mjs','demo/scenarios.mjs'],
 ['demo/input.mjs','demo/input.mjs'],
 ['demo/fixtures/sheets.mjs','demo/fixtures/sheets.mjs'],
 ['src/sync/adapter.mjs','src/sync/adapter.mjs'],
 ['src/sync/contact-identity.mjs','src/sync/contact-identity.mjs'],
 ['src/sync/config.mjs','src/sync/config.mjs'],
]);

export async function buildDemo(destination=path.join(project,'outputs/site')){
 const root=path.resolve(destination);
 for(const [source,target] of SITE_FILES){
  const out=path.join(root,target);
  await fs.mkdir(path.dirname(out),{recursive:true});
  await fs.copyFile(path.join(project,source),out);
 }
 await fs.writeFile(path.join(root,'.nojekyll'),'');
 return root;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 await buildDemo();console.log('Built static browser demo in outputs/site/ (synthetic fixtures only).');
}
