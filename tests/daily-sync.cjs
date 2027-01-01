const {chromium}=require('playwright'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'), relay='http://127.0.0.1:8680';
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.json':'application/json','.woff2':'font/woff2'};
const server=http.createServer((req,res)=>{const target=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html',local=path.join(root,target);
 if(!local.startsWith(root+path.sep)||!fs.existsSync(local)||!fs.statSync(local).isFile())return res.writeHead(404).end();
 res.writeHead(200,{'Content-Type':mime[path.extname(local)]||'application/octet-stream','Cache-Control':'no-store'});
 let data=fs.readFileSync(local);
 if(target==='index.html')data=data.toString().replace("connect-src 'self'","connect-src 'self' "+relay);
 if(target==='app.js')data=data.toString().replace('projectId: "quick-note-4133c"','projectId: "demo-quickpad"')
 .replace('db = firebase.firestore();','db = firebase.firestore(); db.useEmulator("127.0.0.1",8680);')
 .replace("            const result = await awaitCloudWrite(db.runTransaction(async tx => {\n                const snap = await tx.get(ref);\n                if (!guard()", "            if (window.__qpDailyGate) { window.__qpDailyReachedGate = true; await window.__qpDailyGate; }\n            const result = await awaitCloudWrite(db.runTransaction(async tx => {\n                const snap = await tx.get(ref);\n                if (!guard()")
 .replace("            if (!guard() || !result?.id) return false;", "            window.__qpDailyResult = result;\n            if (!guard() || !result?.id) return false;");
 res.end(data);});
async function poll(p,fn,arg,ms=20000){const end=Date.now()+ms;while(Date.now()<end){if(await p.evaluate(fn,arg))return;await p.waitForTimeout(80);}console.error(await p.evaluate(()=>({status:document.querySelector('#hud-save-text')?.textContent,editor:document.querySelector('#editor')?.value,cards:[...document.querySelectorAll('.nh-card')].map(x=>x.textContent.slice(0,100)),toast:document.querySelector('.toast-container')?.textContent,result:window.__qpDailyResult})));throw Error('Timed out: '+fn.toString().slice(0,100));}
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 const errors=[], outside=[];
 const setup=async()=>{const c=await browser.newContext({viewport:{width:1366,height:850},timezoneId:'America/Los_Angeles'});await c.route('**/*',r=>{const url=r.request().url();if(url.startsWith(origin+'/')||url.startsWith(relay+'/'))return r.continue();outside.push(url);return r.abort();});const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));p.setDefaultTimeout(15000);return {c,p,el:id=>p.locator('#'+id)};};
 try{
  const A=await setup(),B=await setup();
  const link=origin+'/#QP2'+crypto.randomBytes(6).toString('hex')+'_'+crypto.randomBytes(14).toString('hex');
  await A.p.goto(link);await A.p.locator('.nh-card').first().click();await A.el('editor').fill('Synthetic initial workspace');
  await poll(A.p,()=>document.querySelector('#hud-save-text').textContent==='Synced');
  await A.el('notes-home-btn').click();
  await B.p.goto(link);await B.p.locator('.nh-card').first().click();await poll(B.p,()=>document.querySelector('#editor').value==='Synthetic initial workspace');await B.el('notes-home-btn').click();
  await B.el('notes-home-today').click();await B.el('personal-templates-manage').click();
  await B.el('personal-template-name').fill('B-device only template');await B.el('personal-template-body').fill('B-only-template secret text 2027');
  await B.el('personal-template-save').click();await B.el('personal-template-status').getByText('Encrypted template saved on this device.',{exact:true}).waitFor();await B.el('personal-templates-close').click();
  await poll(B.p,()=>Array.from(document.querySelector('#note-template').options).some(o=>o.textContent==='B-device only template'));
  await B.el('note-template').selectOption({label:'B-device only template'});
  await B.p.evaluate(()=>{window.__qpDailyGate=new Promise(r=>window.__qpDailyRelease=r);});
  await B.el('note-mode-sync').click();await poll(B.p,()=>window.__qpDailyReachedGate===true);
  // A creates the same calendar day while B has already reached its creation
  // transaction. Modify A's existing note before B is allowed to run its read.
  await A.el('notes-home-today').click();assert.ok(!(await A.el('note-template').locator('option').allTextContents()).includes('B-device only template'));
  await A.el('note-mode-sync').click();await poll(A.p,()=>window.__qpDailyResult?.created===true);
  await poll(A.p,()=>document.querySelector('#editor').value.startsWith('# Daily planner'));
  await A.el('editor').fill('Winner’s daily journal changed after creation');
  await poll(A.p,()=>document.querySelector('#hud-save-text').textContent==='Synced');
  await B.p.evaluate(()=>window.__qpDailyRelease());await poll(B.p,()=>window.__qpDailyResult?.created===false);
  await poll(B.p,()=>document.querySelector('#editor').value==='Winner’s daily journal changed after creation');
  assert.equal(await A.el('editor').inputValue(),'Winner’s daily journal changed after creation');
  await A.el('notes-home-btn').click();await B.el('notes-home-btn').click();
  assert.equal(await A.p.locator('.nh-card[data-tid^="daily_"]').count(),1);
  assert.equal(await B.p.locator('.nh-card[data-tid^="daily_"]').count(),1);
  await A.el('notes-home-today').click();await poll(A.p,()=>document.querySelector('#editor').value==='Winner’s daily journal changed after creation');
  const docs=await fetch(relay+'/v1/projects/demo-quickpad/databases/(default)/documents/workspaces',{headers:{Authorization:'Bearer owner'}}).then(r=>r.text());
  assert.ok(!docs.includes('B-only-template secret text 2027'));assert.ok(!docs.includes('B-device only template'));assert.ok(!docs.includes('Winner’s daily journal'));
  assert.deepEqual(errors,[]);assert.deepEqual(outside,[]);
  console.log('PASS: two isolated synced clients, stale creator reached transaction before winner, winner edited before stale transaction, stale creator opened exact edited winner without overwrite or duplicate; private template absent from other browser and relay.');
  await A.c.close();await B.c.close();
 }finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
