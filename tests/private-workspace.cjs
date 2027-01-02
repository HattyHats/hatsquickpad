// Loopback only. All non-local browser traffic is blocked. No real user data.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const root = path.resolve(__dirname, '..');
const mime = {'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.json':'application/json','.woff2':'font/woff2'};
const emulator = process.env.QP_EMULATOR === '1' ? 'http://127.0.0.1:8680' : '';
const example = 'Device-only note with Unicode 🎯';
const quotaKey = 'quickpad_cached_tabs_local.QpQuota12345';

const server = createServer((req,res) => {
    const target = new URL(req.url,'http://localhost').pathname.slice(1) || 'index.html';
    const local = path.join(root,target);
    if (!local.startsWith(root + path.sep) || !fs.existsSync(local) || !fs.statSync(local).isFile()) return res.writeHead(404).end();
    res.setHeader('Content-Type', mime[path.extname(local)] || 'application/octet-stream');
    if (target==='app.js') {
        const source=fs.readFileSync(local,'utf8');
        // Use a loopback demo project only; without emulator, just count view initialization.
        const code=source.replace('projectId: "quick-note-4133c"', 'projectId: "demo-quickpad"')
            .replace('db = firebase.firestore();', 'window.__testDbInstances = (window.__testDbInstances || 0) + 1; ' +
                (emulator?'db = firebase.firestore(); db.useEmulator("127.0.0.1",8680);':'db = null;')).replace('const transferDb = transferApp.firestore();',emulator?'const transferDb = transferApp.firestore(); transferDb.useEmulator("127.0.0.1",8680);':'throw new Error("No test relay available");');
        return res.end(code);
    }
    if (target==='index.html'&&emulator)
        return res.end(fs.readFileSync(local,'utf8').replace("connect-src 'self'","connect-src 'self' "+emulator));
    res.end(fs.readFileSync(local));
});

async function poll(page, fn, arg) {
    const end = Date.now()+10000;
    while (Date.now()<end) {
        if (await page.evaluate(fn,arg)) return;
        await page.waitForTimeout(80);
    }
    throw Error('Timed out: '+String(fn).slice(0,145));
}

