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
 await p.goto(sync);await el('notes-home-new-btn').waitFor();await create('Metadata ack.txt','sync','Synthetic pending write test');await home();
 const [prefix,key]=oldHash.split('_'),secret=sha(JSON.stringify(['quickpad-write-v2','live',prefix,key,'']));
 await p.evaluate(async ({id,secret})=>{
   const db=firebase.firestore();await db.disableNetwork();
   const batch=db.batch();
   batch.set(db.collection('qp_receipts').doc(id),{witness:secret+':'+Array.from(crypto.getRandomValues(new Uint8Array(12)),x=>x.toString(16).padStart(2,'0')).join('')});
   batch.set(db.collection('workspaces').doc(id),{burned:true,tabs:{},tab_order:[],cursors:{},dms:{},polls:{},wormhole:null,updated_at:Date.now()});
   window.__pendingBurn=batch.commit();
 },{id:docId(oldHash),secret});
 await wait(800);assert.equal(await el('burned-create-new-btn').count(),0);console.log('PASS pending local burn does not tear down workspace');
 await p.evaluate(async()=>{await firebase.firestore().enableNetwork();await window.__pendingBurn;});
 assert.equal((await cloud(oldHash)).burned.booleanValue,true);
 await el('burned-create-new-btn').waitFor({timeout:10000});console.log('PASS metadata-only acknowledgement tears down the burned workspace');
 assert.deepEqual(external,[]);assert.deepEqual(errors,[]);await c.close();
 }finally{await b.close()}})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
