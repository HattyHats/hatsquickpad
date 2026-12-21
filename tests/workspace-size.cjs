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
    const browser = await chromium.launch({args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'], channel:process.env.QP_BROWSER||undefined, executablePath:process.env.QP_CHROMIUM});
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
        body: noSnapshotHook + '\n' + fs.readFileSync('app.js', 'utf8').replace(
            "    async function splitWorkspaceNote(id) {",
            `    window.qpSizeTest = {
                withDb(next) { db = next; hasLoadedInitialCloudSnapshot = true; },
                openPayload(saved, fragment) {
                    const [prefix,key] = fragment.split('_');
                    return {
                        content: QP.openWorkspaceLayers(saved.tabs.main.content,key,'vault|'+prefix,4),
                        name: QP.openTabName(saved.tabs.main.name,key,'tabname|'+prefix)
                    };
                }
            };
            async function splitWorkspaceNote(id) {`
        )
    }));
    await p.goto(origin+'/#testworkspace12345_abcxyz12345678901234567890');
    await poll(() => navigator.serviceWorker.controller !== null);
    await poll(async () => {
        const libraries = ['mammoth.browser', 'pdf', 'mermaid'];
        const cached = await Promise.all(libraries.map(name => caches.match('./vendor/' + name + '.min.js')));
        return cached.every(Boolean);
    });

    await p.locator('.nh-card').first().click();
    await p.locator('#editor').fill('Workspace split test · ' + 'x'.repeat(490000));
    await wait(700);
    const expected = await p.locator('#editor').inputValue();
    await p.evaluate(() => {
        window.testSizeStore = {};
        window.testSizeReject = true;
        window.qpSizeTest.withDb({
            collection: () => ({doc: key => ({
                key,
                update: async () => {},
                set: async () => {},
                get: async () => ({
                    exists: !!window.testSizeStore[key],
                    data: () => window.testSizeStore[key]
                })
            })}),
            async runTransaction(fn) {
                if (window.testSizeReject) throw new Error('Test write rejected');
                return fn({
                    get: ref => ref.get(),
                    set: (ref,payload) => { window.testSizeStore[ref.key] = payload; }
                });
            }
        });
    });
    await el('workspace-size-warning').waitFor();
    // Some Chrome builds restore preview focus during the single initial frame.
    await poll(() => {
        const dialog=document.getElementById('workspace-size-dialog');
        if (!dialog.open) document.getElementById('workspace-size-warning').click();
        return dialog.open;
    });
    await el('workspace-size-dialog').waitFor();
    await el('workspace-size-summary').getByText(/remaining/).waitFor();
    await el('workspace-size-warning').waitFor();
    const split = el('workspace-size-rows').getByRole('button',{name:'Split to encrypted workspace'});
    await split.click();
    await el('workspace-size-status').getByText(/Could not confirm/).waitFor();
    assert.equal(await p.locator('#editor').inputValue(),expected);
    await p.evaluate(() => { window.testSizeReject = false; });
    await split.click();
    await el('workspace-size-status').getByText(/Encrypted copy confirmed/).waitFor();
    const link = await el('workspace-size-link').inputValue();
    const recovered = await p.evaluate(fragment => {
        const data = Object.values(window.testSizeStore)[0];
        return window.qpSizeTest.openPayload(data,fragment);
    }, new URL(link).hash.slice(1));
    assert.equal(recovered.content,expected);
    assert.ok(!await p.evaluate(() => JSON.stringify(window.testSizeStore).includes('Workspace split test')));
    assert.equal(await p.locator('#editor').inputValue(),expected);
    assert.deepEqual(errors,[]);
    console.log('PASS: early size warning, failed split keeps original, confirmed split uses new encrypted workspace and opens exact note.');
}
