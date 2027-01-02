// Only synthetic notes in isolated local browser profiles. All writes use the loopback demo relay.
const {chromium}=require('playwright'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),http=require('node:http'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'), relay='http://127.0.0.1:8680';
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.json':'application/json','.woff2':'font/woff2'};
const server=http.createServer((req,res)=>{
 const p=path.resolve(root,'.'+new URL(req.url,'http://localhost').pathname.replace(/^\/$/,'/index.html'));if(!p.startsWith(root+path.sep)||!fs.existsSync(p)||!fs.statSync(p).isFile())return res.writeHead(404).end();
 let bytes=fs.readFileSync(p);
 if(path.basename(p)==='app.js')bytes=bytes.toString().replace('projectId: "quick-note-4133c"','projectId: "demo-quickpad"').replace('db = firebase.firestore();','db = firebase.firestore(); db.useEmulator("127.0.0.1",8680);').replace('const transferDb = transferApp.firestore();','const transferDb = transferApp.firestore(); transferDb.useEmulator("127.0.0.1",8680);');
 if(path.basename(p)==='index.html')bytes=bytes.toString().replace("connect-src 'self'","connect-src 'self' "+relay);
 res.writeHead(200,{'Content-Type':mime[path.extname(p)]||'application/octet-stream','Cache-Control':'no-store'});res.end(bytes);
});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function poll(p,fn,arg,ms=25000){const end=Date.now()+ms;while(Date.now()<end){try{if(await p.evaluate(fn,arg))return}catch(e){if(!/context|navigation/i.test(String(e)))throw e;}await wait(100)}console.log('DIAG',await p.evaluate(()=>({editor:document.querySelector('#editor')?.value,home:document.querySelector('#notes-home')?.className,status:document.querySelector('#hud-save-text')?.textContent,cards:[...document.querySelectorAll('.nh-card')].map(c=>c.textContent.slice(0,110)),toast:document.querySelector('#toast-container')?.textContent})).catch(()=>null));throw Error('Timed out waiting for '+String(fn).slice(0,180));}
const syncHash=()=> 'QP2'+crypto.randomBytes(6).toString('hex')+'_'+crypto.randomBytes(14).toString('hex');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const docId=hash=>{const [prefix,key]=hash.split('_');return prefix+'_'+sha(sha(JSON.stringify(['quickpad-write-v2','live',prefix,key,''])));};
async function cloud(hash){const r=await fetch(relay+'/v1/projects/demo-quickpad/databases/(default)/documents/workspaces/'+docId(hash),{headers:{Authorization:'Bearer owner'}});assert.equal(r.status,200);return (await r.json()).fields;}
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const b=await chromium.launch({executablePath:process.env.QP_CHROMIUM,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 try {
 const requests=[],external=[],errors=[];
 async function ctx(){const c=await b.newContext({viewport:{width:1280,height:900}});await c.route('**/*',r=>{const u=r.request().url();if(u.startsWith(origin+'/'))return r.continue();if(u.startsWith(relay+'/')){requests.push(u);return r.continue();}external.push(u);return r.abort()});return c;}
 const c=await ctx(),p=await c.newPage();p.on('pageerror',e=>{errors.push(e.message);console.log('PAGEERROR',e.message)});p.on('console',m=>{if(m.type()==='error'||m.type()==='warning')console.log('CONSOLE',m.type(),m.text().slice(0,180))});p.setDefaultTimeout(15000);
 const el=id=>p.locator('#'+id), card=(name,page=p)=>page.locator('.nh-card').filter({hasText:name});
 const home=async()=>{if(!(await el('notes-home').isVisible()))await el('notes-home-btn').click();};
 const saved=async mode=>poll(p,t=>document.querySelector('#hud-save-text')?.textContent===t,mode==='sync'?'Synced':'Saved on this device');
 const create=async(name,mode,body,dest=false)=>{await home();await el('notes-home-new-btn').click();await el('note-mode-name').fill(name);await el('note-mode-'+mode).click();if(dest)await p.locator('[data-sync-destination="existing"]').first().click();await p.locator('#editor:not(.cipher-decrypting)').waitFor();await poll(p,t=>document.querySelector('.notes-home-nav-label')?.textContent===t,name.replace(/\.(txt|md)$/,'').replace(/[_-]+/g,' '));await el('editor').fill(body);await saved(mode);};
 const oldHash=syncHash(),sync=origin+'/#'+oldHash;
 await p.goto(sync);await el('notes-home-new-btn').waitFor();await create('Original shared.txt','sync','KEEP original shared');await home();
 await create('Device-only Alpha.txt','private','PRIVATE copy candidate');const privateUrl=p.url();console.log('private created');assert.match(privateUrl,/#local\./);
 await create('Private sibling.txt','private','PRIVATE sibling must never sync');await home();const beforeTransferRequests=requests.length;
 await card('Device only Alpha').locator('.nh-card-menu').click();await el('nmp-storage').click();await el('workspace-sync-one-note').click();await el('sync-destination-dialog').waitFor();
 assert.match(await el('sync-destination-dialog').textContent(),/existing link/);await el('sync-destination-cancel').click();await wait(400);assert.equal(requests.length,beforeTransferRequests);assert.equal(p.url(),privateUrl);console.log('cancel verified');
 // If the local checkpoint fails after the relay confirms the note, keep both until retry.
 await p.evaluate(()=>{const [prefix,key]=location.hash.slice(1).split('_'),storageKey='quickpad_cached_tabs_'+prefix,orig=Storage.prototype.setItem;window.__restoreStorage=()=>Storage.prototype.setItem=orig;Storage.prototype.setItem=function(k,v){if(k===storageKey&&v.startsWith('QP_LC_ENC1:')){const decoded=QPCrypto.openWorkspaceLayers(v.slice('QP_LC_ENC1:'.length),key,'vault|'+prefix,4);if(decoded&&!Object.values(JSON.parse(decoded)).some(n=>n.name==='Device-only Alpha.txt'))throw new DOMException('Synthetic local cleanup quota','QuotaExceededError');}return orig.call(this,k,v)}});
 await card('Device only Alpha').locator('.nh-card-menu').click();await el('nmp-storage').click();await el('workspace-sync-one-note').click();await p.locator('[data-sync-destination="existing"]').first().click();
 await poll(p,()=>/Both versions were kept/.test(document.querySelector('#toast-container')?.textContent||''));assert.equal(p.url(),privateUrl);await card('Device only Alpha').waitFor();
 const afterFailedCleanup=Object.keys((await cloud(oldHash)).tabs.mapValue.fields).length;
 await p.evaluate(()=>window.__restoreStorage());
 console.log('PASS confirmed sync with failed local cleanup retains private original for retry');
 // Explicit existing destination, exact original URL, both notes intact.
 await card('Device only Alpha').locator('.nh-card-menu').click();await el('nmp-storage').click();await el('workspace-sync-one-note').click();await p.locator('[data-sync-destination="existing"]').first().click();await p.waitForURL(sync);console.log('returned to sync URL');await poll(p,()=>document.querySelector('#editor')?.value==='PRIVATE copy candidate');
 await home();await card('Original shared').waitFor();console.log('original card verified');
 const remote=await ctx(),q=await remote.newPage();q.on('pageerror',e=>errors.push(e.message));await q.goto(sync);await card('Original shared',q).waitFor();await card('Device only Alpha',q).waitFor();assert.equal(await card('Private sibling',q).count(),0);console.log('remote verified');
 const fields=await cloud(oldHash);assert.equal(Object.keys(fields.tabs.mapValue.fields).length,afterFailedCleanup);const opened=await p.evaluate(({fields,key,prefix})=>Object.values(fields.tabs.mapValue.fields).map(t=>({title:QPCrypto.openTabName(t.mapValue.fields.name.stringValue,key,'tabname|'+prefix),body:QPCrypto.openWorkspaceLayers(t.mapValue.fields.content.stringValue||'',key,'vault|'+prefix,4)})),{fields,key:oldHash.split('_')[1],prefix:oldHash.split('_')[0]});
 assert.ok(opened.some(x=>x.body==='KEEP original shared'));assert.ok(opened.some(x=>x.body==='PRIVATE copy candidate'));assert.ok(!JSON.stringify(opened).includes('PRIVATE sibling must never sync'));
 // The confirmed move must not leave a duplicate local card, or remove a sibling.
 await home();await poll(p,()=>[...document.querySelectorAll('.nh-card')].filter(c=>c.textContent.includes('Device only Alpha')).length===1);assert.equal(await card('Device only Alpha').count(),1);assert.equal(await card('Device only Alpha').filter({has:p.locator('.nh-card-sync',{hasText:'Local only'})}).count(),0);
 await card('Private sibling').click();await p.waitForURL(privateUrl);await poll(p,()=>document.querySelector('#editor')?.value==='PRIVATE sibling must never sync');await home();console.log('returned to local sibling');assert.equal(await p.locator('.nh-card[data-tid]').filter({hasText:'Device only Alpha'}).count(),0);
 await card('Device only Alpha').waitFor();await card('Device only Alpha').click();await p.waitForURL(sync);await poll(p,()=>document.querySelector('#editor')?.value==='PRIVATE copy candidate');
 // Creating a fresh synced note from the private side reuses the chosen existing link.
 await home();await card('Private sibling').waitFor();await card('Private sibling').click();await p.waitForURL(privateUrl);await poll(p,()=>document.querySelector('#editor')?.value==='PRIVATE sibling must never sync');await create('New from private.txt','sync','New synchronized text',true);assert.equal(p.url(),sync);await card('New from private',q).waitFor();
 console.log('PASS reuse existing sync link for explicit copy and new note, cancel does not connect, no duplicate local card, no sibling leakage.');
 // A second intentional creation with the same name must be a new note, not reuse the first.
 await home();await card('Private sibling').waitFor();await card('Private sibling').click();await p.waitForURL(privateUrl);await poll(p,()=>document.querySelector('#editor')?.value==='PRIVATE sibling must never sync');await home();await el('notes-home-new-btn').click();await el('note-mode-name').fill('New from private.txt');await el('note-mode-sync').click();await p.locator('[data-sync-destination="existing"]').first().click();await p.waitForURL(sync);await poll(p,()=>document.querySelector('.notes-home-nav-label')?.textContent==='New from private 2');await el('editor').fill('Second deliberate note');await saved('sync');
 // Password-protected copy remains locked for a different client and requires the original password.
 await home();await card('Private sibling').waitFor();await card('Private sibling').click();await p.waitForURL(privateUrl);await poll(p,()=>document.querySelector('#editor')?.value==='PRIVATE sibling must never sync');await create('Protected transfer.txt','private','Synthetic secret body');await home();
 await card('Protected transfer').locator('.nh-card-menu').click();await el('nmp-lock').click();const pass=p.locator('input[type=password]:visible').first();await pass.fill('synthetic secret password');await pass.press('Enter');await el('locked-tab-overlay').waitFor();await home();
 await card('Protected transfer').locator('.nh-card-menu').click();await el('nmp-storage').click();await el('workspace-sync-one-note').click();await p.locator('[data-sync-destination="existing"]').first().click();await p.waitForURL(sync);await card('Protected transfer',q).waitFor();
 assert.match(await card('Protected transfer',q).textContent(),/Locked note/);await card('Protected transfer',q).click();await q.locator('#locked-tab-pass-input').fill('synthetic secret password');await q.locator('#locked-tab-unlock-btn').click();await poll(q,()=>document.querySelector('#editor')?.value==='Synthetic secret body');console.log('PASS password-protected copy remains locked on independent client, original password unlocks it.');
 await remote.close();
 // Real per-note timer followed immediately by another note in same workspace.
 await home();await create('Timed burn.txt','sync','Burn this synthetic note');await home();
 const timed=card('Timed burn'),tid=await timed.getAttribute('data-tid');await timed.locator('.nh-card-menu').click();await el('nmp-burn').click();await el('dialog-input').fill('1');await el('dialog-confirm-btn').click();await timed.locator('.nh-chip-burn').waitFor();await saved('sync');
 await p.evaluate(()=>{window.__realNow=Date.now;const base=Date.now();Date.now=()=>base+61000;});await timed.waitFor({state:'hidden'});await p.evaluate(()=>Date.now=window.__realNow);await saved('sync');
 await create('Created after timer.txt','sync','Post timer content');await home();assert.ok(!(await cloud(oldHash)).tabs.mapValue.fields[tid]);console.log('PASS timed burn removes only target; new note succeeds in same workspace.');
 // Real one-time link consumed once, New returns to editable private workspace rather than doing nothing.
 await create('Burn link source.txt','sync','One-time synthetic text');await el('burn-btn').evaluate(b=>b.click());await el('burn-link-modal').waitFor();const link=await el('burn-note-url-input').inputValue();await el('done-burn-modal-btn').click();
 const reader=await c.newPage();reader.on('pageerror',e=>errors.push(e.message));await reader.goto(link);await poll(reader,()=>document.querySelector('#editor')?.value==='One-time synthetic text');await reader.locator('#new-btn').click();await reader.locator('#notes-home-new-btn').waitFor();assert.ok(!reader.url().includes('?burn='));await reader.locator('#notes-home-new-btn').click();await reader.locator('#note-mode-name').fill('After burn link.txt');await reader.locator('#note-mode-private').click();await reader.locator('#editor:not(.cipher-decrypting)').waitFor();await reader.locator('#editor').fill('Private after burn reader');await poll(reader,()=>document.querySelector('#hud-save-text')?.textContent==='Saved on this device');
 const second=await c.newPage();await second.goto(link);await poll(second,()=>/already burned|not found|already opened/.test(document.querySelector('#editor')?.value||''));await second.close();await reader.close();console.log('PASS consume-once burn link and create a new private note from the burned reader.');
 // Whole workspace burn: confirmed tombstone, home recovery, unrelated local notes still visible.
 await el('instant-burn-btn').evaluate(b=>b.click());await el('dialog-confirm-btn').click();await el('burned-create-new-btn').waitFor({timeout:45000});const tombstone=await cloud(oldHash);assert.equal(tombstone.burned.booleanValue,true);assert.deepEqual(tombstone.tabs.mapValue.fields||{},{});await el('burned-create-new-btn').click();await el('notes-home-new-btn').waitFor();assert.match(p.url(),/#local\./);await card('Private sibling').waitFor();await create('After workspace burn.txt','private','Fresh private note');
 console.log('PASS whole workspace burn confirmed and fresh notes work; unrelated local notes preserved.');
 // Explicit fresh link; then a destination burned in another browser cannot resurrect or erase local source.
 await create('Second sync workspace.txt','sync','Synthetic second relay workspace');const nextSync=p.url();assert.notEqual(nextSync,sync);
 await create('Unsent original.txt','private','Do not lose this source');const localAgain=p.url();await home();
 const other=await ctx(),r=await other.newPage();r.on('pageerror',e=>errors.push(e.message));await r.goto(nextSync);await card('Second sync workspace',r).waitFor();
 await r.locator('#instant-burn-btn').evaluate(b=>b.click());await r.locator('#dialog-confirm-btn').click();await r.locator('#burned-create-new-btn').waitFor({timeout:45000});
 await card('Unsent original').locator('.nh-card-menu').click();await el('nmp-storage').click();await el('workspace-sync-one-note').click();await p.locator('[data-sync-destination="existing"]').filter({hasText:nextSync.split('#')[1].split('_')[0].slice(-6)}).click();
 await poll(p,()=>/burned or expired|no longer exists/i.test(document.querySelector('#toast-container')?.textContent||''));assert.equal(p.url(),localAgain);await card('Unsent original').click();await poll(p,()=>document.querySelector('#editor')?.value==='Do not lose this source');
 assert.equal((await cloud(nextSync.split('#')[1])).burned.booleanValue,true);await other.close();console.log('PASS separate sync link and burned destination fail closed; private original preserved.');
 assert.deepEqual(external,[]);assert.deepEqual(errors,[]);await c.close();
 }catch(e){console.error('LIFECYCLE FAILURE',e);throw e;}finally{await b.close()}})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
