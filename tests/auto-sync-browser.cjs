// Only synthetic notes in isolated local browser profiles. All writes use the loopback demo relay.
const {chromium}=require('playwright'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),http=require('node:http'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'), relay='http://127.0.0.1:8680';
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.json':'application/json','.woff2':'font/woff2'};
const server=http.createServer((req,res)=>{
 const p=path.resolve(root,'.'+new URL(req.url,'http://localhost').pathname.replace(/^\/$/,'/index.html'));if(!p.startsWith(root+path.sep)||!fs.existsSync(p)||!fs.statSync(p).isFile())return res.writeHead(404).end();
 let bytes=fs.readFileSync(p);
 if(path.basename(p)==='app.js')bytes=bytes.toString().replace('projectId: "quick-note-4133c"','projectId: "demo-quickpad"').replace('db = firebase.firestore();','db = firebase.firestore(); db.useEmulator("127.0.0.1",8680);').replace('const transferDb = transferApp.firestore();','const transferDb = transferApp.firestore(); transferDb.useEmulator("127.0.0.1",8680);');
 if(path.basename(p)==='index.html')bytes=bytes.toString().replace("connect-src 'self'","connect-src 'self' "+relay).replace(' https://www.google.com/images/cleardot.gif','');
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
 const create=async(name,mode,body,dest=false)=>{await home();await el('notes-home-new-btn').click();await el('note-mode-name').fill(name);await el('note-mode-'+mode).click();await p.locator('#editor:not(.cipher-decrypting)').waitFor();await poll(p,t=>document.querySelector('.notes-home-nav-label')?.textContent===t,name.replace(/\.(txt|md)$/,'').replace(/[_-]+/g,' '));await el('editor').fill(body);await saved(mode);};
 const aHash=syncHash(),aUrl=origin+'/#'+aHash,bHash=syncHash(),bUrl=origin+'/#'+bHash;
 await p.goto(aUrl);await el('notes-home-new-btn').waitFor();await create('Workspace A original.txt','sync','Synthetic A only');
 await create('Local A selected.txt','private','Sync only to A');const localA=p.url();await create('Local A sibling.txt','private','Never relay sibling');await home();
 // Opening a different sync workspace in a fresh tab cannot silently redirect A's local note.
 const another=await c.newPage();await another.goto(bUrl);await another.locator('#notes-home-new-btn').waitFor();await another.locator('#notes-home-new-btn').click();await another.locator('#note-mode-name').fill('Workspace B original.txt');await another.locator('#note-mode-sync').click();await poll(another,()=>document.querySelector('.notes-home-nav-label')?.textContent==='Workspace B original');await another.locator('#editor').fill('Synthetic B only');await poll(another,()=>document.querySelector('#hud-save-text')?.textContent==='Synced');
 const beforeB=Object.keys((await cloud(bHash)).tabs.mapValue.fields);
 await p.reload();await card('Local A selected').waitFor();await card('Local A selected').locator('.nh-card-menu').click();await el('nmp-storage').click();await el('workspace-private-dialog').waitFor();assert.equal(await el('sync-destination-dialog').count(),0);await el('workspace-sync-one-note').click();await p.waitForURL(aUrl);await poll(p,()=>document.querySelector('#editor')?.value==='Sync only to A');
 assert.deepEqual(Object.keys((await cloud(bHash)).tabs.mapValue.fields),beforeB);
 const aFields=(await cloud(aHash)).tabs.mapValue.fields;
 const titles=await p.evaluate(({aFields,key,prefix})=>Object.values(aFields).map(t=>QPCrypto.openTabName(t.mapValue.fields.name.stringValue,key,'tabname|'+prefix)),{aFields,key:aHash.split('_')[1],prefix:aHash.split('_')[0]});
 assert.ok(titles.includes('Local A selected.txt'));assert.ok(!titles.includes('Local A sibling.txt'));console.log('PASS reload and another active synced workspace do not redirect an associated private note');
 // Explicitly opening an existing local note FROM B updates its current linked workspace.
 await another.locator('#notes-home-btn').click();const sibling=another.locator('.nh-card').filter({hasText:'Local A sibling'});await sibling.waitFor();await sibling.click();await another.waitForURL(localA);await poll(another,()=>document.querySelector('#editor')?.value==='Never relay sibling');await another.locator('#sync-current-note').evaluate(btn=>btn.click());await another.locator('#workspace-sync-one-note').click();await another.waitForURL(bUrl);await poll(another,()=>document.querySelector('#editor')?.value==='Never relay sibling');
 const bFields=(await cloud(bHash)).tabs.mapValue.fields;assert.equal(Object.keys(bFields).length,beforeB.length+1);assert.deepEqual(Object.keys((await cloud(aHash)).tabs.mapValue.fields),Object.keys(aFields));console.log('PASS sync follows the active workspace from which the local note was explicitly opened');
 await another.close();
 // A first sync that fails before reaching the relay retains both the local
 // note and the reserved link, so a successful retry never allocates another.
 const fresh=await ctx(),f=await fresh.newPage();f.on('pageerror',e=>errors.push(e.message));await f.goto(origin+'/');await f.locator('.nh-card[data-tid]').first().click();await f.locator('#editor').fill('First sync retry synthetic');await poll(f,()=>document.querySelector('#hud-save-text')?.textContent==='Saved on this device');const local=f.url();
 await fresh.route(relay+'/**',r=>r.abort());await f.locator('#sync-current-note').evaluate(x=>x.click());await f.locator('#workspace-sync-one-note').click();
 const dirKeys=()=>f.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('quickpad_workspace_link_QP2')));
 await poll(f,()=>Object.keys(localStorage).some(k=>k.startsWith('quickpad_workspace_link_QP2')));
 await poll(f,()=>[...document.querySelectorAll('.toast-error')].some(t=>t.textContent.length>0),null,30000);
 assert.equal(f.url(),local);assert.equal(await f.locator('#editor').inputValue(),'First sync retry synthetic');const reserved=await dirKeys();assert.equal(reserved.length,1);
 await fresh.unroute(relay+'/**');await f.locator('#sync-current-note').evaluate(x=>x.click());await f.locator('#workspace-sync-one-note').click();await poll(f,()=>location.hash.startsWith('#QP2'),null,45000);await poll(f,()=>document.querySelector('#editor')?.value==='First sync retry synthetic');
 assert.deepEqual(await dirKeys(),reserved);assert.ok(reserved[0].includes(f.url().split('#')[1].split('_')[0]));await fresh.close();console.log('PASS failed first sync reuses one reserved encrypted link on retry');
 assert.deepEqual(external,[]);assert.deepEqual(errors,[]);await c.close();
 }catch(e){console.error('LIFECYCLE FAILURE',e);throw e;}finally{await b.close()}})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
