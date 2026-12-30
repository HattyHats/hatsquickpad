// Isolated, local-only real browser test of whiteboard previews.
const { chromium } = require('playwright'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const site = path.resolve(__dirname,'..');
const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.woff2':'font/woff2'};
const server = http.createServer((req,res)=>{
    const file=path.resolve(site,'.'+new URL(req.url,'http://127.0.0.1').pathname.replace(/^\/$/,'/index.html'));
    if (!file.startsWith(site+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200,{'Content-Type':mime[path.extname(file)]||'application/octet-stream',
        'Content-Security-Policy':"connect-src 'self'; img-src 'self' data: blob:; form-action 'none'"});
    res.end(fs.readFileSync(file));
});
async function poll(p, fn, arg) { const deadline=Date.now()+12000;
    while(Date.now()<deadline){if(await p.evaluate(fn,arg))return;await p.waitForTimeout(100)}
    throw Error('Timed out '+fn.toString().slice(0,180));
}
(async()=>{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const origin='http://127.0.0.1:'+server.address().port;
    const browser=await chromium.launch({executablePath:process.env.QP_CHROMIUM||undefined,
        args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try {
        const ctx=await browser.newContext({viewport:{width:1280,height:820}});
        const outside=[], errors=[];
        await ctx.route('**/*',r=>{if(r.request().url().startsWith(origin+'/'))return r.continue();outside.push(r.request().url());return r.abort()});
        const p=await ctx.newPage(),el=id=>p.locator('#'+id);
        p.on('pageerror',e=>errors.push(e.message));
        await p.goto(origin);await el('workspace-private-badge').waitFor();
        await el('notes-home-new-btn').click();await el('note-mode-name').fill('Sketch.draw');await el('note-mode-private').click();
        const canvas=el('whiteboard-canvas');await canvas.waitFor();await p.waitForTimeout(250);
        const box=await canvas.boundingBox();
        await p.mouse.move(box.x+80,box.y+70);await p.mouse.down();await p.mouse.move(box.x+240,box.y+160,{steps:12});await p.mouse.up();
        const drawn=await canvas.evaluate(c=>c.toDataURL('image/webp',.85));
        await p.waitForTimeout(400);await el('notes-home-btn').click();
        const card=p.locator('.nh-card').filter({has:p.locator('h3',{hasText:'Sketch'})});
        const thumb=card.locator('.nh-drawing-thumbnail');
        await thumb.waitFor();
        await poll(p,()=>{const i=document.querySelector('.nh-drawing-thumbnail');return i?.complete&&i.naturalWidth>0});
        assert.equal(await thumb.getAttribute('src'),drawn);
        const nontransparent=await thumb.evaluate(i=>{
            const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;
            const g=c.getContext('2d');g.drawImage(i,0,0);const d=g.getImageData(0,0,c.width,c.height).data;
            for(let n=3;n<d.length;n+=4)if(d[n])return true;return false;
        });
        assert.ok(nontransparent);
        console.log('PASS: actual drawn pixels appear in the card as the existing local raster image.');
        if(process.env.QP_THUMB_SCREENSHOT) await p.screenshot({path:process.env.QP_THUMB_SCREENSHOT+'-desktop.png'});
        await card.locator('.nh-pin-btn').click();
        for(const [width,height] of [[1280,820],[768,1024],[390,844],[320,640]]) {
            await p.setViewportSize({width,height});await thumb.scrollIntoViewIfNeeded();await p.waitForTimeout(120);
            const bounds=await thumb.boundingBox();
            assert.ok(bounds.width>0&&bounds.height<=84&&bounds.x>=0&&bounds.x+bounds.width<=width+1);
            assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
            if(width===390 && process.env.QP_THUMB_SCREENSHOT) await p.screenshot({path:process.env.QP_THUMB_SCREENSHOT+'-phone.png'});
        }
        await p.locator('[data-layout="list"]').click();await thumb.waitFor();
        assert.ok((await thumb.boundingBox()).height<=84);
        await p.setViewportSize({width:1280,height:820});
        await p.reload();await thumb.waitFor();
        await poll(p,()=>{let i=document.querySelector('.nh-drawing-thumbnail');return i?.complete&&i.naturalWidth>0});
        assert.equal(await thumb.getAttribute('src'),drawn);
        console.log('PASS: grid/list, pinned, desktop/tablet/phone, and encrypted local reload.');
        // A screen cover removes the card image from the DOM and restores it only after unlock.
        await el('library-shield').click();await el('center-setup').click();
        await el('dialog-input').fill('synthetic screen password');await el('dialog-confirm-btn').click();
        await p.getByText('Confirm screen lock',{exact:true}).waitFor();
        await el('dialog-input').fill('synthetic screen password');await el('dialog-confirm-btn').click();
        await el('center-lock').waitFor();await el('center-lock').click();await el('screen-lock').waitFor();
        assert.equal(await thumb.count(),0);
        await el('lock-pass').fill('synthetic screen password');await el('lock-form').locator('button[type=submit]').click();
        await thumb.waitFor();
        console.log('PASS: screen lock removes card images and restores them after unlocking.');
        await card.click();await canvas.waitFor();
        assert.equal(await p.locator('.nh-drawing-thumbnail').count(),0);
        await el('notes-home-btn').click();await card.locator('.nh-card-menu').click();
        await el('nmp-lock').click();
        // Lock route opens the standard password modal; find its current visible input and confirm.
        const input=p.locator('input[type=password]:visible').first();
        await input.waitFor();await input.fill('synthetic board password');
        await input.press('Enter');
        await el('locked-tab-overlay').waitFor();
        await el('notes-home-btn').click();
        await card.waitFor();
        assert.equal(await thumb.count(),0);assert.match(await card.textContent(),/Locked note/);
        console.log('PASS: password-protected whiteboard has no thumbnail or image source.');
        // Duress uses this disposable browser profile only. Configure a synthetic PIN and decoy.
        await p.locator('[title="Security & Burn"]').click();
        await el('duress-btn').click();await el('duress-pin-input').fill('827493');
        await el('duress-content-input').fill('Synthetic decoy study notes');await el('duress-save-btn').click();
        await card.click();await el('locked-tab-pass-input').fill('827493');
        await el('locked-tab-unlock-btn').click();
        await poll(p,()=>document.querySelector('#editor').value==='Synthetic decoy study notes');
        assert.equal(await p.locator('.nh-drawing-thumbnail').count(),0);
        assert.ok(await el('notes-home').isHidden());
        console.log('PASS: isolated duress entry reaches the decoy and clears library images.');
        assert.deepEqual(outside,[]);assert.deepEqual(errors,[]);
        await ctx.close();
    } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
