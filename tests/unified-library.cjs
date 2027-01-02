// Synthetic local Firestore only. Optional QP_PRIOR_DIR reproduces the old UI,
// then switches to this release without replacing the browser profile.
const {chromium}=require('playwright'), fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),http=require('node:http'),crypto=require('node:crypto');
const currentRoot=path.resolve(__dirname,'..'),relay='http://127.0.0.1:8680';
let root=process.env.QP_PRIOR_DIR?path.resolve(process.env.QP_PRIOR_DIR):currentRoot;
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.json':'application/json','.woff2':'font/woff2'};
const srv=http.createServer((req,res)=>{const p=path.resolve(root,'.'+new URL(req.url,'http://localhost').pathname.replace(/^\/$/,'/index.html'));if(!p.startsWith(root+path.sep)||!fs.existsSync(p)||!fs.statSync(p).isFile())return res.writeHead(404).end();
 res.writeHead(200,{'Content-Type':mime[path.extname(p)]||'application/octet-stream','Cache-Control':'no-store'});
 let bytes=fs.readFileSync(p);
 if(path.basename(p)==='app.js')bytes=bytes.toString().replace('projectId: "quick-note-4133c"','projectId: "demo-quickpad"').replace('db = firebase.firestore();','db = firebase.firestore(); db.useEmulator("127.0.0.1",8680);');
 if(path.basename(p)==='index.html')bytes=bytes.toString().replace("connect-src 'self'","connect-src 'self' "+relay);
 res.end(bytes);
});
async function poll(p,fn,arg,timeout=22000){const end=Date.now()+timeout;while(Date.now()<end){try{if(await p.evaluate(fn,arg))return}catch(e){if(!/context|navigation/i.test(String(e)))throw e;}await p.waitForTimeout(90)}throw Error('Timed out: '+String(fn).slice(0,150));}
(async()=>{await new Promise(r=>srv.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+srv.address().port;
const browser=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
try {
 const outside=[],errors=[],requests=[];
 async function setup(){const c=await browser.newContext({viewport:{width:390,height:844}});await c.route('**/*',r=>{const u=r.request().url();if(u.startsWith(origin+'/'))return r.continue();if(u.startsWith(relay+'/')){requests.push(u);return r.continue()}outside.push(u);return r.abort()});const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));return {c,p}}
 const {c,p}=await setup(),el=id=>p.locator('#'+id);
 const syncHash='QP2'+crypto.randomBytes(6).toString('hex')+'_'+crypto.randomBytes(14).toString('hex'),syncUrl=origin+'/#'+syncHash;
 const localSecret='PRIVATE-ONLY synthetic content 4059';
 async function create(name,mode,body){
  await el('notes-home-new-btn').click();await el('note-mode-name').fill(name);await el('note-mode-'+mode).click();
  await poll(p,n=>document.querySelector('.notes-home-nav-label')?.textContent===n,name.replace(/\.(txt|md)$/,'').replace(/[_-]+/g,' '));
  if(mode==='private')await el('workspace-private-badge').waitFor();
  await p.locator('#editor:not(.cipher-decrypting)').waitFor();
  await el('editor').fill(body);
  await poll(p,b=>{const [token,key]=location.hash.slice(1).split('_');const sealed=localStorage.getItem('quickpad_cached_tabs_'+token);if(!sealed)return false;const decoded=QPCrypto.openWorkspaceLayers(sealed.slice('QP_LC_ENC1:'.length),key,'vault|'+token,4);return !!decoded&&Object.values(JSON.parse(decoded)).some(n=>n.content===b);},body);
  if(mode==='sync')await poll(p,()=>document.querySelector('#hud-save-text')?.textContent==='Synced');
  await el('notes-home-btn').click();
 }
 await p.goto(syncUrl);await el('notes-home-new-btn').waitFor();
 await create('Synced Alpha.md','sync','Synthetic synced Alpha');await create('Synced Beta.txt','sync','Synthetic synced Beta');
 await create('Device-only Gamma.txt','private',localSecret); const privateUrl=p.url();
 assert.match(privateUrl,/#local\./);
 if(root!==currentRoot){
  await el('workspace-back-btn').click();await p.waitForURL(syncUrl);
  await p.locator('.nh-card[data-tid]').filter({hasText:'Synced Alpha'}).waitFor();
  const css=await p.locator('link[href^="style.css?v="]').getAttribute('href');
  const priorGamma=p.locator('.nh-card').filter({hasText:'Device only Gamma'});
  if(css==='style.css?v=189'){
    await priorGamma.waitFor();assert.equal(await priorGamma.locator('.nh-card-menu').count(),0);
  }else if(['style.css?v=190','style.css?v=191','style.css?v=192','style.css?v=193','style.css?v=194','style.css?v=195','style.css?v=196'].includes(css)){
    await priorGamma.waitFor();assert.equal(await priorGamma.locator('.nh-card-menu').count(),1);
  }else{
    // Earlier release hides the private note when leaving its workspace.
    assert.equal(await priorGamma.count(),0);
  }
  root=currentRoot;
  await p.reload();await poll(p,()=>document.querySelector('link[href^="style.css?v="]')?.getAttribute('href')==='style.css?v=197');
  console.log('PASS reproduced prior library behavior, then upgraded same browser without replacing stored workspaces.');
 }
 const alpha=p.locator('.nh-card').filter({hasText:'Synced Alpha'}), beta=p.locator('.nh-card').filter({hasText:'Synced Beta'}), gamma=p.locator('.nh-card').filter({hasText:'Device only Gamma'});
 await alpha.waitFor();await beta.waitFor();await gamma.waitFor();assert.match(await gamma.textContent(),/Local only/);assert.match(await alpha.textContent(),/Synced/);
 // Both modes appear together, and a title opens the exact note from its origin.
 if(p.url()===privateUrl){await alpha.click();await p.waitForURL(syncUrl);await poll(p,()=>document.querySelector('#editor')?.value==='Synthetic synced Alpha');await el('notes-home-btn').click();}
 await alpha.waitFor();await gamma.waitFor();assert.equal(await gamma.getAttribute('data-foreign-note'),'1');
 await gamma.click();await p.waitForURL(privateUrl);await poll(p,t=>document.querySelector('#editor')?.value===t,localSecret);
 await el('notes-home-btn').click();await alpha.waitFor();await gamma.waitFor();
 assert.equal(await alpha.getAttribute('data-foreign-note'),'1');
 await beta.click();await p.waitForURL(syncUrl);await poll(p,()=>document.querySelector('#editor')?.value==='Synthetic synced Beta');
 await el('notes-home-btn').click();await gamma.waitFor();
 // Every card exposes one status, the full options menu and pin/favorite controls.
 for(const item of [alpha,beta,gamma]){
   assert.equal(await item.locator('.nh-card-sync').count(),1);
   assert.equal(await item.locator('.nh-card-menu').count(),1);
   assert.equal(await item.locator('.nh-pin-btn').count(),1);
   assert.equal(await item.locator('.nh-star').count(),1);
   assert.ok(!(await item.textContent()).includes('Sync enabled'));
 }
 await gamma.locator('.nh-card-menu').click();await el('foreign-note-options').waitFor();assert.equal(p.url(),syncUrl);assert.match(await el('foreign-note-title').textContent(),/Device only Gamma/);
 await el('foreign-note-actions').locator('[data-foreign-action=pin]').click();await p.waitForURL(privateUrl);await gamma.locator('.nh-pin-btn[aria-pressed="true"]').waitFor();
 for(const item of [alpha,beta,gamma])await item.locator('.nh-card-menu').waitFor();
 await beta.locator('.nh-pin-btn').click();await p.waitForURL(syncUrl);
 await beta.locator('.nh-pin-btn[aria-pressed="true"]').waitFor();await gamma.locator('.nh-pin-btn[aria-pressed="true"]').waitFor();
 await gamma.locator('.nh-pin-btn').click();await p.waitForURL(privateUrl);await gamma.locator('.nh-pin-btn[aria-pressed="false"]').waitFor();
 await alpha.locator('.nh-star').click();await p.waitForURL(syncUrl);await alpha.locator('.nh-star[aria-pressed="true"]').waitFor();
 await alpha.waitFor();await beta.waitFor();await gamma.waitFor();
 for(const item of [alpha,beta,gamma])await item.locator('.nh-card-menu').waitFor();
 assert.match(await gamma.locator('.nh-card-sync').textContent(),/Local only/);
 console.log('PASS one status, full options menu, pin/unpin and favorite across both storage modes; all controls persist after returning.');
 // Open a synced whiteboard, reload the page and let the initial Firestore
 // snapshot settle. Launch must show All notes rather than reopening it.
 await el('notes-home-new-btn').click();await el('note-mode-name').fill('Startup board.draw');await el('note-mode-sync').click();
 await el('whiteboard-canvas').waitFor();await poll(p,()=>document.querySelector('#hud-save-text')?.textContent==='Synced');
 await p.reload();await el('notes-home-new-btn').waitFor();await poll(p,()=>document.querySelector('#hud-save-text')?.textContent==='Synced');
 await p.waitForTimeout(1500);assert.ok(await el('notes-home').isVisible());await p.locator('.nh-card').filter({hasText:'Startup board'}).waitFor();await gamma.waitFor();
 console.log('PASS initial synced drawing snapshot leaves All notes open on website launch.');
 // A fresh browser with the same shared URL can see only the synced notes.
 const remote=await setup();await remote.p.goto(syncUrl);await remote.p.locator('.nh-card').filter({hasText:'Synced Alpha'}).waitFor();await remote.p.locator('.nh-card').filter({hasText:'Synced Beta'}).waitFor();assert.equal(await remote.p.locator('.nh-card').filter({hasText:'Device only Gamma'}).count(),0);
 const [prefix,editKey]=syncHash.split('_'),sha=x=>crypto.createHash('sha256').update(x).digest('hex');
 const docId=prefix+'_'+sha(sha(JSON.stringify(['quickpad-write-v2','live',prefix,editKey,''])));
 const cloud=await fetch(relay+'/v1/projects/demo-quickpad/databases/(default)/documents/workspaces/'+docId,{headers:{Authorization:'Bearer owner'}});
 assert.equal(cloud.status,200);const doc=await cloud.json();
 // Compare actual decrypted synthetic records, not just the visible ciphertext.
 const opened=await p.evaluate(({fields,key,token})=>Object.values(fields).map(t=>{const x=t.mapValue.fields;return {title:QPCrypto.openWorkspaceLayers(x.name?.stringValue||'',key,'tabname|'+token,4),body:QPCrypto.openWorkspaceLayers(x.content?.stringValue||'',key,'vault|'+token,4)}}),{fields:doc.fields.tabs.mapValue.fields,key:syncHash.split('_')[1],token:syncHash.split('_')[0]});
 assert.ok(opened.some(x=>x.body==='Synthetic synced Alpha'));assert.ok(opened.some(x=>x.body==='Synthetic synced Beta'));assert.ok(!JSON.stringify(opened).includes(localSecret));
 await remote.c.close();

 // A read-only link opened inside the same browser profile must not gain
 // access to its editable workspace directory or other cached private notes.
 await beta.locator('.nh-card-menu').click();await el('nmp-share').click();
 await el('note-share-modal').waitFor();await el('share-note-create').click();
 await poll(p,()=>document.querySelector('#share-note-link')?.value.includes('?view='));
 const viewUrl=await el('share-note-link').inputValue();await el('close-note-share').click();
 const reader=await c.newPage();reader.on('pageerror',e=>errors.push(e.message));
 await reader.goto(viewUrl);
 await poll(reader,()=>document.querySelector('#editor')?.value==='Synthetic synced Beta');
 assert.equal(await reader.locator('.nh-foreign-card').count(),0);
 assert.ok(!(await reader.locator('body').innerText()).includes(localSecret));
 await reader.locator('#notes-home-btn').evaluate(b=>b.click());
 assert.equal(await reader.locator('.nh-foreign-card').count(),0);
 assert.equal(await reader.locator('.nh-card').filter({hasText:'Device only Gamma'}).count(),0);
 await reader.close();
 // Legacy view URL shapes must not turn an edit key into a read-only bypass.
 for(const fragment of [syncHash,syncHash.split('_')[1]]) {
   const invalid=await c.newPage();
   await invalid.goto(origin+'/?view='+syncHash.split('_')[0]+'#'+encodeURIComponent(fragment));
   await invalid.waitForTimeout(900);
   await poll(invalid,()=>document.querySelector('#editor')?.readOnly===true || !document.querySelector('#editor') || document.querySelector('#editor').getBoundingClientRect().height===0);
   assert.ok(!(await invalid.locator('body').innerText()).includes('Synthetic synced Beta'));
   assert.notEqual(await invalid.locator('#editor').inputValue().catch(()=>''),'Synthetic synced Beta');
   assert.equal(await invalid.locator('.nh-foreign-card').count(),0);
   await invalid.close();
 }
 console.log('PASS: same-browser read-only links cannot expose other saved workspaces.');
 // The browser-local combined index must not expose notes during panic or screen lock.
 await el('panic-btn').evaluate(b=>b.click());
 await p.locator('#panic-overlay:not(.hidden)').waitFor();
 assert.equal(await p.locator('.nh-foreign-card').count(),0);
 await el('panic-exit-btn').click();await gamma.waitFor();
 await el('library-shield').click();await el('center-setup').click();
 await el('dialog-input').fill('synthetic combined screen password');await el('dialog-confirm-btn').click();
 await p.getByText('Confirm screen lock',{exact:true}).waitFor();
 await el('dialog-input').fill('synthetic combined screen password');await el('dialog-confirm-btn').click();
 await el('center-lock').waitFor();await el('center-lock').click();await el('screen-lock').waitFor();
 assert.equal(await p.locator('.nh-foreign-card').count(),0);
 await el('lock-pass').fill('synthetic combined screen password');await el('lock-form').locator('button[type=submit]').click();
 await gamma.waitFor();
 console.log('PASS: foreign cards disappear under screen lock and panic, then restore after authorized return.');

 for(const [w,h] of [[320,640],[390,844],[768,1024],[1440,900]]){await p.setViewportSize({width:w,height:h});await p.waitForTimeout(100);assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),w);}
 await p.setViewportSize({width:390,height:844});await p.screenshot({path:path.join(path.dirname(currentRoot),'unified-library-phone.png')});
 assert.deepEqual(errors,[]); assert.deepEqual(outside,[]);
 console.log('PASS unified local/synced notes in one library, exact cross-workspace navigation, no local content in decrypted relay records, independent client only sync, responsive layout.');await c.close();
}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>srv.close());
