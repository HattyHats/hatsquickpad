// Use a synthetic origin and optional loopback demo Firestore. No production requests.
const {chromium}=require('playwright'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const port=process.env.QP_ARCHIVE_RELAY_PORT||'8687';
assert.match(port,/^\d+$/);
const relay=process.env.QP_EMULATOR==='1'?'http://127.0.0.1:'+port:'';
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.json':'application/json','.woff2':'font/woff2'};
const server=require('node:http').createServer((req,res)=>{
 const file=path.join(root,new URL(req.url,'http://localhost').pathname.slice(1)||'index.html');
 if(!file.startsWith(root+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())return res.writeHead(404).end();
 res.setHeader('Content-Type',mime[path.extname(file)]||'application/octet-stream');
 if(file.endsWith('/app.js')){
   const code=fs.readFileSync(file,'utf8').replace('projectId: "quick-note-4133c"','projectId: "demo-quickpad"')
   .replace('db = firebase.firestore();',relay?'db = firebase.firestore(); db.useEmulator("127.0.0.1",'+port+');':'db = null;').replace('const transferDb = transferApp.firestore();','const transferDb = transferApp.firestore(); transferDb.useEmulator("127.0.0.1",'+port+');');
   return res.end(code);
 }
 if(file.endsWith('/index.html')&&relay)return res.end(fs.readFileSync(file,'utf8').replace("connect-src 'self'","connect-src 'self' "+relay));
 res.end(fs.readFileSync(file));
});
const poll=async(p,fn,arg,ms=15000)=>{
 const end=Date.now()+ms;
 while(Date.now()<end){
   if(await p.evaluate(fn,arg))return;
   await p.waitForTimeout(75);
 }
 throw Error('Timed out: '+fn.toString().slice(0,140));
};
const body='Archive test content 🎯\n- [ ] Archive task unique';
const title='Archive worked';
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 const b=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 try{
  const outside=[],errors=[];
  const context=async()=>{const c=await b.newContext({viewport:{width:390,height:844},hasTouch:true,acceptDownloads:true});
   await c.route('**/*',r=>{if(r.request().url().startsWith(origin+'/')||(relay&&r.request().url().startsWith(relay+'/')))return r.continue();outside.push(r.request().url());return r.abort();});return c;};
  const c=await context(),p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));
  p.setDefaultTimeout(12000);
  const el=id=>p.locator('#'+id),view=(page,name)=>page.locator('[data-focus-key="library:'+name+'"]');
  const card=(page,name=title)=>page.locator('.nh-card[data-tid]').filter({has:page.locator('.nh-card-title',{hasText:name})});
  const home=async page=>{await page.locator('#notes-home-btn').click();await page.locator('#notes-home').waitFor();};
  async function activeArchive(page,name=title){
   await view(page,'all').click();
   const selected=card(page,name);
   await selected.locator('.nh-card-menu').click();
   await page.locator('#nmp-archive').click();
   await selected.waitFor({state:'hidden'});
   await view(page,'archive').click();
   await selected.waitFor();
  }
  await p.goto(origin+'/');await el('workspace-private-badge').waitFor();await el('notes-home-new-btn').waitFor();
  const privateLink=p.url(); const cacheKey='quickpad_cached_tabs_'+new URL(privateLink).hash.slice(1).split('_')[0];
  await el('notes-home-new-btn').click();await el('note-mode-name').fill(title+'.md');await el('note-mode-private').click();
  await el('editor').waitFor();await el('editor').fill(body);await home(p);
  await card(p).locator('.nh-pin-btn').click();await card(p).locator('.nh-star').click();
  const tid=await card(p).getAttribute('data-tid');
  await activeArchive(p);
  assert.equal(await card(p).getAttribute('data-tid'),tid);assert.match(await card(p).textContent(),/Archived/);
  for(const active of ['all','recent','pinned','favorites','protected']){await view(p,active).click();assert.equal(await card(p).count(),0,active);}
  await view(p,'tasks').click();assert.equal(await p.getByText('Archive task unique',{exact:true}).count(),0);
  await view(p,'archive').click();await card(p).waitFor();assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  // Reload the library, and ensure one and the same note remains identifiable.
  await poll(p,key=>localStorage.getItem(key)?.startsWith('QP_LC_ENC1:'),cacheKey);
  await p.waitForTimeout(650);
  assert.ok(!(await p.evaluate(key=>localStorage.getItem(key),cacheKey)).includes(body));
  await p.reload();await el('notes-home-new-btn').waitFor();assert.equal(await card(p).count(),0);
  await view(p,'archive').click();await card(p).waitFor();assert.equal(await card(p).getAttribute('data-tid'),tid);
  // Encrypted backup includes archive state and does not expose the body. Restore as intentional copy.
  const pending=p.waitForEvent('download');
  await el('export-encrypted-backup-btn').evaluate(b=>b.click());
  await el('dialog-input').fill('archive-only-test-passphrase');await el('dialog-confirm-btn').click();
  await el('dialog-input').fill('archive-only-test-passphrase');await el('dialog-confirm-btn').click();
  const raw=fs.readFileSync(await (await pending).path()); assert.equal(JSON.parse(raw).encrypted,true);assert.ok(!raw.toString().includes(body));
  await el('restore-backup-input').setInputFiles({name:'archive-backup.json',mimeType:'application/json',buffer:raw});
  await el('dialog-input').fill('archive-only-test-passphrase');await el('dialog-confirm-btn').click();
  await el('restore-backup-list').locator('label').filter({hasText:title}).locator('input').check();
  await el('restore-backup-copies').click();await el('editor').waitFor();await poll(p,t=>document.querySelector('#editor')?.value===t,body);
  await home(p);await view(p,'archive').click();assert.equal(await card(p).count(),2);
  const original=p.locator('.nh-card[data-tid="'+tid+'"]');
  assert.equal(await original.count(),1);
  await original.locator('.nh-restore-btn').click();await original.waitFor({state:'hidden'});
  await view(p,'all').click();await original.waitFor();assert.equal(await original.locator('.nh-pin-btn').getAttribute('aria-pressed'),'true');
  await view(p,'favorites').click();await original.waitFor();
  await original.click();await poll(p,t=>document.querySelector('#editor')?.value===t,body);await home(p);
  console.log('PASS archive filters, tasks/pins/favorites, phone, reload, encrypted backup restore-as-copy, original content/ID and pin/favorite preserved.');
  // Same-origin tab joins through local encrypted workspace and sees archive/restore.
  const localJoin=await c.newPage();await localJoin.goto(privateLink);await view(localJoin,'all').waitFor();await localJoin.locator('.nh-card[data-tid="'+tid+'"]').waitFor();
  await view(p,'all').click();await original.locator('.nh-card-menu').click();await el('nmp-archive').click();
  await localJoin.locator('.nh-card[data-tid="'+tid+'"]').waitFor({state:'hidden'});
  await view(localJoin,'archive').click();await localJoin.locator('.nh-card[data-tid="'+tid+'"]').locator('.nh-restore-btn').click();
  await p.locator('.nh-card[data-tid="'+tid+'"]').waitFor();
  await localJoin.close();
  console.log('PASS archive and restore propagate between two local tabs.');
  if(relay){
   await original.click();await poll(p,t=>document.querySelector('#editor')?.value===t,body);
   await el('share-btn').click();await el('workspace-sync-one-note').click();
   await poll(p,()=>location.hash.startsWith('#QP2') && document.querySelector('#hud-save-text')?.textContent==='Synced',undefined,25000);
   // Promotion opens a separate workspace and may open the new note directly.
   if(!(await el('notes-home').isVisible()))await home(p);
   await view(p,'all').click();
   await card(p).waitFor();
   const remote=await context(),joined=await remote.newPage();joined.on('pageerror',e=>errors.push(e.message));
   await joined.goto(p.url());await card(joined).waitFor();
   await activeArchive(p);
   await card(joined).waitFor({state:'hidden'});await view(joined,'archive').click();await card(joined).waitFor();
   // Archive flag is inside encrypted per-note metadata, not a readable relay property.
   const [prefix,editKey]=new URL(p.url()).hash.slice(1).split('_');
   const sha=x=>require('node:crypto').createHash('sha256').update(x).digest('hex');
   const docId=prefix+'_'+sha(sha(JSON.stringify(['quickpad-write-v2','live',prefix,editKey,''])));
   const response=await fetch(relay+'/v1/projects/demo-quickpad/databases/(default)/documents/workspaces/'+docId,{headers:{Authorization:'Bearer owner'}});
   assert.equal(response.status,200);const doc=await response.json();
   const entries=Object.values(doc.fields.tabs.mapValue.fields);
   assert.ok(entries.some(t=>/^QPV3/.test(t.mapValue.fields.meta?.stringValue||'')));
   assert.ok(entries.every(t=>!Object.hasOwn(t.mapValue.fields,'archived')));
   assert.ok(!JSON.stringify(doc.fields.tabs).includes(body));
   await card(joined).locator('.nh-restore-btn').click();await card(p).waitFor({state:'hidden'});
   await view(p,'all').click();await card(p).click();await poll(p,t=>document.querySelector('#editor')?.value===t,body);
   await remote.close();
   console.log('PASS archive/restore crosses encrypted demo relay; archived flag and original text absent from cleartext relay fields.');
  }
  assert.deepEqual(errors,[]);assert.deepEqual(outside,[]);await c.close();
 }finally{await b.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
