const {chromium}=require('playwright'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const root=path.resolve(__dirname,'..');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.json':'application/json','.woff2':'font/woff2'};
const server=http.createServer((req,res)=>{const target=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html',local=path.join(root,target);
 if(!local.startsWith(root+path.sep)||!fs.existsSync(local)||!fs.statSync(local).isFile())return res.writeHead(404).end();
 res.writeHead(200,{'Content-Type':mime[path.extname(local)]||'application/octet-stream','Cache-Control':'no-store'});
 res.end(fs.readFileSync(local));});
async function poll(p,fn,arg){const end=Date.now()+10000;while(Date.now()<end){if(await p.evaluate(fn,arg))return;await p.waitForTimeout(80);}throw Error('Timed out: '+fn.toString().slice(0,130));}
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 try{
  const context=await browser.newContext({viewport:{width:390,height:844},timezoneId:'America/Los_Angeles'}),outside=[],errors=[];
  await context.route('**/*',r=>{if(r.request().url().startsWith(origin+'/'))return r.continue();outside.push(r.request().url());return r.abort();});
  const p=await context.newPage(),el=id=>p.locator('#'+id);p.on('pageerror',e=>errors.push(e.message));p.setDefaultTimeout(12000);
  const body='# My private starter\\n- [ ] private-template-audit-42';
  const name='Private template audit';
  await p.goto(origin);await el('workspace-private-badge').waitFor();await el('notes-home-new-btn').waitFor();
  await el('notes-home-new-btn').click();await el('personal-templates-manage').click();
  await el('personal-template-name').fill(name);await el('personal-template-body').fill(body);await el('personal-template-save').click();
  await el('personal-template-status').getByText('Encrypted template saved on this device.',{exact:true}).waitFor();
  const sealed=await p.evaluate(()=>new Promise((resolve,reject)=>{const r=indexedDB.open('quickpad_local_vault',1);r.onerror=reject;r.onsuccess=()=>{const db=r.result,read=db.transaction('keys','readonly').objectStore('keys').get('personal_templates_v1');read.onsuccess=()=>{db.close();resolve(read.result);};read.onerror=reject;};}));
  assert.match(sealed,/^qpv1:/);assert.ok(!sealed.includes('private-template-audit-42'));assert.ok(!sealed.includes(name));
  const storage=await p.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage}));assert.ok(!storage.includes(name));assert.ok(!storage.includes('private-template-audit-42'));
  await el('personal-templates-close').click();
  await poll(p,n=>Array.from(document.querySelector('#note-template').options).some(option=>option.textContent===n),name);
  await el('note-template').selectOption({label:name});await el('note-mode-name').fill('Template test.md');await el('note-mode-private').click();
  await poll(p,t=>document.querySelector('#editor').value===t,body);
  await el('notes-home-btn').click();await el('notes-home-today').click();
  await el('note-mode-dialog').waitFor();const daily=await p.evaluate(()=>{const d=new Date();return 'Daily '+d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+'.md';});
  assert.equal(await el('note-mode-name').inputValue(),daily);assert.equal(await el('note-template').inputValue(),'daily');
  await el('note-mode-private').click();await poll(p,()=>document.querySelector('#editor').value.startsWith('# Daily planner'));
  await el('editor').fill('A unique daily journal');await p.waitForTimeout(1300);
  await el('notes-home-btn').click();
  const dcard=p.locator('.nh-card').filter({hasText:daily.replace('.md','')});
  await dcard.waitFor();const dailyId=await dcard.getAttribute('data-tid');assert.match(dailyId,/^daily_[a-f0-9]{32}$/);
  const count=await p.locator('.nh-card').count();
  await el('notes-home-today').click();await poll(p,()=>document.querySelector('#editor').value==='A unique daily journal');assert.equal(await el('note-mode-dialog').isVisible(),false);
  await p.reload();await el('notes-home-new-btn').waitFor();await el('notes-home-today').click();await poll(p,()=>document.querySelector('#editor').value==='A unique daily journal');
  await el('notes-home-btn').click();assert.equal(await p.locator('.nh-card').count(),count);
  // Existing templates remain after reload, can be edited and deleted without touching instantiated note.
  await el('notes-home-new-btn').click();await el('personal-templates-manage').click();await el('personal-template-select').selectOption({label:name});
  assert.equal(await el('personal-template-body').inputValue(),body);
  await el('personal-template-body').fill('# Updated local template');await el('personal-template-save').click();await el('personal-template-status').getByText('Encrypted template saved on this device.',{exact:true}).waitFor();
  await el('personal-template-delete').click();await el('personal-template-delete').click();await el('personal-template-status').getByText('Template deleted from this device.',{exact:true}).waitFor();
  await el('personal-templates-close').click();await poll(p,n=>!Array.from(document.querySelector('#note-template').options).some(o=>o.textContent===n),name);
  await el('note-mode-cancel').click();
  const card=p.locator('.nh-card').filter({hasText:'Template test'});await card.click();await poll(p,t=>document.querySelector('#editor').value===t,body);
  await el('notes-home-btn').click();await card.locator('.nh-card-menu').click();await el('nmp-template').click();
  await poll(p,t=>document.querySelector('#personal-template-body').value===t,body);await el('personal-templates-close').click();
  await el('notes-home-new-btn').click();await el('note-mode-name').fill('Audit drawing.draw');await el('note-mode-private').click();await el('whiteboard-canvas').waitFor();await el('notes-home-btn').click();
  await p.locator('.nh-card').filter({hasText:'Audit drawing'}).locator('.nh-card-menu').click();assert.equal(await el('nmp-template').isVisible(),false);await el('nmp-close').click();
  for(const [width,height] of [[320,640],[390,844],[768,1024],[1440,900]]){await p.setViewportSize({width,height});await p.waitForTimeout(80);const fit=await p.evaluate(()=>({width:innerWidth,doc:document.documentElement.scrollWidth,right:document.querySelector('#notes-home-new-btn').getBoundingClientRect().right}));assert.ok(fit.doc<=fit.width+1&&fit.right<=fit.width+1,JSON.stringify(fit));}
  assert.deepEqual(errors,[]);assert.deepEqual(outside,[]);
  console.log('PASS: encrypted templates, private storage, manager CRUD, instantiate and repeat after reload, local-date daily note reuse, note-to-template and drawing guard; 320/390/768/1440 layouts; no external requests.');
  await context.close();
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
