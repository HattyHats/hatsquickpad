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
 const c=await ctx(),p=await c.newPage();p.on('pageerror',e=>{errors.push(e.message);console.log('PAGEERROR',e.stack)});p.on('console',m=>{if(m.type()==='error'||m.type()==='warning')console.log('CONSOLE',m.type(),m.text().slice(0,180))});p.setDefaultTimeout(15000);
 const el=id=>p.locator('#'+id), card=(name,page=p)=>page.locator('.nh-card').filter({hasText:name});
 const home=async()=>{if(!(await el('notes-home').isVisible()))await el('notes-home-btn').click();};
 const saved=async mode=>poll(p,t=>document.querySelector('#hud-save-text')?.textContent===t,mode==='sync'?'Synced':'Saved on this device');
 const create=async(name,mode,body,dest=false)=>{await home();await el('notes-home-new-btn').click();await el('note-mode-name').fill(name);await el('note-mode-'+mode).click();if(dest)await p.locator('[data-sync-destination="existing"]').first().click();await p.locator('#editor:not(.cipher-decrypting)').waitFor();await poll(p,t=>document.querySelector('.notes-home-nav-label')?.textContent===t,name.replace(/\.(txt|md)$/,'').replace(/[_-]+/g,' '));await el('editor').fill(body);await saved(mode);};
 const oldHash=syncHash(),sync=origin+'/#'+oldHash;
 await p.goto(sync);await el('notes-home-new-btn').waitFor();await create('Share before burn.txt','sync','Synthetic revocation verification');
 await el('share-btn').evaluate(b=>b.click());await poll(p,()=>document.querySelector('#share-view-link')?.value.includes('?view='));
 const workspaceView=await el('share-view-link').inputValue();await el('close-share').click();await home();
 await card('Share before burn').locator('.nh-card-menu').click();await el('nmp-share').click();await el('note-share-modal').waitFor();await el('share-note-create').click();
 await poll(p,()=>document.querySelector('#share-note-link')?.value.includes('?view='));
 const noteView=await el('share-note-link').inputValue();await el('close-note-share').click();
 const getView=async url=>{const id=new URL(url).searchParams.get('view');const r=await fetch(relay+'/v1/projects/demo-quickpad/databases/(default)/documents/workspaces/'+id,{headers:{Authorization:'Bearer owner'}});assert.equal(r.status,200);return (await r.json()).fields.view;};
 assert.ok((await getView(workspaceView)).mapValue);assert.ok((await getView(noteView)).mapValue);
 // One peer has the old sharing manifest; a second peer can burn with the authoritative latest version.
 const remote=await ctx(),q=await remote.newPage();q.on('pageerror',e=>{errors.push(e.message);console.log('REMOTE ERROR',e.stack)});await q.goto(sync);await card('Share before burn',q).waitFor();
 await remote.route(relay+'/**',r=>r.abort());
 await q.evaluate(()=>firebase.firestore().disableNetwork());
 await q.locator('#instant-burn-btn').evaluate(b=>b.click());await q.locator('#dialog-confirm-btn').click();
 await poll(q,()=>/Burn not confirmed/.test(document.querySelector('#toast-container')?.textContent||''),null,40000);
 assert.equal(await q.locator('#burned-create-new-btn').count(),0);assert.ok(!(await cloud(oldHash)).burned?.booleanValue);assert.ok((await getView(workspaceView)).mapValue);assert.ok((await getView(noteView)).mapValue);
 console.log('PASS rejected/offline burn retains live note and both view snapshots');
 await remote.unroute(relay+'/**');await q.evaluate(()=>firebase.firestore().enableNetwork());
 await q.locator('#instant-burn-btn').evaluate(b=>b.click());await q.locator('#dialog-confirm-btn').click();await q.locator('#burned-create-new-btn').waitFor({timeout:45000});
 assert.equal((await cloud(oldHash)).burned.booleanValue,true);assert.notEqual((await getView(workspaceView)).nullValue,undefined);assert.notEqual((await getView(noteView)).nullValue,undefined);
 await p.locator('#burned-create-new-btn').waitFor({timeout:30000});
 console.log('PASS confirmed burn atomically tombstones workspace, revokes both shared views, and reaches another connected profile');
 await wait(500);await remote.close();
 assert.deepEqual(external,[]);assert.deepEqual(errors,[]);await c.close();
 }finally{await b.close()}})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
