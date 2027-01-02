// A real browser, local demo Firestore only. No interactions with production.
const { chromium } = require('playwright'), assert = require('node:assert/strict');
const { readFileSync, existsSync, statSync } = require('node:fs');
const { createServer } = require('node:http');
const path = require('node:path');
const root = path.resolve(__dirname,'..'), emulator = 'http://127.0.0.1:8680';
const files={'.js':'text/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.png':'image/png'};
const srv=createServer((req,res)=>{
  const target=path.resolve(root, '.'+new URL(req.url,'http://localhost').pathname.replace(/^\/$/,'/index.html'));
  if(!target.startsWith(root+path.sep)||!existsSync(target)||!statSync(target).isFile()) return res.writeHead(404).end();
  res.setHeader('Content-Type',files[path.extname(target)]||'application/octet-stream');
  let bytes=readFileSync(target);
  if(target.endsWith('/app.js')||target.endsWith('\\app.js')) bytes=bytes.toString().replace('projectId: "quick-note-4133c"','projectId: "demo-quickpad"').replace('db = firebase.firestore();','db = firebase.firestore(); db.useEmulator("127.0.0.1",8680);').replace('const transferDb = transferApp.firestore();','const transferDb = transferApp.firestore(); transferDb.useEmulator("127.0.0.1",8680);');
  if(path.basename(target)==='index.html') bytes=bytes.toString().replace("connect-src 'self'","connect-src 'self' "+emulator);
  res.end(bytes);
});
async function poll(p,fn,arg,ms=17000){
  const limit=Date.now()+ms;
  while(Date.now()<limit){
    try{if(await p.evaluate(fn,arg))return}catch(e){if(!/Execution context|navigation/.test(String(e)))throw e}
    await new Promise(r=>setTimeout(r,100));
  }
  console.error('Browser state',await p.evaluate(()=>({ editor:document.querySelector('#editor')?.value,active:document.querySelector('.notes-home-nav-label')?.textContent, status:document.querySelector('#hud-save-text')?.textContent, cards:Array.from(document.querySelectorAll('.nh-card')).map(x=>x.textContent.slice(0,170)) })).catch(()=>null));
  throw new Error('Waited for '+String(fn).slice(0,155));
}
(async()=>{
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+srv.address().port;
  const b=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{
    const ctx=await b.newContext({viewport:{width:390,height:740},hasTouch:true});
    const requests=[];
    await ctx.route('**/*',r=>{
      const url=r.request().url();
      if(url.startsWith(origin+'/'))return r.continue();
      if(url.startsWith(emulator+'/')){requests.push(url); return r.continue();}
      return r.abort();
    });
    const p=await ctx.newPage(),errors=[]; p.setDefaultTimeout(12000);
    p.on('pageerror',e=>errors.push(e.message));
    const el=id=>p.locator('#'+id);
    const noteMenu=async(title)=>{
      await el('notes-home-btn').click();
      const card=p.locator('.nh-card[data-tid]').filter({hasText:title});
      await card.locator('.nh-card-menu').click();
    };
    async function create(name,mode) {
      await el('notes-home-new-btn').click();
      await el('note-mode-dialog').waitFor();
      await el('note-mode-name').fill(name);
      await el('note-mode-'+mode).click();
    }
    await p.goto(origin+'/');
    await create('Private sibling.txt','private');
    const source=p.url();
    await el('editor').fill('This sibling must stay private');
    await el('notes-home-btn').click();
    await create('Only this note.md','private');
    await el('editor').fill('The one note that should sync');
    // Test the actual Edit menu at a narrow mobile and then desktop viewport.
    for(const [w,h] of [[390,740],[1280,810],[320,570]]) {
      await p.setViewportSize({width:w,height:h});
      let edit=p.locator('[title="Edit & Formatting Options"]');
      await edit.scrollIntoViewIfNeeded();
      await p.waitForTimeout(150);
      // A closing menu remains CSS-visible briefly during its exit animation.
      // Check the actual open state, not transient visibility.
      if (!await edit.evaluate(node=>node.classList.contains('active'))) await edit.locator('.btn-icon').click();
      await p.waitForTimeout(230);
      const [minus,plus]=await Promise.all([el('font-dec-btn').boundingBox(),el('font-inc-btn').boundingBox()]);
      assert.ok(minus&&plus&&Math.abs(minus.y-plus.y)<2&&plus.x-minus.x-minus.width<12 && minus.x>=0 && plus.x+plus.width<=w,JSON.stringify({w,minus,plus}));
      const before=parseInt(await el('font-size-label').textContent());
      await el('font-inc-btn').click();
      assert.equal(parseInt(await el('font-size-label').textContent()),before+2);
      await el('font-dec-btn').click();
      assert.equal(parseInt(await el('font-size-label').textContent()),before);
      await edit.locator('.btn-icon').click();
    }
    console.log('PASS: font controls visibly adjacent and working at 320, 390 and 1280 px');
    assert.equal(requests.length,0);
    await p.setViewportSize({width:1280,height:810});
    await noteMenu('Only this note');
    assert.equal(await el('editor').inputValue(),'The one note that should sync');
    await el('nmp-storage').click();
    await el('workspace-sync-one-note').click();
    await poll(p,()=>location.hash.length>5&&!location.hash.startsWith('#local.'));
    await poll(p,()=>document.querySelector('#hud-save-text')?.textContent==='Synced');
    assert.ok(requests.length>0);
    await poll(p,()=>document.querySelector('#editor')?.value==='The one note that should sync');
    const synced=p.url();
    const other=await b.newContext();
    await other.route('**/*',r=>r.request().url().startsWith(origin+'/')||r.request().url().startsWith(emulator+'/')?r.continue():r.abort());
    const joined=await other.newPage();
    await joined.goto(synced);
    await poll(joined,()=>!!document.querySelector('.nh-card'));
    await joined.locator('.nh-card').first().click();
    await poll(joined,()=>document.querySelector('#editor')?.value==='The one note that should sync');
    await joined.locator('#notes-home-btn').click();
    assert.equal(await joined.locator('.nh-card').count(),1);
    assert.equal(await joined.getByText('Private sibling',{exact:true}).count(),0);
    await other.close();
    console.log('PASS: one-note sync, second browser read, and private sibling excluded');
    await el('notes-home-btn').click();
    await create('My new local note.txt','private');
    await poll(p,()=>location.hash.startsWith('#local.') && !document.querySelector('#workspace-private-badge')?.hidden && document.querySelector('.notes-home-nav-label')?.textContent==='My new local note');
    await p.locator('#editor:not(.cipher-decrypting)').waitFor();
    await el('editor').fill('A new private workspace note');
    const newPrivate=p.url();
    await poll(p,()=>{const [token,key]=location.hash.slice(1).split('_');const sealed=localStorage.getItem('quickpad_cached_tabs_'+token);if(!sealed)return false;const decoded=QPCrypto.openWorkspaceLayers(sealed.slice('QP_LC_ENC1:'.length),key,'vault|'+token,4);return !!decoded&&Object.values(JSON.parse(decoded)).some(n=>n.content==='A new private workspace note');});
    const after=requests.length;
    await p.waitForTimeout(1000);
    assert.equal(requests.length,after);
    await el('notes-home-btn').click();
    await el('workspace-back-btn').waitFor();
    await el('workspace-back-btn').click();
    await poll(p,()=>!location.hash.startsWith('#local.'));
    await el('notes-home-new-btn').waitFor();
    assert.equal(p.url(),synced);
    await p.locator('.nh-card[data-tid]').filter({hasText:'Only this note'}).waitFor();
    await el('workspace-switcher').click();
    await el('workspace-switch-list').locator('button').filter({hasText:'Previous workspace'}).waitFor();
    assert.ok((await el('workspace-switch-list').locator('button').count()) >= 3);
    await el('workspace-switch-list').locator('button').filter({hasText:'Previous workspace'}).click();
    await poll(p,()=>location.hash.startsWith('#local.'));
    assert.equal(p.url(),newPrivate);
    await p.locator('.nh-card[data-tid]').filter({hasText:'My new local note'}).click();
    await poll(p,()=>document.querySelector('#editor')?.value==='A new private workspace note');
    await el('notes-home-btn').click();
    const directory=await p.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('quickpad_workspace_link_')).map(k=>JSON.parse(localStorage.getItem(k)).enc));
    assert.ok(directory.length>=3 && directory.every(v=>v.startsWith('qpv1:')));
    // Open a new tab with no previous-workspace session key. The directory
    // remains available independently of session history.
    const fresh=await ctx.newPage();
    await fresh.goto(newPrivate);
    await fresh.locator('#workspace-switcher').click();
    const sourceId=new URL(source).hash.slice(1).split('_')[0].slice(-6);
    const original=fresh.locator('#workspace-switch-list button').filter({hasText:sourceId});
    await original.waitFor();await original.click();
    await poll(fresh,()=>location.hash.startsWith('#local.'));
    await fresh.waitForURL(source);
    await fresh.locator('.nh-card[data-tid]').filter({hasText:'Private sibling'}).waitFor();
    await fresh.close();
    await el('workspace-switcher').click();
    await el('workspace-switch-list').locator('button').filter({hasText:sourceId}).click();
    await p.waitForURL(source);
    await p.locator('.nh-card[data-tid]').filter({hasText:'Private sibling'}).waitFor();
    assert.equal(await p.locator('.nh-card[data-tid]').filter({hasText:'Only this note'}).count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS: per-note local choice in synced workspace never relays it; previous workspace retained; synced note no longer duplicated locally');
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>srv.close());
