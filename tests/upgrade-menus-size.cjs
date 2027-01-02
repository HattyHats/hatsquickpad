// Launch a DEMO Firestore emulator on 127.0.0.1:8680 and point QP_V168_DIR,
// QP_V170_DIR at the corresponding clean source checkouts. No production access.
const {chromium}=require('playwright'), fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const {createServer}=require('node:http');
const root=path.resolve(__dirname,'..'), relay='http://127.0.0.1:8680';
const old=process.env.QP_V168_DIR, prior=process.env.QP_V170_DIR;
if (!old || !prior) throw new Error('Set QP_V168_DIR and QP_V170_DIR');
let version=old;
const mime={'.js':'text/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.png':'image/png'};
const server=createServer((req,res)=>{
    const rel=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html';
    const local=path.resolve(version,rel);
    if(!local.startsWith(path.resolve(version)+path.sep)||!fs.existsSync(local)||!fs.statSync(local).isFile()) return res.writeHead(404).end();
    res.setHeader('content-type',mime[path.extname(local)]||'application/octet-stream');
    res.setHeader('cache-control','no-store');
    let content=fs.readFileSync(local);
    if(rel==='app.js')content=content.toString().replace('projectId: "quick-note-4133c"','projectId: "demo-quickpad"').replace('db = firebase.firestore();','db = firebase.firestore(); db.useEmulator("127.0.0.1",8680);');
    if(rel==='index.html')content=content.toString().replace("connect-src 'self'","connect-src 'self' "+relay);
    res.end(content);
});
const poll=async(p,fn,arg,ms=17000)=>{
    const end=Date.now()+ms;
    while(Date.now()<end){
        try { if(await p.evaluate(fn,arg)) return; } catch(e){if(!/Execution context|navigation/.test(String(e)))throw e;}
        await new Promise(r=>setTimeout(r,100));
    }
    console.error('Audit browser state',await p.evaluate(()=>({size:document.getElementById('note-data-size')?.outerHTML,view:document.body.className,editor:document.querySelector('#editor')?.value?.slice(0,140),head:document.querySelector('.notes-home-nav-label')?.textContent})).catch(()=>null));
    throw Error('Timed out waiting for '+String(fn).slice(0,125));
};
const regular='Legacy shared notes stay intact — 🎯\nSecond line.';
const protectedBody='Legacy protected body 📒';
const privateBody='Earlier private note on this browser 😊';
const pass='synthetic-upgrade-only-password';
function card(p,title) {return p.locator('.nh-card').filter({has:p.locator('.nh-card-title').getByText(title,{exact:true})});}
async function editorValue(p,text) {
    await poll(p,t=>document.querySelector('#editor')?.value===t,text);
}
async function saved(p) {
    await poll(p,()=>document.querySelector('#hud-save-text')?.textContent==='Synced');
}
async function openNotes(p) { if(!await p.locator('#notes-home').isVisible()) await p.locator('#notes-home-btn').click(); }
async function openCard(p,title) {
    await openNotes(p);
    await card(p,title).click();
    await p.locator('#notes-home').waitFor({state:'hidden'});
}
async function updateWorker(p) {
    await p.evaluate(async()=>{const reg=await navigator.serviceWorker.getRegistration();await reg?.update();});
    await p.reload({waitUntil:'domcontentloaded'});
    await poll(p,()=>!!document.getElementById('note-data-size'));
    await poll(p,async()=>{
        const names=await caches.keys();
        return names.includes('quickpad-v197') && !names.includes('quickpad-v196') && !names.includes('quickpad-v195') && !names.includes('quickpad-v194') && !names.includes('quickpad-v193') && !names.includes('quickpad-v192') && !names.includes('quickpad-v191') && !names.includes('quickpad-v190') && !names.includes('quickpad-v189') && !names.includes('quickpad-v188') && !names.includes('quickpad-v187') && !names.includes('quickpad-v186') && !names.includes('quickpad-v185') && !names.includes('quickpad-v184') && !names.includes('quickpad-v183') && !names.includes('quickpad-v182') && !names.includes('quickpad-v181') && !names.includes('quickpad-v180') && !names.includes('quickpad-v179') && !names.includes('quickpad-v178') && !names.includes('quickpad-v177') && !names.includes('quickpad-v176') && !names.includes('quickpad-v175') && !names.includes('quickpad-v174') && !names.includes('quickpad-v173') && !names.includes('quickpad-v172') && !names.includes('quickpad-v171') && !names.includes('quickpad-v168') && !names.includes('quickpad-v170') && !!navigator.serviceWorker.controller;
    });
    // The old controller can trigger its own safe reload while this page
    // is booting. Observe the settled new entry point before clicking.
    await p.waitForTimeout(1200);
    await p.locator('#notes-home').waitFor();
}
(async()=>{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    const browser=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try{
        const errors=[];
        async function newContext(w=1280, allowRelay=true) {
            const ctx=await browser.newContext({viewport:{width:w,height:820}});
            const hits=[];
            await ctx.route('**/*',r=>{
                const u=r.request().url();
                if(u.startsWith(origin+'/'))return r.continue();
                hits.push(u);
                if(allowRelay && u.startsWith(relay+'/'))return r.continue();
                return r.abort();
            });
            const p=await ctx.newPage();
            p.setDefaultTimeout(14000);
            p.on('pageerror',e=>errors.push(String(e)));
            return {ctx,p,hits};
        }
        const {ctx,p}=await newContext();
        const link=origin+'/#Legacy171001_AuthTestForExistingNote123456';
        await p.goto(link);
        await poll(p,()=>navigator.serviceWorker.controller!==null);
        await openNotes(p);
        async function oldNew(name){
            await p.locator('#notes-home-new-btn').click();
            await p.locator('#dialog-input').fill(name);
            await p.locator('#dialog-confirm-btn').click();
            await poll(p,n=>document.querySelector('.notes-home-nav-label')?.textContent===n,name.replace(/\.txt$/,''));
        }
        await oldNew('Legacy regular.txt');
        await p.locator('#editor').fill(regular);
        await saved(p);
        const regularId=await p.evaluate(()=>localStorage.getItem('quickpad_active_tab_Legacy171001'));
        await openNotes(p);
        await oldNew('Legacy locked.txt');
        await p.locator('#editor').fill(protectedBody);
        await saved(p);
        const lockedId=await p.evaluate(()=>localStorage.getItem('quickpad_active_tab_Legacy171001'));
        await openNotes(p);
        await card(p,'Legacy locked').locator('.nh-card-menu').click();
        await p.locator('#nmp-lock').click();
        await p.locator('#dialog-input').fill(pass);
        await p.locator('#dialog-confirm-btn').click();
        await p.locator('#locked-tab-overlay').waitFor();
        await saved(p);
        await openNotes(p);
        console.log('PASS: public v168 fixture created and synced two notes, including a protected note.');

        // An existing device-only workspace from the previous private preview.
        version=prior;
        const savedPrivate=await newContext(390,false);
        const q=savedPrivate.p;
        await q.goto(origin+'/');
        await poll(q,()=>navigator.serviceWorker.controller!==null);
        await q.locator('#notes-home-new-btn').click();
        await q.locator('#note-mode-name').fill('Old device note.txt');
        await q.locator('#note-mode-private').click();
        await poll(q,()=>document.querySelector('.notes-home-nav-label')?.textContent==='Old device note');
        await q.locator('#editor').fill(privateBody);
        await poll(q,()=>document.querySelector('#hud-save-text')?.textContent==='Saved on this device');
        const priorHash=new URL(q.url()).hash;
        assert.match(priorHash,/^#local\./);

        version=root;
        await updateWorker(p);
        await openNotes(p);
        assert.equal(await card(p,'Legacy regular').getAttribute('data-tid'),regularId);
        assert.equal(await card(p,'Legacy locked').getAttribute('data-tid'),lockedId);
        assert.equal(await card(p,'Legacy locked').locator('.note-data-size').count(),0);
        await openCard(p,'Legacy regular');
        await editorValue(p,regular);
        await poll(p, t=>document.getElementById('note-data-size').dataset.bytes===String(new Blob([t]).size),regular);
        await openCard(p,'Legacy locked');
        await p.locator('#locked-tab-overlay').waitFor();
        assert.ok(await p.locator('#note-data-size').isHidden());
        await p.locator('#locked-tab-pass-input').fill(pass);
        await p.locator('#locked-tab-unlock-btn').click();
        await editorValue(p,protectedBody);

        // Open the old shared link on a truly fresh browser context after update.
        const guest=await newContext();
        await guest.p.goto(link);
        await openCard(guest.p,'Legacy regular');
        await editorValue(guest.p,regular);
        await guest.ctx.close();
        console.log('PASS: v168 notes kept their IDs and exact content, prior lock password and same cloud edit link after v191.');

        await updateWorker(q);
        assert.equal(new URL(q.url()).hash,priorHash);
        await openCard(q,'Old device note');
        await editorValue(q,privateBody);
        assert.deepEqual(savedPrivate.hits,[]);
        console.log('PASS: old device-only note reopened unchanged without any relay traffic.');

        // Test each menu by hovering, clicking, moving away and dismissing.
        await openCard(p,'Legacy regular');
        for(const label of ['File Actions','Edit & Formatting Options','View Options','Security & Burn','Settings & Themes','Live Collaboration & Developer Tools']){
            const g=p.locator('.dropdown-group[title="'+label+'"]');
            const control=label==='Live Collaboration & Developer Tools'?g.locator('button').first():g;
            const id=await control.getAttribute('aria-controls');
            const menu=p.locator('#'+id);
            await control.hover();
            assert.equal(await control.getAttribute('aria-expanded'),'false',label);
            assert.ok(!await menu.evaluate(e=>e.classList.contains('show')),label);
            await control.click();
            assert.equal(await control.getAttribute('aria-expanded'),'true',label);
            await p.mouse.move(4,4);
            await p.waitForTimeout(220);
            assert.ok(await menu.evaluate(e=>e.classList.contains('show')),label);
            await p.keyboard.press('Escape');
            assert.equal(await control.getAttribute('aria-expanded'),'false',label);
            await control.focus();
            await p.keyboard.press('Enter');
            assert.equal(await control.getAttribute('aria-expanded'),'true',label);
            await p.keyboard.press('Escape');
        }
        await q.setViewportSize({width:320,height:570});
        const size=q.locator('#note-data-size');
        const box=await size.boundingBox();
        assert.ok(box && box.x>=0 && box.x+box.width<=320,JSON.stringify(box));
        await q.locator('#editor').fill('é😊');
        await poll(q,()=>document.getElementById('note-data-size')?.textContent==='6 B');
        assert.equal(await size.textContent(),'6 B');
        console.log('PASS: all six menus click/keyboard only; compact UTF-8 count fits on a 320px phone.');
        assert.deepEqual(errors,[]);
        await ctx.close();
        await savedPrivate.ctx.close();
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
