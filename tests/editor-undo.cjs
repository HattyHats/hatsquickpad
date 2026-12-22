// Run from the project root with node tests/local-browser.cjs.
// No live backend. Block external requests and shut down the server mid-test.
const {chromium}=require('playwright'), fs=require('node:fs'), assert=require('node:assert/strict');
process.chdir(require('node:path').resolve(__dirname, '..'));
const server=require('node:http').createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(1)||'index.html';
    if(!/^(?:vendor\/[\w./-]+|[\w.-]+)$/.test(path)||path.includes('..')||!fs.existsSync(path)||!fs.statSync(path).isFile())return res.writeHead(404).end();
    res.setHeader('Content-Type',({html:'text/html', css:'text/css', js:'application/javascript', json:'application/json', png:'image/png', woff2:'font/woff2'})[path.split('.').pop()]||'application/octet-stream');
    res.end(fs.readFileSync(path));
});
(async() => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const origin = 'http://127.0.0.1:'+server.address().port;
    const browser = await chromium.launch({args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'], executablePath:process.env.QP_CHROMIUM||process.env.CHROMIUM_PATH||undefined, channel:process.env.QP_BROWSER||undefined});
    try {
        await exerciseQuickPad(browser, origin);
    } finally {
        await browser.close();
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => { if (server.listening) server.close(); });

async function exerciseQuickPad(browser, origin) {
    const ctx = await browser.newContext({viewport:{width:1366, height:850}});
    await ctx.route('**/*', r => r.request().url().startsWith(origin+'/')?r.continue():r.abort());
    const p = await ctx.newPage(), errors=[];
    p.on('pageerror', e => {console.error(e);errors.push(e.message)});
    p.setDefaultTimeout(12000);
    const el = id => p.locator('#'+id), click=id => el(id).evaluate(b => b.click()), wait=ms => p.waitForTimeout(ms);
    // The page CSP forbids eval, which blocks Playwright's waitForFunction.
    // Poll with page.evaluate instead so the check stays real under the CSP.
    const pollOn = async (page, fn, timeout = 30000, arg) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            if (await page.evaluate(fn, arg)) return true;
            await wait(100);
        }
        throw new Error('Timed out waiting for: ' + fn.toString().slice(0, 120));
    };
    const poll = (fn, timeout, arg) => pollOn(p, fn, timeout, arg);
    // Stop the real Firestore listener. In this offline test its local cache can emit
    // late snapshots from queued writes, and those snapshots would clobber the mocked
    // share state. The dialogs under test are driven by the per-test stand-ins below.
    const noSnapshotHook = `(() => {
        if (typeof firebase === 'undefined' || !firebase.firestore) return;
        const realFirestore = firebase.firestore;
        const wrapped = function () {
            const db = realFirestore.apply(this, arguments);
            try {
                const docProto = Object.getPrototypeOf(db.collection('workspaces').doc('unused'));
                if (docProto && typeof docProto.onSnapshot === 'function' && !docProto.__qpTestNoSnap) {
                    docProto.onSnapshot = function () { return function () {}; };
                    docProto.__qpTestNoSnap = true;
                }
                const colProto = Object.getPrototypeOf(db.collection('unused'));
                if (colProto && typeof colProto.onSnapshot === 'function' && !colProto.__qpTestNoSnap) {
                    colProto.onSnapshot = function () { return function () {}; };
                    colProto.__qpTestNoSnap = true;
                }
            } catch (e) {}
            return db;
        };
        Object.assign(wrapped, realFirestore);
        firebase.firestore = wrapped;
    })();`;
    await p.route('**/app.js*', route => route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: noSnapshotHook + '\n' + fs.readFileSync('app.js', 'utf8')
    }));
    await p.goto(origin+'/#testworkspace12345_abcxyz12345678901234567890');
    await poll(() => navigator.serviceWorker.controller !== null);
    await poll(async () => {
        const libraries = ['mammoth.browser', 'pdf', 'mermaid'];
        const cached = await Promise.all(libraries.map(name => caches.match('./vendor/' + name + '.min.js')));
        return cached.every(Boolean);
    });
    await p.locator('.nh-card').first().click();

    const ed = el('editor');
    async function editHistory(action) {
        const trigger = p.locator('.dropdown-group[title="Edit & Formatting Options"]');
        await trigger.scrollIntoViewIfNeeded();
        if (await trigger.getAttribute('aria-expanded') === 'false') {
            await p.waitForTimeout(100);
            await trigger.click();
        }
        const button = el('qp-edit-' + action);
        assert.ok(await button.isEnabled());
        const box = await button.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= p.viewportSize().width);
        await button.click();
    }
    assert.equal(await p.locator('#app-header .qp-history-btn, .multi-pane-header .qp-history-btn').count(),0);

    await ed.fill('Local words');
    await ed.press('Control+z');
    assert.equal(await ed.inputValue(), '');
    await ed.press('Control+y');
    assert.equal(await ed.inputValue(), 'Local words');

    // Simulate the editor update made by a collaborator without creating a local edit.
    await ed.evaluate(e => { e.value += ' remote tail'; });
    await editHistory('undo');
    assert.equal(await ed.inputValue(), ' remote tail');
    await editHistory('redo');
    assert.equal(await ed.inputValue(), 'Local words remote tail');
    await ed.evaluate(e => { e.value = 'Local work remote tail'; });
    await editHistory('undo');
    assert.equal(await ed.inputValue(), 'Local work remote tail');

    await p.setViewportSize({width:320,height:650});
    await wait(650);
    const beforeTouch = await ed.inputValue();
    await ed.fill('Touch edit');
    await editHistory('undo');
    assert.equal(await ed.inputValue(), beforeTouch);
    await editHistory('redo');
    assert.equal(await ed.inputValue(), 'Touch edit');
    await p.setViewportSize({width:1366,height:850});
    await click('multi-note-2-btn');
    const pane2 = el('multi-pane-2-editor');
    await pane2.waitFor({state:'visible'});
    const original2 = await pane2.inputValue();
    await pane2.fill('Second pane');
    await editHistory('undo');
    assert.equal(await pane2.inputValue(), original2);
    await editHistory('redo');
    assert.equal(await pane2.inputValue(), 'Second pane');
    assert.deepEqual(errors, []);
    await ctx.close();
    console.log('PASS: desktop shortcuts, 320px Edit menu, remote non-overlap and conflict safety, split-pane editor history.');
}
