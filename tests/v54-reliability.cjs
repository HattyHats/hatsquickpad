// Local-only browser integration tests for v5.4. Never connect to production.
const { chromium } = require('playwright'), fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), http = require('node:http');
const root = path.resolve(__dirname,'..');
let nextWorker = false;
const mime = {'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.woff2':'font/woff2'};
const server = http.createServer((req,res)=>{
  const rel = new URL(req.url,'http://localhost').pathname.slice(1) || 'index.html';
  const f = path.resolve(root, rel);
  if (!f.startsWith(root+path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return res.writeHead(404).end();
  res.writeHead(200, {'Content-Type':mime[path.extname(f)]||'application/octet-stream','Cache-Control':'no-store'});
  let data=fs.readFileSync(f);
  if(rel==='sw.js'&&nextWorker)data=data.toString().replace('quickpad-v190','quickpad-v191');
  res.end(data);
});
const poll = async (p, fn, arg, ms=25000) => {
  const until=Date.now()+ms;
  while(Date.now()<until){try{if(await p.evaluate(fn,arg))return;}catch(e){if(!/navigation|context/i.test(String(e)))throw e;} await p.waitForTimeout(100);}
  throw Error('Timeout: '+String(fn).slice(0,160));
};
const localBodies=()=>{const [id,key]=location.hash.slice(1).split('_'),v=localStorage.getItem('quickpad_cached_tabs_'+id);if(!v)return [];
  const opened=window.QPCrypto.openWorkspaceLayers(v.slice('QP_LC_ENC1:'.length),key,'vault|'+id,4);
  return Object.values(JSON.parse(opened)).map(n=>({name:n.name,length:n.content.length,body:n.content}));};
async function getBodies(p){return p.evaluate(localBodies)}
function fixturePdf(){
 const stream='BT /F1 14 Tf 72 720 Td (Private PDF audit fixture) Tj ET';
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream'];
 let pdf='%PDF-1.4\n', offsets=[0];objects.forEach((o,i)=>{offsets.push(Buffer.byteLength(pdf));pdf+=(i+1)+' 0 obj\n'+o+'\nendobj\n'}); const x=Buffer.byteLength(pdf);
 pdf+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+x+'\n%%EOF\n';
 return Buffer.from(pdf);
}
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const b=await chromium.launch({channel:process.env.QP_BROWSER||undefined,executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 try{
  const outside=[], errors=[];
  async function fresh(viewport={width:1280,height:820}){
   const c=await b.newContext({viewport,acceptDownloads:true});
   await c.route('**/*',r=>{if(r.request().url().startsWith(origin+'/'))return r.continue();outside.push(r.request().url());return r.abort()});
   await c.addInitScript(()=>{const s=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(window.__qpFailStorage&&k.startsWith('quickpad_cached_tabs_'))throw new DOMException('Fixture quota','QuotaExceededError');return s.call(this,k,v)}});
   const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(origin);await p.locator('#workspace-private-badge').waitFor();await p.locator('.nh-card').first().click();await poll(p,()=>!!navigator.serviceWorker.controller); return {c,p};
  }
  let {c,p}=await fresh();
  const el=id=>p.locator('#'+id),upload=(name,body,mimeType='text/plain')=>el('file-import-input').setInputFiles({name,buffer:Buffer.isBuffer(body)?body:Buffer.from(body),mimeType});
  const a=('A private audit line.\n').repeat(19500),d=('Second local note.\n').repeat(28000);
  assert.ok(a.length+d.length>800000 && d.length>512000);
  await upload('private-a.txt',a);await poll(p,()=>document.querySelector('#editor').value.length>400000);
  await upload('private-b.txt',d);await poll(p,()=>document.querySelector('#editor').value.length>512000);
  let notes=await getBodies(p);assert.ok(notes.some(n=>n.body===a));assert.ok(notes.some(n=>n.body===d));
  // Quota failure must preserve the entire previous checkpoint.
  await p.evaluate(()=>window.__qpFailStorage=true);
  await upload('should-not-import.txt','synthetic rejected');
  await p.getByText('Not enough available device storage to safely import this file.',{exact:false}).waitFor();
  assert.deepEqual(await getBodies(p),notes);
  await p.evaluate(()=>window.__qpFailStorage=false);
  console.log('PASS: >800 KB combined private notes imported; quota failure retains both originals.');
  const dl=p.waitForEvent('download');await el('export-json-btn').evaluate(b=>b.click());await el('dialog-confirm-btn').click();
  const raw=fs.readFileSync(await (await dl).path());const parsed=JSON.parse(raw);assert.ok(Object.values(parsed.tabs).some(t=>t.content===d));assert.ok(Object.values(parsed.tabs).some(t=>t.content===a));
  await c.close(); ({c,p}=await fresh());
  await el('restore-backup-input').setInputFiles({name:'audit-backup.json',buffer:raw,mimeType:'application/json'});
  await el('restore-backup-dialog').waitFor();
  assert.equal(await el('restore-backup-list').locator('input:disabled').count(),0);
  await el('restore-backup-all').check();await el('restore-backup-copies').click();
  await p.getByText(/Imported 2 copies/).waitFor();
  await poll(p,()=>document.querySelector('#hud-save-text').textContent==='Saved on this device');
  notes=await getBodies(p);assert.ok(notes.some(n=>n.body===a));assert.ok(notes.some(n=>n.body===d));
  console.log('PASS: exported large private note backup restored byte-for-byte in an independent local profile.');
  await upload('private-audit.png',fs.readFileSync(path.join(root,'icon-192.png')),'image/png');
  await poll(p,()=>document.querySelector('#editor').value.includes('data:image/jpeg'));
  await poll(p,()=>document.querySelector('#hud-save-text').textContent==='Saved on this device');
  assert.ok((await getBodies(p)).some(n=>n.body.includes('data:image/jpeg')));
  console.log('PASS: image attachment works in a private workspace beyond the cloud sync size budget.');
  await c.close();
  ({c,p}=await fresh({width:390,height:844}));
  await upload('audit.pdf',fixturePdf(),'application/pdf');
  await poll(p,()=>document.querySelector('#editor').value.includes('Private PDF audit fixture'));
  assert.ok(await p.evaluate(()=>DOMPurify.version!=='3.1.5'));
  console.log('PASS: benign PDF import and new pinned Markdown sanitizer load.');
  await c.close();({c,p}=await fresh({width:390,height:844}));
  await el('editor').fill('Unsaved update test');
  await p.evaluate(()=>window.__qpFailStorage=true);
  await el('editor').fill('Must not reload before save');
  await poll(p,()=>document.querySelector('#hud-save-text').textContent.includes('Not saved'));
  nextWorker=true;await p.evaluate(async()=>{const r=await navigator.serviceWorker.getRegistration();await r.update();});
  await el('qp-update-notice').waitFor();
  await el('qp-update-notice').getByRole('button',{name:'Update now'}).click();
  assert.equal(await el('editor').inputValue(),'Must not reload before save');
  assert.match(await el('qp-update-notice').textContent(),/save and close dialogs/);
  await p.evaluate(()=>window.__qpFailStorage=false);
  await el('editor').fill('Durable update test');
  await poll(p,()=>document.querySelector('#hud-save-text').textContent==='Saved on this device');
  await Promise.all([p.waitForNavigation(),el('qp-update-notice').getByRole('button',{name:'Update now'}).click()]);
  await p.locator('.nh-card').first().click();await poll(p,()=>document.querySelector('#editor').value==='Durable update test');
  console.log('PASS: actual service worker update prompts, refuses an unsaved reload and restores saved text on Update now.');
  assert.deepEqual(errors,[]);assert.deepEqual(outside,[]);await c.close();
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
