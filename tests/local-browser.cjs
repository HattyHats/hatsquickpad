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
    const browser = await chromium.launch({args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'], channel:process.env.QP_BROWSER||undefined, executablePath:process.env.QP_CHROMIUM||undefined});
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
    await p.locator('#editor').fill('console.log(6 * 7)');
    await click('code-runner-toggle-btn');
    await el('console-output').getByText(/42/).first().waitFor();
    await click('close-runner-btn');
    console.log('ok online sandbox');

    await wait(450);
    const savedUrl = p.url();
    // Exercise the share dialog with a local stand-in for the Firestore writes.
    await p.evaluate(() => {
       const db=firebase.firestore();
       const previous=db.runTransaction.bind(db);
       db.runTransaction=fn => fn({
           get:async() => ({exists:!!window.testShareKey,data:()=>({view_key:window.testShareKey,view_expires_at:window.testExpiry,tabs:Object.fromEntries(JSON.parse(localStorage.getItem('quickpad_tab_order_'+location.hash.slice(1).split('_')[0])||'[]').map(id=>[id,{}]))})}),
           update:(ref,data)=>{ if(data.view_key) window.testShareKey=data.view_key; window.testExpiry=data.view_expires_at; },
           set:(ref, data) => { if(data.witness) return; if(ref.id.includes('_view_')) ref.set(data); else window.testShareKey=data.view_key; }
       });
       const proto=Object.getPrototypeOf(db.collection('workspaces').doc('unused'));
       const set=proto.set;
       window.testViewWrites=[];
       proto.set=function(data,...args){
           if(this.id.includes('_view_')){
               window.testViewWrites.push({id:this.id,data});
               window.testShareView=data.view;
               window.testSharePayload=data.view && data.view.payload;
               return Promise.resolve();
           }
           return set.call(this, data,...args);
       };
       window.restoreDb=() => {db.runTransaction=previous;proto.set=set};
    });
    await click('share-btn');
    await poll(() => document.querySelector('#share-view-link').value.includes('?view='));
    const viewUrl = new URL(await el('share-view-link').inputValue());
    assert.notEqual(viewUrl.hash, new URL(p.url()).hash);
    assert.ok(await p.evaluate(key => !!window.testShareKey&&QPCrypto.openFast(window.testSharePayload, key, 'view').includes('console.log'), viewUrl.hash.slice(1)));
    await el('share-view-expiry').selectOption('3600');
    await poll(() => !!(window.testShareView && Number(window.testShareView.expires_at) > Date.now()));
    await el('share-view-expiry').selectOption('0');
    await poll(() => !!(window.testShareView && window.testShareView.expires_at === null));
    console.log('ok workspace view expiry select updates the snapshot');
    await click('share-revoke-btn');
    await poll(oldHref => { const v = document.querySelector('#share-view-link').value; return !!v && v !== oldHref && v.includes('?view='); }, 30000, viewUrl.href);
    const revokedViewUrl = new URL(await el('share-view-link').inputValue());
    assert.notEqual(revokedViewUrl.hash, viewUrl.hash);
    assert.ok(await p.evaluate(() => window.testViewWrites.some(w => w.data && w.data.view === null)), 'old view snapshot cleared');
    assert.ok(await p.evaluate(key => !!key && typeof window.testSharePayload === 'string' && QPCrypto.openFast(window.testSharePayload, key, 'view').includes('console.log'), revokedViewUrl.hash.slice(1)));
    console.log('ok workspace view revoke clears the old snapshot and rotates the link');
    await el('share-pass-checkbox').check();
    await poll(() => document.querySelector('#share-view-link').value.includes('protected=1'));
    const opened = await p.evaluate(() => QPCrypto.openPass(decodeURIComponent(new URL(document.querySelector('#share-view-link').value).hash.slice(1)), document.querySelector('#share-pass-input').value));
    assert.equal(opened, revokedViewUrl.hash.slice(1));
    await el('share-pass-input').fill('changed');
    assert.equal(await el('share-view-link').inputValue(), '');
    assert.ok(await el('copy-view-link').isDisabled());
    await click('close-share');
    await wait(900);
    await p.evaluate(() => window.restoreDb());
    console.log('ok local share simulation and passcode rotation');

    // --- Notes home card info, comfort themes, shortcuts, outline, note links, burn timers ---
    await click('notes-home-btn');
    await el('notes-home').waitFor({ state: 'visible' });
    assert.ok(await p.locator('.nh-card-words').first().isVisible());
    assert.match(await p.locator('.nh-card-words').first().textContent(), /\d+ words?/);
    assert.ok(await p.locator('.nh-card-sync').first().isVisible());
    assert.match(await p.locator('.nh-card-sync').first().textContent(), /Synced|Local only|On this device|Waiting to sync/);
    console.log('ok notes home card word count and sync badge');

    await p.locator('.theme-btn[data-theme="theme-light"]').evaluate(b => b.click());
    assert.ok(await p.evaluate(() => document.body.classList.contains('theme-light') && localStorage.getItem('quickpad_theme') === 'theme-light'));
    await p.locator('.theme-btn[data-theme="theme-contrast"]').evaluate(b => b.click());
    assert.ok(await p.evaluate(() => document.body.classList.contains('theme-contrast') && !document.body.classList.contains('theme-light')));
    await p.locator('.theme-btn[data-theme=""]').evaluate(b => b.click());
    assert.ok(await p.evaluate(() => !document.body.classList.contains('theme-contrast') && !document.body.classList.contains('theme-light')));
    await el('reduce-motion-toggle').evaluate(input => { input.checked = true; input.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.ok(await p.evaluate(() => document.body.classList.contains('reduce-motion') && localStorage.getItem('quickpad_reduce_motion') === '1'));
    await el('reduce-motion-toggle').evaluate(input => { input.checked = false; input.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.ok(await p.evaluate(() => !document.body.classList.contains('reduce-motion')));
    console.log('ok light, high contrast and reduce motion comfort settings');

    await p.evaluate(() => { document.activeElement && document.activeElement.blur(); });
    await p.keyboard.press('Shift+/');
    await el('shortcuts-modal').waitFor({ state: 'visible' });
    assert.ok(await el('shortcuts-modal').getByText('Headings outline').isVisible());
    await click('close-shortcuts');
    await el('shortcuts-modal').waitFor({ state: 'hidden' });

    await el('notes-home-new-btn').click();
    await el('note-mode-name').fill('outline.md');
    await el('note-mode-sync').click();
    await poll(() => { const ed = document.getElementById('editor'); return ed && !ed.readOnly && ed.offsetParent !== null; });
    const outlineBody = '# Alpha\nintro\n## Beta\n```js\n# not heading\n```\n### Gamma';
    await el('editor').fill(outlineBody);
    await el('editor').focus();
    await p.keyboard.type('?');
    await wait(200);
    assert.ok(await el('shortcuts-modal').isHidden());
    assert.equal(await el('editor').inputValue(), outlineBody + '?');
    await el('editor').fill(outlineBody);
    await click('outline-toggle-btn');
    await el('outline-panel').waitFor({ state: 'visible' });
    await poll(() => document.querySelectorAll('.outline-item').length === 3);
    assert.deepEqual(await p.locator('.outline-item').allTextContents(), ['Alpha', 'Beta', 'Gamma']);
    await p.locator('.outline-item').filter({ hasText: 'Gamma' }).click();
    assert.equal(await el('editor').evaluate(ed => ed.selectionStart), outlineBody.indexOf('### Gamma'));
    await p.keyboard.press('Alt+u');
    await el('outline-panel').waitFor({ state: 'hidden' });
    console.log('ok shortcuts modal and Markdown headings outline');

    // Single-note view links and per-note burn timers with a local Firestore stand-in.
    await p.evaluate(() => {
        const db = firebase.firestore();
        const prevTx = db.runTransaction.bind(db);
        window.__cloudNoteViews = {};
        window.__viewDocWrites = [];
        db.runTransaction = fn => fn({
            get: async () => ({ exists: true, data: () => ({ tabs: {}, note_views: window.__cloudNoteViews || {} }) }),
            update: (ref, data) => { window.__cloudNoteViews = data.note_views || {}; },
            set: (ref, data) => { if (data.witness) return; if (ref.id.includes('_view_')) ref.set(data); else if (data && data.note_views) window.__cloudNoteViews = data.note_views; }
        });
        const proto = Object.getPrototypeOf(db.collection('workspaces').doc('unused'));
        const origSet = proto.set;
        proto.set = function (data, ...args) {
            if (this.id.includes('_view_')) {
                window.__viewDocWrites.push({ id: this.id, data });
                return Promise.resolve();
            }
            return origSet.call(this, data, ...args);
        };
        window.__restoreFeatureDb = () => { db.runTransaction = prevTx; proto.set = origSet; };
    });
    await click('notes-home-btn');
    const outlineCard = p.locator('.nh-card').filter({ hasText: 'outline' });
    await outlineCard.locator('.nh-card-menu').click();
    await el('nmp-share').click();
    await el('note-share-modal').waitFor({ state: 'visible' });
    await el('share-note-expiry').selectOption('3600');
    await poll(() => { const b = document.querySelector('#share-note-create'); return !!b && !b.disabled; });
    await click('share-note-create');
    await poll(() => document.querySelector('#share-note-link').value.includes('?view='));
    const noteViewUrl = new URL(await el('share-note-link').inputValue());
    const noteViewKey = decodeURIComponent(noteViewUrl.hash.slice(1));
    const noteViewDocId = noteViewUrl.searchParams.get('view');
    assert.match(noteViewDocId, /_view_[a-f0-9]{64}$/);
    assert.ok(await p.evaluate(({ docId, key }) => {
        const writes = (window.__viewDocWrites || []).filter(w => w.id === docId && w.data && w.data.view && typeof w.data.view.payload === 'string');
        if (!writes.length) return false;
        const write = writes[writes.length - 1];
        const opened = QPCrypto.openFast(write.data.view.payload, key, 'view');
        if (!opened) return false;
        const data = JSON.parse(opened);
        const tids = Object.keys(data.tabs || {});
        const expires = Number(write.data.view.expires_at) || 0;
        return tids.length === 1 && data.tabs[tids[0]].name === 'outline.md' && data.tabs[tids[0]].content === '# Alpha\nintro\n## Beta\n```js\n# not heading\n```\n### Gamma' && expires > Date.now();
    }, { docId: noteViewDocId, key: noteViewKey }));
    const outlineTid = await outlineCard.getAttribute('data-tid');
    assert.ok(await p.evaluate(tid => !!(window.__cloudNoteViews && window.__cloudNoteViews[tid]), outlineTid));
    assert.match(await el('share-note-status').textContent(), /Link expires/);
    await click('close-note-share');
    await poll(() => { const c = document.querySelector('.nh-card .nh-chip-shared'); return !!c; });
    console.log('ok single-note view link create with expiry');

    // Expired single-note link: Update cannot republish until a new expiry is picked.
    await p.locator('.nh-card').filter({ hasText: 'outline' }).locator('.nh-card-menu').click();
    await el('nmp-share').click();
    await el('note-share-modal').waitFor({ state: 'visible' });
    await poll(() => document.querySelector('#share-note-create').textContent.includes('Update link'));
    const noteWritesBefore = await p.evaluate(docId => (window.__viewDocWrites || []).filter(w => w.id === docId).length, noteViewDocId);
    await p.evaluate(async () => {
        const realNow = Date.now;
        const fakeBase = realNow();
        Date.now = () => fakeBase + 3700 * 1000;
        document.querySelector('#share-note-create').click();
        // Let the click handler render the expired modal state before restoring the clock.
        await Promise.resolve();
        await Promise.resolve();
        Date.now = realNow;
    });
    await p.getByText(/Choose a new expiry first/).first().waitFor();
    const expiredModal = await p.evaluate(({ docId, tid }) => ({
        status: document.querySelector('#share-note-status').textContent,
        expiryValue: document.querySelector('#share-note-expiry').value,
        expiryLabel: (document.querySelector('#share-note-expiry').selectedOptions[0] || {}).textContent || '',
        writes: (window.__viewDocWrites || []).filter(w => w.id === docId).length,
        mapHasTid: !!(window.__cloudNoteViews && tid in window.__cloudNoteViews)
    }), { docId: noteViewDocId, tid: outlineTid });
    assert.match(expiredModal.status, /expired/i);
    assert.equal(expiredModal.expiryValue, 'custom');
    assert.match(expiredModal.expiryLabel, /Expired/i);
    assert.equal(expiredModal.writes, noteWritesBefore);
    assert.ok(expiredModal.mapHasTid);
    await el('share-note-expiry').selectOption('86400');
    await poll(docId => {
        const writes = (window.__viewDocWrites || [])
            .filter(w => w.id === docId && w.data && w.data.view && typeof w.data.view.payload === 'string');
        if (!writes.length) return false;
        const expires = Number(writes[writes.length - 1].data.view.expires_at) || 0;
        return expires > Date.now() + 23 * 3600 * 1000;
    }, 8000, noteViewDocId);
    await poll(() => document.querySelector('#share-note-status').textContent.includes('Link expires'));
    assert.equal(await el('share-note-expiry').inputValue(), '86400');
    await click('close-note-share');
    console.log('ok expired single-note view link needs a new expiry before update');

    await p.locator('.nh-card').filter({ hasText: 'outline' }).locator('.nh-card-menu').click();
    await el('nmp-share').click();
    await el('note-share-modal').waitFor({ state: 'visible' });
    await click('share-note-revoke');
    await poll(() => document.querySelector('#share-note-status').textContent.includes('No active link'));
    assert.equal(await el('share-note-link').inputValue(), '');
    assert.ok(await p.evaluate(({ docId, tid }) => {
        const cleared = (window.__viewDocWrites || []).some(w => w.id === docId && w.data && w.data.view === null);
        return cleared && !!window.__cloudNoteViews && !(tid in window.__cloudNoteViews);
    }, { docId: noteViewDocId, tid: outlineTid }));
    await click('close-note-share');
    await poll(() => !document.querySelector('.nh-card .nh-chip-shared'));
    console.log('ok single-note view link revoke');

    // Locking a shared note clears its view link (snapshot and note_views entry).
    await p.locator('.nh-card').filter({ hasText: 'outline' }).locator('.nh-card-menu').click();
    await el('nmp-share').click();
    await el('note-share-modal').waitFor({ state: 'visible' });
    await click('share-note-create');
    await poll(() => document.querySelector('#share-note-link').value.includes('?view='));
    const lockViewDocId = new URL(await el('share-note-link').inputValue()).searchParams.get('view');
    await click('close-note-share');
    await poll(() => !!document.querySelector('.nh-card .nh-chip-shared'));
    await p.locator('.nh-card').filter({ hasText: 'outline' }).locator('.nh-card-menu').click();
    await el('nmp-lock').click();
    await el('dialog-input').fill('test-only-passphrase');
    await el('dialog-confirm-btn').click();
    await el('locked-tab-overlay').waitFor();
    await poll(({ docId, tid }) => {
        const cleared = (window.__viewDocWrites || []).some(w => w.id === docId && w.data && w.data.view === null);
        return cleared && !!window.__cloudNoteViews && !(tid in window.__cloudNoteViews);
    }, 8000, { docId: lockViewDocId, tid: outlineTid });
    await el('locked-tab-pass-input').fill('test-only-passphrase');
    await el('locked-tab-unlock-btn').click();
    await el('locked-tab-overlay').waitFor({ state: 'hidden' });
    await p.locator('#editor:not(.cipher-decrypting)').waitFor();
    await click('notes-home-btn');
    await el('notes-home').waitFor({ state: 'visible' });
    await poll(tid => !document.querySelector('.nh-card[data-tid="' + tid + '"] .nh-chip-shared'), 5000, outlineTid);
    await p.locator('.nh-card').filter({ hasText: 'outline' }).locator('.nh-card-menu').click();
    await el('nmp-share').click();
    await el('note-share-modal').waitFor({ state: 'visible' });
    assert.match(await el('share-note-status').textContent(), /Locked or secret notes cannot be shared/);
    assert.equal(await el('share-note-link').inputValue(), '');
    assert.ok(await el('share-note-create').isDisabled());
    await click('close-note-share');
    console.log('ok locking a shared note clears its view link');

    await p.locator('.nh-card').filter({ hasText: 'outline' }).locator('.nh-card-menu').click();
    await el('nmp-burn').click();
    await el('dialog-input').fill('1');
    await el('dialog-confirm-btn').click();
    await poll(() => { const c = document.querySelector('.nh-card .nh-chip-burn'); return !!c && /Burns in/.test(c.textContent); });
    assert.ok(await p.evaluate(tid => {
        const chip = document.querySelector('.nh-chip-burn');
        return !!chip && chip.getAttribute('data-burn-tid') === tid;
    }, outlineTid));
    await p.evaluate(() => { window.__realQuickPadNow = Date.now; const base = Date.now(); Date.now = () => base + 61000; });
    await poll(tid => !document.querySelector('.nh-card[data-tid="' + tid + '"]'), 15000, outlineTid);
    await p.getByText(/burned on its timer/).first().waitFor();
    assert.ok(await el('dialog-confirm-btn').isHidden());
    await p.evaluate(() => { if (window.__realQuickPadNow) Date.now = window.__realQuickPadNow; });
    await p.evaluate(() => window.__restoreFeatureDb());
    console.log('ok per-note burn timer auto-deletes the note');

    // Read-only page: the expiry timer clears the decrypted note in the page.
    {
        const viewKey = 'viewExpiryTestKey_0123456789abcdef';
        const viewDocId = 'viewexpiry1_view_' + 'a'.repeat(64);
        const viewAppSource = fs.readFileSync('app.js', 'utf8');
        const viewHook = `(() => {
            const key = ${JSON.stringify(viewKey)};
            const payload = QPCrypto.sealFast(JSON.stringify({
                tabs: { main: { name: 'shared.md', content: 'Temporary shared note body', is_encrypted: false, is_secret: false, pinned: false, color: '' } },
                tab_order: ['main'], updated_at: Date.now()
            }), key, 'view');
            window.__viewPayloadForTest = payload;
            const snap = { exists: true, data: () => ({ view: { payload, updated_at: Date.now(), expires_at: Date.now() + 60000 } }) };
            const ref = {
                get: () => Promise.resolve(snap),
                onSnapshot: cb => { window.__viewSnapCb = cb; cb(snap); return () => { window.__viewSnapCb = null; }; }
            };
            const fakeDb = { collection: () => ({ doc: () => ref }) };
            const realFirestore = firebase.firestore;
            const wrapped = function () { return fakeDb; };
            if (realFirestore && realFirestore.FieldValue) wrapped.FieldValue = realFirestore.FieldValue;
            firebase.firestore = wrapped;
        })();`;
        const viewCtx = await browser.newContext({ viewport: { width: 1000, height: 760 } });
        await viewCtx.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
        const viewPage = await viewCtx.newPage();
        const viewErrors = [];
        viewPage.on('pageerror', e => viewErrors.push(e.message));
        await viewPage.route('**/app.js*', route => route.fulfill({
            status: 200,
            contentType: 'application/javascript',
            body: viewHook + '\n' + viewAppSource
        }));
        const vpoll = (fn, timeout = 10000, arg) => pollOn(viewPage, fn, timeout, arg);
        await viewPage.goto(`${origin}/?view=${encodeURIComponent(viewDocId)}#${encodeURIComponent(viewKey)}`);
        await vpoll(() => document.querySelector('#editor').value.includes('Temporary shared note body'));
        assert.equal(await viewPage.locator('#editor').evaluate(ed => ed.readOnly), true);
        // Move the expiry to just over a second away, then let the page timer fire.
        await viewPage.evaluate(() => {
            window.__viewSnapCb({ exists: true, data: () => ({ view: { payload: window.__viewPayloadForTest, updated_at: Date.now(), expires_at: Date.now() + 1200 } }) });
        });
        await vpoll(() => document.querySelector('#editor').value.includes('This shared link has expired'), 5000);
        assert.ok(!(await viewPage.locator('#editor').inputValue()).includes('Temporary shared note body'));
        assert.equal(await viewPage.locator('#editor').evaluate(ed => ed.readOnly), true);
        await viewPage.evaluate(() => {
            if (window.__viewSnapCb && window.__viewPayloadForTest) {
                window.__viewSnapCb({ exists: true, data: () => ({ view: { payload: window.__viewPayloadForTest, updated_at: Date.now(), expires_at: Date.now() + 60000 } }) });
            }
        });
        await new Promise(r => setTimeout(r, 200));
        assert.ok((await viewPage.locator('#editor').inputValue()).includes('This shared link has expired'));
        assert.deepEqual(viewErrors, []);
        await viewPage.close();
        await viewCtx.close();
    }
    console.log('ok read-only page expiry timer clears the note');

    // Remove network access and the origin server before testing recovery.
    await ctx.setOffline(true);
    server.close();
    await p.reload({ timeout: 30000 });
    await wait(1800);
    assert.equal(p.url(), savedUrl);
    await p.locator('.nh-card').first().click();
    const ed = el('editor');
    // Replace immediately, even while the note transition is running.
    await ed.fill('İ alpha Alpha!');
    await click('find-toggle-btn');
    await el('find-input').fill('alpha');
    await el('replace-input').fill('beta');
    await click('replace-btn');
    assert.equal(await ed.inputValue(), 'İ beta Alpha!');
    await el('replace-input').fill('$&');
    await click('replace-all-btn');
    assert.equal(await ed.inputValue(), 'İ beta $&!');
    await click('find-close-btn');
    console.log('ok Unicode find, replace, literal replace all');

    const file = (name, text) => ({name, buffer:Buffer.from(text), mimeType:'text/plain'});
    const upload = files => el('file-import-input').setInputFiles(files);
    await upload(file('large.txt', '界'.repeat(175000)));
    await p.getByText(/exceeds the 512 KB/).first().waitFor();
    assert.equal(await ed.inputValue(), 'İ beta $&!');
    console.log('ok oversize rejection');

    await upload([{name:'icon.png', buffer:fs.readFileSync('icon-192.png'), mimeType:'image/png'}, file('sample.md', '# Sample\n\n**Hello**')]);
    await wait(1100);
    assert.match(await ed.inputValue(),/Hello/);
    await click('split-toggle-btn');
    await el('preview').locator('strong').waitFor();
    await click('split-toggle-btn');
    const download = async id => {
        const pending = p.waitForEvent('download');
        await click(id);
        if (id === 'export-json-btn') await el('dialog-confirm-btn').click();
        const d = await pending;
        return fs.readFileSync(await d.path());
    };
    const backup = await download('export-json-btn');
    const tabs = Object.values(JSON.parse(backup).tabs);
    assert.ok(tabs.some(t => t.content.includes('data:image/jpeg')));
    assert.ok(tabs.some(t => t.content.includes('**Hello**')));
    console.log('ok mixed image and Markdown import, preview and backup');

    await el('restore-backup-input').setInputFiles(file('restore.json', backup));
    await p.locator('#restore-backup-list input').last().check();
    await el('restore-backup-copies').click();
    await wait(800);
    assert.equal(Object.keys(JSON.parse(await download('export-json-btn')).tabs).length, 3);
    console.log('ok selective restore');

    await click('multi-note-2-btn');
    await el('multi-pane-2-editor').waitFor();
    await click('multi-pane-2-close-btn');
    await click('notes-home-btn');
    await p.setViewportSize({width:375, height:760});
    await el('notes-home-search').fill('sample');
    await wait(400);
    assert.equal(await p.locator('.nh-card:visible').count(), 2);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth<=innerWidth));
    console.log('ok split notes and mobile search');

    await p.locator('.nh-card-menu:visible').first().click();
    await el('nmp-lock').click();
    await el('dialog-input').fill('test-only-passphrase');
    await el('dialog-confirm-btn').click();
    await el('locked-tab-overlay').waitFor();
    await el('locked-tab-pass-input').fill('wrong-password');
    await el('locked-tab-unlock-btn').click();
    await el('locked-tab-error').waitFor();
    await el('locked-tab-pass-input').fill('test-only-passphrase');
    await el('locked-tab-unlock-btn').click();
    await el('locked-tab-overlay').waitFor({state:'hidden'});
    await p.locator('#editor:not(.cipher-decrypting)').waitFor();
    assert.match(await ed.inputValue(),/Hello/);
    await ed.fill('private sample body');
    const lockedBackup = (await download('export-json-btn')).toString();
    assert.ok(!lockedBackup.includes('private sample body')&&!lockedBackup.includes('test-only-passphrase'));
    assert.ok(Object.values(JSON.parse(lockedBackup).tabs).some(t => t.is_secret&&t.encrypted_blob));
    console.log('ok lock, bad password, unlock, protected backup');
    const newBackup = p.waitForEvent('download');
    await click('export-encrypted-backup-btn');
    await el('dialog-input').fill('backup-passphrase-for-test');
    await el('dialog-confirm-btn').click();
    await el('dialog-input').fill('backup-passphrase-for-test');
    await el('dialog-confirm-btn').click();
    const encryptedBackup = fs.readFileSync(await (await newBackup).path());
    assert.ok(JSON.parse(encryptedBackup).encrypted);
    assert.ok(!encryptedBackup.toString().includes('private sample body'));
    await el('restore-backup-input').setInputFiles(file('encrypted-backup.json', encryptedBackup));
    await el('dialog-input').fill('wrong-backup-passphrase');
    await el('dialog-confirm-btn').click();
    await p.getByText('Wrong backup passphrase or invalid backup. No notes were changed.').waitFor();
    assert.equal(await ed.inputValue(), 'private sample body');
    await el('restore-backup-input').setInputFiles(file('encrypted-backup.json', encryptedBackup));
    await el('dialog-input').fill('backup-passphrase-for-test');
    await el('dialog-confirm-btn').click();
    await el('restore-backup-list').getByText('Locked / sealed', {exact:false}).waitFor();
    await el('restore-backup-list').locator('label').filter({hasText:'Locked / sealed'}).locator('input').check();
    await el('restore-backup-copies').click();
    await p.getByText(/Imported 1 copy/).first().waitFor();
    await el('locked-tab-overlay').waitFor();
    await el('locked-tab-pass-input').fill('test-only-passphrase');
    await el('locked-tab-unlock-btn').click();
    await el('locked-tab-overlay').waitFor({state:'hidden'});
    await p.locator('#editor:not(.cipher-decrypting)').waitFor();
    assert.equal(await ed.inputValue(), 'private sample body');
    console.log('ok encrypted backup rejects wrong password and restores note still protected');


    await p.setViewportSize({width:1366, height:850});
    await ed.fill('console.log(6 * 7)');
    await click('code-runner-toggle-btn');
    await el('console-output').getByText(/42|Sandbox unavailable/).first().waitFor();
    await click('close-runner-btn');

    await upload(file('plain.txt', 'Offline recovery example'));
    await wait(1300);
    assert.equal(await ed.inputValue(), 'Offline recovery example');
    assert.ok((await download('export-txt-btn')).toString().includes('Offline recovery example'));
    assert.ok((await download('export-md-btn')).toString().includes('Offline recovery example'));
    assert.ok(!await p.evaluate(() => JSON.stringify(localStorage).includes('Offline recovery example')));
    await p.reload({ timeout: 30000 });
    await wait(1600);
    await p.locator('.nh-card').filter({hasText:'Offline recovery example'}).click();
    await p.locator('#editor:not(.cipher-decrypting)').waitFor();
    assert.equal(await ed.inputValue(), 'Offline recovery example');
    console.log('ok TXT, Markdown and offline recovery');

    await upload(file('example.rtf', String.raw`{\rtf1\ansi Sample rtf}`));
    await poll(() => document.querySelector('#editor').value.includes('Sample rtf'));
    console.log('ok offline RTF');

    await click('notes-home-btn');
    await el('notes-home-new-btn').click();
    await el('note-mode-name').fill('sketch.draw');
    await el('note-mode-sync').click();
    const canvas = el('whiteboard-canvas');
    await canvas.waitFor();
    await wait(400);
    const box = await canvas.boundingBox(), pixels=() => canvas.evaluate(c => c.toDataURL());
    const before = await pixels();
    await p.mouse.move(box.x+110, box.y+110);
    await p.mouse.down();
    await p.mouse.move(box.x+215, box.y+220, {steps:12});
    await p.mouse.up();
    assert.notEqual(await pixels(), before);
    await click('wb-undo-btn');
    await wait(300);
    assert.ok((await pixels())===before);
    console.log('ok whiteboard drawing and undo');

    await click('notes-home-btn');
    await el('notes-home-search').fill('plain');
    await p.locator('.nh-card').filter({hasText:'Offline recovery example'}).locator('.nh-card-menu').click();
    await el('nmp-pin').click();
    await el('nmp-label-input').fill('audit');
    await el('nmp-label-add').click();
    await click('nmp-close');
    const meta = Object.values(JSON.parse(await download('export-json-btn')).tabs).find(t => t.name==='plain.txt');
    assert.ok(meta.pinned&&meta.labels.includes('audit'));
    console.log('ok pin and label');

    await p.locator('.nh-card').filter({hasText:'Offline recovery example'}).click();
    await p.locator('#editor:not(.cipher-decrypting)').waitFor();
    await click('export-card-btn');
    await el('card-render-canvas').waitFor();
    const png = await download('card-download-png-btn');
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    await click('close-card-modal');
    console.log('ok PNG card export');

    await click('cmd-palette-btn');
    await el('cmd-input').fill('Zen');
    await el('cmd-results').getByText(/Zen/).first().waitFor();
    await click('close-cmd-palette');
    await click('zen-btn');
    await el('zen-exit-btn').waitFor();
    await click('zen-exit-btn');
    console.log('ok command palette and Zen mode');

    await click('share-btn');
    assert.ok((await el('share-edit-link').inputValue()).includes('#testworkspace'));
    await el('share-qr-img').waitFor();
    assert.match(await el('share-qr-img').getAttribute('src'),/^data:image\/png/);
    await el('share-view-link').evaluate(input => input.value='outdated');
    await el('share-pass-checkbox').check();
    assert.equal(await el('share-view-link').inputValue(), '');
    assert.ok(await el('copy-view-link').isDisabled());
    assert.ok(await el('share-qr-img').isHidden());
    await click('close-share');
    console.log('ok offline edit QR and stale view removal');

    assert.deepEqual(errors,[]);
}