(async()=>{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    const browser=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try {
        const ctx=await browser.newContext({viewport:{width:375,height:760},hasTouch:true});
        const outside=[];
        await ctx.route('**/*',r=>{
            if (r.request().url().startsWith(origin+'/') || (emulator && r.request().url().startsWith(emulator+'/'))) return r.continue();
            outside.push(new URL(r.request().url()).origin); return r.abort();
        });
        await ctx.addInitScript(quotaKey=>{
            const original=Storage.prototype.setItem;
            Storage.prototype.setItem=function(k,v) {
                if (k===quotaKey&&window.__testFailQuota) throw new DOMException('Synthetic quota','QuotaExceededError');
                return original.call(this,k,v);
            };
        },quotaKey);
        let page=await ctx.newPage(); const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        const el=id=>page.locator('#'+id);
        const open=async()=>{await page.locator('.nh-card').first().click();await page.locator('#editor:not(.cipher-decrypting)').waitFor();};
        await page.goto(origin+'/');
        await el('workspace-private-badge').waitFor();
        assert.match(page.url(),/#local\.[a-z0-9]{12}_[a-z0-9]{28}$/i);
        await open();
        await el('editor').fill(example);
        const privateLink=page.url();
        const keyA='quickpad_cached_tabs_'+new URL(privateLink).hash.slice(1).split('_')[0];
        await poll(page,key=>localStorage.getItem(key)?.startsWith('QP_LC_ENC1:'),keyA);
        const saved=await page.evaluate(key=>localStorage.getItem(key),keyA);
        assert.ok(!saved.includes(example));
        await page.reload();
        await open();
        assert.equal(await el('editor').inputValue(),example);
        assert.equal(await page.evaluate(()=>window.__testDbInstances||0),0);
        await el('new-btn').evaluate(btn=>btn.click());
        await el('workspace-mode-dialog').waitFor();
        assert.ok(await el('workspace-new-private').isVisible());
        assert.ok(await el('workspace-new-synced').isVisible());
        await el('workspace-mode-dialog').locator('form button').click();
        await el('share-btn').click();
        await el('workspace-private-dialog').waitFor();
        assert.equal(await page.evaluate(()=>window.__testDbInstances||0),0);
        await el('workspace-private-dialog').locator('form button').click();
        assert.deepEqual(outside,[]);
        console.log('PASS: phone creates, saves and reloads private workspace without starting Firestore or requesting an external origin.');

        await page.close();
        page=await ctx.newPage();
        page.on('pageerror',e=>errors.push(e.message));
        await page.goto(origin+'/#local.QpQuota12345_abcdefghijklmnopqrstuv012345');
        await open();
        const cachedAtQuotaStart=await page.evaluate(key=>localStorage.getItem(key),keyA);
        assert.ok(cachedAtQuotaStart);
        await page.evaluate(()=>window.__testFailQuota=true);
        await el('editor').fill('Unsaved second workspace');
        await poll(page,()=>document.querySelector('#hud-save-text').textContent.includes('Not saved'));
        assert.equal(await page.evaluate(key=>localStorage.getItem(key),keyA),cachedAtQuotaStart);
        await el('new-btn').evaluate(btn=>btn.click());
        await el('workspace-new-private').click();
        await page.getByText(/Your latest changes are not saved/).waitFor();
        assert.equal(await el('editor').inputValue(),'Unsaved second workspace');
        // Turning off the injected quota failure should allow the next edit to save.
        await el('workspace-mode-dialog').locator('form button').click();
        await page.evaluate(()=>window.__testFailQuota=false);
        await el('editor').fill('Second workspace now saved');
        await poll(page,key=>localStorage.getItem(key)?.startsWith('QP_LC_ENC1:'),quotaKey);
        assert.equal(await page.evaluate(key=>localStorage.getItem(key),keyA),cachedAtQuotaStart);
        console.log('PASS: quota failure preserves another workspace, reports not saved, and blocks dropping unsaved edits on workspace switch.');
        await page.close();
        page=await ctx.newPage();
        page.on('pageerror',e=>errors.push(e.message));
        await page.goto(privateLink);
        await open();
        assert.equal(await el('editor').inputValue(),example);
        await el('share-btn').click();
        await el('workspace-sync-one-note').click();
        if(emulator){
        await poll(page,()=>!location.hash.startsWith('#local.') && window.__testDbInstances===1);
        await poll(page,()=>document.querySelector('#editor')?.value==='Device-only note with Unicode 🎯');
        assert.equal(await el('editor').inputValue(),example);
        assert.ok(await page.evaluate(({key,hash})=>{const [prefix,secret]=hash.split('_');const raw=localStorage.getItem(key);return raw?.startsWith('QP_LC_ENC1:') && Object.keys(JSON.parse(QPCrypto.openWorkspaceLayers(raw.slice('QP_LC_ENC1:'.length),secret,'vault|'+prefix,4))).length===0;},{key:keyA,hash:new URL(privateLink).hash.slice(1)}));
            await poll(page,()=>document.querySelector('#hud-save-text').textContent==='Synced');
            const remote=await browser.newContext();
            await remote.route('**/*', r=>r.request().url().startsWith(origin+'/')||r.request().url().startsWith(emulator+'/')?r.continue():r.abort());
            const joined=await remote.newPage();
            await joined.goto(page.url());
            await joined.locator('.nh-card').first().click();
            try {
                await poll(joined, text=>document.querySelector('#editor')?.value===text,example);
            } catch (error) {
                console.error('Second browser observed', await joined.evaluate(() => ({
                    status: document.querySelector('#hud-save-text')?.textContent,
                    editor: document.querySelector('#editor')?.value,
                    cards: [...document.querySelectorAll('.nh-card')].map(c=>c.textContent.slice(0,140))
                })));
                throw error;
            }
            await page.locator('#notes-home-btn').click();
            await joined.locator('#notes-home-btn').click();
            await page.locator('.nh-card').first().locator('.nh-card-menu').click();
            await page.locator('#nmp-label-input').fill('__proto__');
            await page.locator('#nmp-label-add').click();
            await page.locator('#nmp-close').click();
            await poll(joined,()=>document.querySelector('.nh-card')?.textContent.includes('#__proto__'));
            await joined.locator('.nh-card').first().locator('.nh-card-menu').click();
            await joined.locator('[data-nmp-key="label:__proto__"]').click();
            await joined.locator('#nmp-close').click();
            await poll(page,()=>!document.querySelector('.nh-card')?.textContent.includes('#__proto__'));
            await remote.close();
            console.log('PASS: independent browser received the correct note and special label add/removal through encrypted sync on local Firestore.');
        } else {
            await poll(page,()=>document.querySelector('#toast-container')?.textContent.includes('No test relay available'));
            assert.equal(page.url(),privateLink);assert.equal(await el('editor').inputValue(),example);
        }
        assert.deepEqual(errors,[]);
        console.log('PASS: explicit sync opt-in moves only after confirmation; unavailable relay keeps the local note.');
        await ctx.close();
    } finally { await browser.close(); }
})().catch(e=>{ console.error(e); process.exitCode=1; }).finally(()=>server.close());
