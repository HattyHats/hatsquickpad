// Six hard two-client cases:
//   1. both clients make their first text save at the same moment;
//   2. both clients edit an unlocked secret note at the same moment;
//   3. a collaborator edits while this client still has a save in flight;
//   4. a collaborator edits an unlocked secret note while this client still
//      has a save in flight;
//   5. a read-only link opens only the sealed snapshot and cannot write;
//   6. a legacy bare-id workspace keeps every tab when it migrates.
//
// Run with: node tests/two-clients-extra.mjs
// Run one case: node tests/two-clients-extra.mjs secret-pending
// Cases: first-save, secret, pending, secret-pending, readonly, legacy-migration
// Needs: npm install (Playwright is a dev dependency).
//
// Each case writes one temporary workspace to the live Firestore project and
// deletes it at the end.

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const appSource = readFileSync(join(ROOT, 'app.js'), 'utf8');
const projectMatch = appSource.match(/projectId:\s*["']([^"']+)["']/);
assert.ok(projectMatch, 'app.js must contain the Firebase project id');
const FIREBASE_PROJECT = projectMatch[1];
const PASS = 'merge-pass-9271';

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml'
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const random = () => Math.random().toString(36).slice(2, 12);
const newToken = () => `extra${random()}${random()}_${random()}${random()}${random()}`;
const liveDocIdForToken = (value) => {
    const text = String(value);
    const sep = text.indexOf('_');
    if (sep < 0) return text;
    const prefix = text.slice(0, sep);
    const key = text.slice(sep + 1);
    const digest = createHash('sha256').update(`qp_live_doc|${prefix}|${key}`).digest('hex').slice(0, 40);
    return `${prefix}_${digest}`;
};
const viewDocIdForToken = (prefix, key) => {
    const digest = createHash('sha256').update(`qp_view_doc|${prefix}|${key}`).digest('hex').slice(0, 40);
    return `${prefix}_view_${digest}`;
};
const count = (text, part) => text.split(part).length - 1;

function startServer() {
    const server = createServer(async (req, res) => {
        try {
            const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
            const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
            const file = normalize(join(ROOT, rel));
            if (!file.startsWith(ROOT)) {
                res.writeHead(403).end('forbidden');
                return;
            }
            const body = await readFile(file);
            res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
            res.end(body);
        } catch {
            res.writeHead(404).end('not found');
        }
    });
    return new Promise((ready) => server.listen(0, '127.0.0.1', () => ready(server)));
}

async function deleteCloudWorkspaceDoc(workspaceId) {
    if (!workspaceId) return false;
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/workspaces/${encodeURIComponent(workspaceId)}`;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const response = await fetch(url, { method: 'DELETE' });
            if (response.ok || response.status === 404) return true;
        } catch {}
        await sleep(500);
    }
    return false;
}

async function deleteWorkspace(token) {
    // The live document uses a one-way id. The bare id is legacy read-only:
    // the deployed rules deny deleting it (403), which is not a cleanup failure.
    const liveId = liveDocIdForToken(token);
    const ids = [...new Set([liveId, String(token).split('_')[0]])];
    let allDeleted = true;
    for (const workspaceId of ids) {
        const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/workspaces/${encodeURIComponent(workspaceId)}`;
        let deleted = false;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                const response = await fetch(url, { method: 'DELETE' });
                if (response.ok || response.status === 404 ||
                    (workspaceId !== liveId && response.status === 403)) { deleted = true; break; }
            } catch {}
            await sleep(500);
        }
        if (!deleted) allDeleted = false;
    }
    return allDeleted;
}

async function readCloudWorkspaceDoc(workspaceId) {
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/workspaces/${encodeURIComponent(workspaceId)}`;
    const response = await fetch(url);
    return response.ok ? response.json() : null;
}

async function readCloudSecretBody(token) {
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/workspaces/${encodeURIComponent(liveDocIdForToken(token))}`;
    const response = await fetch(url);
    if (!response.ok) return null;
    const doc = await response.json();
    const tabs = doc.fields?.tabs?.mapValue?.fields || {};
    for (const tab of Object.values(tabs)) {
        const fields = tab.mapValue?.fields || {};
        if (fields.is_secret?.booleanValue) return fields.content?.stringValue || '';
    }
    return null;
}

async function waitCloudSecretBody(token, predicate, timeout = 15000) {
    const deadline = Date.now() + timeout;
    let body = null;
    while (Date.now() < deadline) {
        body = await readCloudSecretBody(token);
        if (body !== null && predicate(body)) return body;
        await sleep(250);
    }
    return body;
}

async function openClient(browser, baseUrl, token) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    // The page owns an auto-reload on service-worker change. These tests need
    // no worker, so replace the API with a quiet stub.
    await context.addInitScript(() => {
        const stub = {
            register: () => Promise.resolve({ addEventListener() {}, update() {} }),
            addEventListener() {},
            removeEventListener() {},
            getRegistration: () => Promise.resolve(undefined),
            getRegistrations: () => Promise.resolve([]),
            controller: null,
            ready: Promise.resolve({})
        };
        try {
            Object.defineProperty(navigator, 'serviceWorker', { get: () => stub, configurable: true });
        } catch {}
    });
    const page = await context.newPage();
    const errors = [];
    const state = { conflicts: 0 };
    page.on('response', (response) => {
        if ((response.status() === 400 || response.status() === 409) &&
            response.url().includes(':commit')) {
            state.conflicts++;
        }
    });

    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(`${baseUrl}/#${token}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await Promise.race([
        page.locator('.nh-card').first().waitFor({ state: 'visible', timeout: 30000 }),
        page.locator('#editor').waitFor({ state: 'visible', timeout: 30000 })
    ]);
    return { context, page, errors, state };
}

async function openNote(page) {
    if (!(await page.locator('#editor').isVisible().catch(() => false))) {
        await page.locator('.nh-card').first().click();
        await page.locator('#editor').waitFor({ state: 'visible', timeout: 15000 });
    }
    // Let the initial cloud snapshot finish before the test types.
    await sleep(1200);
}

// v5.0 reports local recovery and cloud sync separately. `data-save-status`
// is 'synced' only after the cloud confirmed the latest change.
async function waitSaved(page, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const state = await page.locator('#hud-save-status').getAttribute('data-save-status').catch(() => '');
        if (state === 'synced') return true;
        await sleep(250);
    }
    return false;
}

// True while a save is still in flight (not yet confirmed by the cloud).
const IN_FLIGHT_STATUSES = new Set(['editing', 'waiting']);
async function isSaveInFlight(page) {
    const state = await page.locator('#hud-save-status').getAttribute('data-save-status').catch(() => '');
    return IN_FLIGHT_STATUSES.has(state);
}

async function appendText(page, text) {
    // Clicking makes this tab the active tab, as a real user would.
    await page.locator('#editor').click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+End' : 'Control+End');
    await page.keyboard.insertText(text);
}

// A second listener on client A shows the exact cache state the app sees:
// whether a local write is pending and who wrote the document last.
async function testSnapshot(page) {
    return page.evaluate(() => window.__qpTestSnap || null);
}

async function waitForSnapshot(page, predicate, timeout = 20000) {
    const deadline = Date.now() + timeout;
    let snap = null;
    while (Date.now() < deadline) {
        snap = await testSnapshot(page);
        if (snap && predicate(snap)) return snap;
        await sleep(100);
    }
    return snap;
}

async function waitForExactValue(page, expected, timeout = 30000) {
    const deadline = Date.now() + timeout;
    let value = '';
    while (Date.now() < deadline) {
        value = await page.locator('#editor').inputValue().catch(() => '');
        if (value === expected) return true;
        await sleep(250);
    }
    return false;
}

async function waitForBoth(page, first, second, timeout = 30000) {
    const deadline = Date.now() + timeout;
    let value = '';
    while (Date.now() < deadline) {
        value = await page.locator('#editor').inputValue().catch(() => '');
        if (count(value, first) === 1 && count(value, second) === 1) break;
        await sleep(300);
    }
    return value;
}

async function ensureOpenNote(page, expected, label, timeout = 35000) {
    const started = Date.now();
    const deadline = started + timeout;
    let value = '';
    let reloaded = false;
    while (Date.now() < deadline) {
        value = await page.locator('#editor').inputValue().catch(() => '');
        if (value === expected) return;
        if (await page.locator('#locked-tab-overlay').isVisible().catch(() => false)) {
            // A late lock snapshot closed the note again; open it once more.
            await page.fill('#locked-tab-pass-input', PASS).catch(() => {});
            await page.click('#locked-tab-unlock-btn').catch(() => {});
            await sleep(1000);
            continue;
        }
        const card = page.locator('.nh-card').first();
        if (await card.isVisible().catch(() => false)) {
            await card.click().catch(() => {});
            await sleep(1200);
            continue;
        }
        // A live-network page can briefly show neither the grid nor the editor.
        // Reload once so the test can continue from saved cloud state.
        if (!reloaded && Date.now() - started > 5000) {
            reloaded = true;
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            await sleep(2000);
            continue;
        }
        await sleep(250);
    }
    const cards = await page.locator('.nh-card').first().isVisible().catch(() => false);
    const locked = await page.locator('#locked-tab-overlay').isVisible().catch(() => false);
    assert.fail(`${label} did not show ${JSON.stringify(expected)} ` +
        `(value=${JSON.stringify(value)}, cards=${cards}, locked=${locked})`);
}

async function lockNote(page) {
    await page.click('#notes-home-btn');
    await page.waitForSelector('.nh-card', { timeout: 10000 });
    const menu = page.locator('.nh-card-menu').first();
    const lockButton = page.locator('#nmp-lock');
    // A late cloud re-render can close the popover right after it opens, so
    // keep trying to open it until the deadline instead of giving up early.
    const menuDeadline = Date.now() + 12000;
    while (Date.now() < menuDeadline && !(await lockButton.isVisible().catch(() => false))) {
        await menu.click().catch(() => {});
        for (let i = 0; i < 6; i++) {
            if (await lockButton.isVisible().catch(() => false)) break;
            await sleep(100);
        }
    }
    await lockButton.waitFor({ state: 'visible', timeout: 10000 });
    await lockButton.click();
    await page.waitForSelector('#dialog-input', { state: 'visible', timeout: 10000 });
    await page.fill('#dialog-input', PASS);
    await page.click('#dialog-confirm-btn');
    await page.waitForSelector('#locked-tab-overlay', { state: 'visible', timeout: 15000 });
}

// Create one secret note, lock it, then open a second client and unlock the
// note on both. Returns only when both editors show the base text and both
// clients report Saved. Closes both clients if setup fails.
async function setupUnlockedSecretPair(browser, baseUrl, token) {
    let alpha = null;
    let beta = null;
    try {
        alpha = await openClient(browser, baseUrl, token);
        await sleep(1500);
        await openNote(alpha.page);
        await alpha.page.evaluate(() => {
            const editor = document.getElementById('editor');
            editor.value = 'SECRET BASE';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.ok(await waitSaved(alpha.page, 30000), 'secret base text did not save');

        await lockNote(alpha.page);

        beta = await openClient(browser, baseUrl, token);
        await sleep(2500);
        if (await beta.page.locator('#notes-home').isVisible().catch(() => false)) {
            await beta.page.locator('.nh-card').first().click();
            await sleep(1200);
        }
        await beta.page.waitForSelector('#locked-tab-overlay', { state: 'visible', timeout: 12000 });
        for (const page of [beta.page, alpha.page]) {
            await page.fill('#locked-tab-pass-input', PASS);
            await page.click('#locked-tab-unlock-btn');
            await page.waitForSelector('#locked-tab-overlay', { state: 'hidden', timeout: 15000 });
        }
        await ensureOpenNote(alpha.page, 'SECRET BASE', 'client A');
        await ensureOpenNote(beta.page, 'SECRET BASE', 'client B');
        assert.equal(await alpha.page.locator('#locked-tab-overlay').isVisible(), false,
            'client A locked again after unlock');
        assert.equal(await beta.page.locator('#locked-tab-overlay').isVisible(), false,
            'client B locked again after unlock');
        assert.ok(await waitSaved(alpha.page, 20000), 'client A did not finish the unlock save');
        assert.ok(await waitSaved(beta.page, 20000), 'client B did not finish the unlock save');
        return { alpha, beta };
    } catch (error) {
        if (alpha) await alpha.context.close().catch(() => {});
        if (beta) await beta.context.close().catch(() => {});
        throw error;
    }
}

// Hold every Firestore Write stream request from this page. The first request
// resolves `firstWrite`; nothing is released until `release()` is called.
async function holdPendingWrites(page) {
    let started;
    const firstWrite = new Promise((done) => { started = done; });
    let openGate;
    const gate = new Promise((done) => { openGate = done; });
    let released = false;
    let seen = false;
    await page.route('**/Write/channel*', async (route) => {
        if (released) {
            await route.continue();
            return;
        }
        if (!seen) {
            seen = true;
            started();
        }
        await gate;
        await route.continue();
    });
    return {
        firstWrite,
        release() {
            released = true;
            openGate();
        }
    };
}

function unexpectedErrors(client) {
    const generic = client.errors.filter((error) => /status of (400|409)/.test(error));
    const unexpected = client.errors.filter((error) => !/status of (400|409)/.test(error));
    if (generic.length > client.state.conflicts) {
        unexpected.push(...generic.slice(client.state.conflicts));
    }
    return unexpected;
}

async function firstSaveCase(browser, baseUrl) {
    const token = newToken();
    let alpha;
    let beta;
    try {
        alpha = await openClient(browser, baseUrl, token);
        beta = await openClient(browser, baseUrl, token);
        await sleep(6000);
        await openNote(alpha.page);
        await openNote(beta.page);
        // Wait for the blank-note save so both clients are cloud-ready before
        // the simultaneous first text edit.
        assert.ok(await waitSaved(alpha.page, 10000), 'client A was not cloud-ready before the edit');
        assert.ok(await waitSaved(beta.page, 10000), 'client B was not cloud-ready before the edit');
        await appendText(alpha.page, 'ALPHA-FIRST');
        await appendText(beta.page, 'BETA-SECOND');
        assert.ok(await waitSaved(alpha.page), 'client A did not report a save');
        assert.ok(await waitSaved(beta.page), 'client B did not report a save');
        await alpha.page.bringToFront();

        let value = await waitForBoth(alpha.page, 'ALPHA-FIRST', 'BETA-SECOND', 15000);
        assert.equal(await beta.page.locator('#editor').inputValue(), value,
            'first-save clients did not converge');
        assert.equal(count(value, 'ALPHA-FIRST'), 1, `client A edit is missing or repeated: ${JSON.stringify(value)}`);
        assert.equal(count(value, 'BETA-SECOND'), 1, `client B edit is missing or repeated: ${JSON.stringify(value)}`);
        assert.deepEqual(unexpectedErrors(alpha), [], `client A page errors: ${alpha.errors.join(' | ')}`);
        assert.deepEqual(unexpectedErrors(beta), [], `client B page errors: ${beta.errors.join(' | ')}`);
        console.log('ok 1 - simultaneous first save keeps both edits');
    } finally {
        if (alpha) await alpha.context.close().catch(() => {});
        if (beta) await beta.context.close().catch(() => {});
        const cleaned = await deleteWorkspace(token);
        if (!cleaned) console.log('warning: first-save workspace was not deleted');
    }
}

async function secretCase(browser, baseUrl) {
    const token = newToken();
    let alpha;
    let beta;
    try {
        ({ alpha, beta } = await setupUnlockedSecretPair(browser, baseUrl, token));
        await appendText(alpha.page, ' ALPHA');
        await appendText(beta.page, ' BETA');

        await waitForBoth(alpha.page, 'ALPHA', 'BETA');
        // Both secret saves must reach the cloud before the clients are compared.
        assert.ok(await waitSaved(alpha.page, 20000), 'client A did not finish its secret save');
        assert.ok(await waitSaved(beta.page, 20000), 'client B did not finish its secret save');
        const value = await waitForBoth(alpha.page, 'ALPHA', 'BETA');
        assert.equal(await beta.page.locator('#editor').inputValue(), value,
            'unlocked secret clients did not converge');
        assert.equal(count(value, 'ALPHA'), 1, `secret A edit is missing or repeated: ${JSON.stringify(value)}`);
        assert.equal(count(value, 'BETA'), 1, `secret B edit is missing or repeated: ${JSON.stringify(value)}`);
        assert.deepEqual(unexpectedErrors(alpha), [], `client A page errors: ${alpha.errors.join(' | ')}`);
        assert.deepEqual(unexpectedErrors(beta), [], `client B page errors: ${beta.errors.join(' | ')}`);
        console.log('ok 2 - simultaneous unlocked secret edit keeps both edits');
    } finally {
        if (alpha) await alpha.context.close().catch(() => {});
        if (beta) await beta.context.close().catch(() => {});
        const cleaned = await deleteWorkspace(token);
        if (!cleaned) console.log('warning: secret workspace was not deleted');
    }
}

// Client A types. Its note body reaches the cloud, but the small follow-up save
// write is held at the network. While that write is pending, client B edits.
// A's cache must receive B's body, and A's editor must wait for A's own write to
// finish before it shows the edit. The edit must then appear exactly once.
async function pendingWriteCase(browser, baseUrl) {
    const token = newToken();
    let alpha;
    let beta;
    let releaseHeldWrite = () => {};
    try {
        alpha = await openClient(browser, baseUrl, token);
        beta = await openClient(browser, baseUrl, token);
        await sleep(6000);
        await openNote(alpha.page);
        await openNote(beta.page);
        assert.ok(await waitSaved(alpha.page), 'client A was not saved before the base text');
        assert.ok(await waitSaved(beta.page), 'client B was not saved before the base text');
        const alphaDeviceId = await alpha.page.evaluate(() => localStorage.getItem('quickpad_device_id') || '');
        assert.ok(alphaDeviceId, 'client A has no device id');
        await alpha.page.evaluate((workspaceToken) => {
            window.__qpTestSnap = null;
            firebase.firestore().collection('workspaces').doc(workspaceToken)
                .onSnapshot((snap) => {
                    const data = snap.data() || {};
                    const tab = data.tabs && data.tabs.main;
                    window.__qpTestSnap = {
                        pending: !!(snap.metadata && snap.metadata.hasPendingWrites),
                        writer: data.last_writer || '',
                        body: (tab && typeof tab.content === 'string') ? tab.content : ''
                    };
                });
        }, liveDocIdForToken(token));
        await alpha.page.evaluate(() => {
            const editor = document.getElementById('editor');
            editor.value = 'BASE TEXT';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.ok(await waitSaved(alpha.page), 'base text did not save');
        assert.ok(await waitForExactValue(beta.page, 'BASE TEXT'), 'client B did not load the base text');
        assert.ok(await waitSaved(beta.page), 'client B was not saved before the edit');
        // Let B's late save snapshots arrive before A starts a new edit.
        await sleep(3000);
        const baseSnap = await waitForSnapshot(alpha.page, (snap) => !!snap.body, 15000);
        assert.ok(baseSnap && baseSnap.body, 'client A has no cached base note');

        // Ordinary saves use Firestore's Write stream, not the transaction
        // commit endpoint. Holding every write after typing keeps this
        // client's save pending while its listen stream stays live.
        const hold = await holdPendingWrites(alpha.page);
        releaseHeldWrite = hold.release;

        await appendText(alpha.page, ' ALPHA');
        const heldInTime = await Promise.race([
            hold.firstWrite.then(() => true),
            sleep(12000).then(() => false)
        ]);
        assert.ok(heldInTime, 'client A did not issue a save to hold');

        // Wait until client A's own save update is in the cache and still
        // pending. Only then does the collaborator edit.
        const pendingSnap = await waitForSnapshot(alpha.page,
            (snap) => snap.pending && snap.writer === alphaDeviceId && snap.body !== baseSnap.body, 20000);
        assert.ok(pendingSnap && pendingSnap.pending && pendingSnap.writer === alphaDeviceId &&
            pendingSnap.body !== baseSnap.body, 'client A did not queue its new body as a pending save');
        const bodyBeforeEdit = pendingSnap.body;

        await appendText(beta.page, ' BETA');
        assert.ok(await waitSaved(beta.page), 'client B did not report a save');

        // Client A's cache must already hold B's body while its own write is
        // still pending, but the editor must not show the edit yet.
        const arrivedSnap = await waitForSnapshot(alpha.page,
            (snap) => snap.pending && snap.writer === alphaDeviceId && snap.body !== bodyBeforeEdit, 15000);
        assert.ok(arrivedSnap && arrivedSnap.body !== bodyBeforeEdit,
            'client A never received the collaborator body');
        await sleep(500);
        assert.equal(await isSaveInFlight(alpha.page), true, 'client A no longer had a save in flight');
        const beforeRelease = await alpha.page.locator('#editor').inputValue();
        assert.equal(beforeRelease, 'BASE TEXT ALPHA',
            `the collaborator edit was applied while the save was pending: ${JSON.stringify(beforeRelease)}`);

        releaseHeldWrite();
        releaseHeldWrite = () => {};
        assert.ok(await waitSaved(alpha.page, 20000), 'client A did not finish its held save');

        const afterRelease = await waitForBoth(alpha.page, 'ALPHA', 'BETA', 20000);
        assert.equal(count(afterRelease, 'ALPHA'), 1,
            `client A's edit is missing or repeated: ${JSON.stringify(afterRelease)}`);
        assert.equal(count(afterRelease, 'BETA'), 1,
            `the delayed collaborator edit is missing or repeated: ${JSON.stringify(afterRelease)}`);
        assert.ok(afterRelease.startsWith('BASE TEXT'),
            `the base text was lost: ${JSON.stringify(afterRelease)}`);
        assert.ok(afterRelease.length <= 'BASE TEXT ALPHA BETA'.length + 2,
            `the note grew after the delayed edit: ${JSON.stringify(afterRelease)}`);
        assert.ok(await waitForExactValue(beta.page, afterRelease, 15000),
            `clients did not converge after the pending save finished: ${JSON.stringify(await beta.page.locator('#editor').inputValue())}`);
        assert.deepEqual(unexpectedErrors(alpha), [], `client A page errors: ${alpha.errors.join(' | ')}`);
        assert.deepEqual(unexpectedErrors(beta), [], `client B page errors: ${beta.errors.join(' | ')}`);
        console.log('ok 3 - a collaborator edit waits for a pending save and is kept');
    } finally {
        releaseHeldWrite();
        if (alpha) await alpha.context.close().catch(() => {});
        if (beta) await beta.context.close().catch(() => {});
        const cleaned = await deleteWorkspace(token);
        if (!cleaned) console.log('warning: pending-save workspace was not deleted');
    }
}

// The pending-save rule must also cover an unlocked secret note. Its cloud
// body is sealed, but this client holds the pass and can read it. Client A's
// small follow-up save is held at the network. While it is pending, client B
// edits. A's cache must receive B's exact sealed body, and A's editor must
// wait for A's own write to finish before it shows the edit. Both changes
// must then survive exactly once.
async function secretPendingCase(browser, baseUrl) {
    const token = newToken();
    let alpha;
    let beta;
    let releaseHeldWrite = () => {};
    try {
        const workspaceId = token.split('_')[0];
        ({ alpha, beta } = await setupUnlockedSecretPair(browser, baseUrl, token));
        const alphaDeviceId = await alpha.page.evaluate(() => localStorage.getItem('quickpad_device_id') || '');
        assert.ok(alphaDeviceId, 'client A has no device id');
        await alpha.page.evaluate((workspaceToken) => {
            window.__qpTestSnap = null;
            window.__qpTestGuardDelays = [];
            firebase.firestore().collection('workspaces').doc(workspaceToken)
                .onSnapshot((snap) => {
                    const data = snap.data() || {};
                    const tabs = data.tabs || {};
                    const entry = Object.entries(tabs).find(([, tab]) => tab && tab.is_secret);
                    const tab = entry ? entry[1] : null;
                    window.__qpTestSnap = {
                        pending: !!(snap.metadata && snap.metadata.hasPendingWrites),
                        writer: data.last_writer || '',
                        secret: !!(tab && tab.is_secret),
                        tid: entry ? entry[0] : '',
                        body: tab ? String(tab.content || '') : ''
                    };
                });
        }, liveDocIdForToken(token));
        const baseSnap = await waitForSnapshot(alpha.page,
            (snap) => snap.secret && !!snap.tid && !!snap.body, 20000);
        assert.ok(baseSnap && baseSnap.secret && baseSnap.tid && baseSnap.body,
            'client A has no cached secret note');
        const secretTid = baseSnap.tid;

        const hold = await holdPendingWrites(alpha.page);
        releaseHeldWrite = hold.release;

        await appendText(alpha.page, ' ALPHA');
        const heldInTime = await Promise.race([
            hold.firstWrite.then(() => true),
            sleep(12000).then(() => false)
        ]);
        assert.ok(heldInTime, 'client A did not issue a secret save to hold');

        const pendingSnap = await waitForSnapshot(alpha.page,
            (snap) => snap.secret && snap.tid === secretTid && snap.pending &&
                snap.writer === alphaDeviceId && snap.body !== baseSnap.body, 20000);
        assert.ok(pendingSnap && pendingSnap.secret && pendingSnap.pending &&
            pendingSnap.writer === alphaDeviceId && pendingSnap.body !== baseSnap.body,
            'client A did not queue its secret body as a pending save');
        const bodyBeforeEdit = pendingSnap.body;
        const delayCountBeforeEdit = await alpha.page.evaluate(
            () => (window.__qpTestGuardDelays || []).length);

        await appendText(beta.page, ' BETA');
        assert.ok(await waitSaved(beta.page), 'client B did not report a secret save');

        // Read the cloud copy so the body that reaches A is known to be B's
        // sealed edit, not a second save from A with a fresh encryption IV.
        const cloudBody = await waitCloudSecretBody(token,
            (body) => !!body && body !== bodyBeforeEdit, 15000);
        assert.ok(cloudBody && cloudBody !== bodyBeforeEdit,
            'client B secret edit did not reach the cloud');
        const arrivedSnap = await waitForSnapshot(alpha.page,
            (snap) => snap.secret && snap.tid === secretTid && snap.pending &&
                snap.body === cloudBody, 15000);
        assert.ok(arrivedSnap && arrivedSnap.secret && arrivedSnap.pending &&
            arrivedSnap.body === cloudBody, 'client A never received the collaborator secret body');
        assert.equal(arrivedSnap.writer, alphaDeviceId,
            'the pending secret snapshot was not marked as this client\'s own write');
        let newDelays = [];
        const guardDeadline = Date.now() + 5000;
        while (Date.now() < guardDeadline) {
            const guardDelays = await alpha.page.evaluate(() => window.__qpTestGuardDelays || []);
            newDelays = Array.isArray(guardDelays) ? guardDelays.slice(delayCountBeforeEdit) : [];
            if (newDelays.some((entry) => entry && entry.secret &&
                entry.tid === secretTid && entry.sealed === cloudBody)) break;
            await sleep(100);
        }
        assert.ok(newDelays.some((entry) => entry && entry.secret &&
            entry.tid === secretTid && entry.sealed === cloudBody),
            'the pending-body guard did not delay the collaborator secret body');
        assert.equal(await alpha.page.locator('#locked-tab-overlay').isVisible(), false,
            'the secret note locked while its save was pending');
        assert.equal(await isSaveInFlight(alpha.page), true, 'client A no longer had a secret save in flight');
        const beforeRelease = await alpha.page.locator('#editor').inputValue();
        assert.equal(beforeRelease, 'SECRET BASE ALPHA',
            `the collaborator secret edit was applied while the save was pending: ${JSON.stringify(beforeRelease)}`);

        releaseHeldWrite();
        releaseHeldWrite = () => {};
        assert.ok(await waitSaved(alpha.page, 20000), 'client A did not finish its held secret save');

        const afterRelease = await waitForBoth(alpha.page, 'ALPHA', 'BETA', 20000);
        assert.equal(count(afterRelease, 'ALPHA'), 1,
            `client A's secret edit is missing or repeated: ${JSON.stringify(afterRelease)}`);
        assert.equal(count(afterRelease, 'BETA'), 1,
            `the delayed collaborator secret edit is missing or repeated: ${JSON.stringify(afterRelease)}`);
        assert.ok(afterRelease.startsWith('SECRET BASE'),
            `the secret base text was lost: ${JSON.stringify(afterRelease)}`);
        assert.ok(afterRelease.length <= 'SECRET BASE ALPHA BETA'.length + 2,
            `the secret note grew after the delayed edit: ${JSON.stringify(afterRelease)}`);
        assert.ok(await waitForExactValue(beta.page, afterRelease, 15000),
            `secret clients did not converge after the pending save: ${JSON.stringify(await beta.page.locator('#editor').inputValue())}`);
        assert.deepEqual(unexpectedErrors(alpha), [], `client A page errors: ${alpha.errors.join(' | ')}`);
        assert.deepEqual(unexpectedErrors(beta), [], `client B page errors: ${beta.errors.join(' | ')}`);
        console.log('ok 4 - a collaborator secret edit waits for a pending save and is kept');
    } finally {
        releaseHeldWrite();
        if (alpha) await alpha.context.close().catch(() => {});
        if (beta) await beta.context.close().catch(() => {});
        const cleaned = await deleteWorkspace(token);
        if (!cleaned) console.log('warning: secret pending-save workspace was not deleted');
    }
}

async function openUrlClient(browser, url) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await context.addInitScript(() => {
        const stub = {
            register: () => Promise.resolve({ addEventListener() {}, update() {} }),
            addEventListener() {},
            removeEventListener() {},
            getRegistration: () => Promise.resolve(undefined),
            getRegistrations: () => Promise.resolve([]),
            controller: null,
            ready: Promise.resolve({})
        };
        try {
            Object.defineProperty(navigator, 'serviceWorker', { get: () => stub, configurable: true });
        } catch {}
    });
    const page = await context.newPage();
    const errors = [];
    const writes = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
    });
    page.on('request', (request) => {
        if (/Firestore\/Write\/channel|:commit/.test(request.url())) {
            writes.push(`${request.method()} ${request.url()}`);
        }
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    return { context, page, errors, writes, state: { conflicts: 0 } };
}

// A view link must carry a separate key. It can read only the sealed snapshot,
// and an old link that carries an edit key must not open the live note.
async function readOnlyCase(browser, baseUrl) {
    const token = newToken();
    const prefix = token.split('_')[0];
    const editKey = token.slice(prefix.length + 1);
    const BASE = 'READ ONLY BASE';
    let alpha;
    let viewClient;
    let bypassClient;
    let oldClient;
    let protectedClient;
    let goneClient;
    let viewDocId = '';
    try {
        alpha = await openClient(browser, baseUrl, token);
        const brandVersion = ((await alpha.page.locator('.brand-ver-tag').textContent().catch(() => '')) || '').trim();
        assert.equal(brandVersion, 'v5.0', `the page did not show version v5.0: ${JSON.stringify(brandVersion)}`);
        await openNote(alpha.page);
        await alpha.page.evaluate((text) => {
            const editor = document.getElementById('editor');
            editor.value = text;
            editor.dispatchEvent(new Event('input', { bubbles: true }));
        }, BASE);
        assert.ok(await waitSaved(alpha.page, 20000), 'the view base note did not save');

        await alpha.page.click('#share-btn');
        await alpha.page.waitForSelector('#share-modal', { state: 'visible', timeout: 10000 });
        let viewUrl = '';
        const linkDeadline = Date.now() + 25000;
        while (Date.now() < linkDeadline) {
            viewUrl = await alpha.page.locator('#share-view-link').inputValue();
            if (viewUrl.includes('?view=')) break;
            await sleep(250);
        }
        if (!viewUrl.includes('?view=')) {
            const panel = await alpha.page.evaluate(() => ({
                view: document.getElementById('share-view-link')?.value || '',
                viewPlaceholder: document.getElementById('share-view-link')?.placeholder || '',
                edit: document.getElementById('share-edit-link')?.value || '',
                pass: !!document.getElementById('share-pass-checkbox')?.checked,
                modalHidden: document.getElementById('share-modal')?.classList.contains('hidden')
            })).catch(() => ({}));
            assert.fail(`the share panel did not create a view link: ${JSON.stringify(panel)} ` +
                `errors=${alpha.errors.join(' | ')}`);
        }
        assert.ok(!viewUrl.includes(editKey), 'the view link contains the edit key');
        const parsed = new URL(viewUrl);
        const viewKey = decodeURIComponent(parsed.hash.slice(1));
        assert.ok(viewKey && viewKey !== editKey, 'the view link has no separate view key');
        viewDocId = viewDocIdForToken(prefix, viewKey);
        assert.equal(parsed.searchParams.get('view'), viewDocId,
            'the view link does not use the view-key-derived document');
        const liveId = liveDocIdForToken(token);
        const beforeView = await readCloudWorkspaceDoc(liveId);
        assert.ok(beforeView, 'could not read the live workspace before the view test');

        viewClient = await openUrlClient(browser, viewUrl);
        await viewClient.page.waitForSelector('#editor', { state: 'visible', timeout: 60000 });
        let viewValue = '';
        const viewDeadline = Date.now() + 20000;
        while (Date.now() < viewDeadline) {
            viewValue = await viewClient.page.locator('#editor').inputValue().catch(() => '');
            if (viewValue === BASE) break;
            await sleep(250);
        }
        assert.equal(viewValue, BASE, `the read-only page did not show the snapshot: ${JSON.stringify(viewValue)}`);
        assert.equal(await viewClient.page.locator('#editor').evaluate(el => el.readOnly), true,
            'the view page editor is writable');
        await viewClient.page.locator('#editor').click();
        await viewClient.page.keyboard.type(' HACK');
        await sleep(1500);
        assert.equal(await viewClient.page.locator('#editor').inputValue(), BASE,
            'typing changed the read-only page');
        assert.deepEqual(viewClient.writes, [], 'the view page wrote to Firestore');
        const afterView = await readCloudWorkspaceDoc(liveId);
        assert.deepEqual(afterView && afterView.fields && afterView.fields.tabs || null,
            beforeView && beforeView.fields && beforeView.fields.tabs || null,
            'the view page changed the live note');
        assert.deepEqual(unexpectedErrors(viewClient), [], `view page errors: ${viewClient.errors.join(' | ')}`);

        // The old bypass: a fragment with the full edit token.
        bypassClient = await openUrlClient(browser,
            `${baseUrl}?view=${encodeURIComponent(prefix)}#${encodeURIComponent(token)}`);
        await bypassClient.page.waitForSelector('#editor', { state: 'visible', timeout: 60000 });
        await sleep(1000);
        const bypassValue = await bypassClient.page.locator('#editor').inputValue();
        assert.ok(!bypassValue.includes(BASE),
            `the full-token view link opened the note: ${JSON.stringify(bypassValue)}`);
        assert.equal(await bypassClient.page.locator('#editor').evaluate(el => el.readOnly), true,
            'the bypass page editor is writable');

        // The old view link: a fragment with only the edit key.
        oldClient = await openUrlClient(browser,
            `${baseUrl}?view=${encodeURIComponent(prefix)}#${encodeURIComponent(editKey)}`);
        await oldClient.page.waitForSelector('#editor', { state: 'visible', timeout: 60000 });
        await sleep(1000);
        const oldValue = await oldClient.page.locator('#editor').inputValue();
        assert.ok(!oldValue.includes(BASE),
            `the old edit-key view link opened the note: ${JSON.stringify(oldValue)}`);
        assert.equal(await oldClient.page.locator('#editor').evaluate(el => el.readOnly), true,
            'the old view page editor is writable');

        // A passcode-protected view link seals the view key, not the edit key.
        await alpha.page.locator('#share-pass-checkbox').check();
        let pass = '';
        const passDeadline = Date.now() + 10000;
        while (Date.now() < passDeadline) {
            pass = await alpha.page.locator('#share-pass-input').inputValue().catch(() => '');
            if (pass) break;
            await sleep(200);
        }
        assert.ok(pass, 'the protected share flow did not create a passcode');
        let protectedUrl = '';
        const protectedDeadline = Date.now() + 30000;
        while (Date.now() < protectedDeadline) {
            protectedUrl = await alpha.page.locator('#share-view-link').inputValue();
            if (protectedUrl.includes('protected=1')) break;
            await sleep(250);
        }
        assert.ok(protectedUrl.includes('protected=1'), 'the share panel did not create a protected view link');
        assert.ok(!protectedUrl.includes(editKey), 'the protected view link contains the edit key');
        protectedClient = await openUrlClient(browser, protectedUrl);
        await protectedClient.page.waitForSelector('#dialog-input', { state: 'visible', timeout: 30000 });
        await protectedClient.page.fill('#dialog-input', pass);
        await protectedClient.page.click('#dialog-confirm-btn');
        await protectedClient.page.waitForSelector('#editor', { state: 'visible', timeout: 60000 });
        let protectedValue = '';
        const protectedViewDeadline = Date.now() + 20000;
        while (Date.now() < protectedViewDeadline) {
            protectedValue = await protectedClient.page.locator('#editor').inputValue().catch(() => '');
            if (protectedValue === BASE) break;
            await sleep(250);
        }
        assert.equal(protectedValue, BASE,
            `the protected view page did not show the snapshot: ${JSON.stringify(protectedValue)}`);
        assert.equal(await protectedClient.page.locator('#editor').evaluate(el => el.readOnly), true,
            'the protected view page editor is writable');
        await protectedClient.page.locator('#editor').click();
        await protectedClient.page.keyboard.type(' HACK');
        await sleep(1000);
        assert.equal(await protectedClient.page.locator('#editor').inputValue(), BASE,
            'typing changed the protected view page');
        assert.deepEqual(protectedClient.writes, [], 'the protected view page wrote to Firestore');
        const afterProtected = await readCloudWorkspaceDoc(liveId);
        assert.deepEqual(afterProtected && afterProtected.fields && afterProtected.fields.tabs || null,
            beforeView && beforeView.fields && beforeView.fields.tabs || null,
            'the protected view page changed the live note');
        assert.deepEqual(unexpectedErrors(protectedClient), [],
            `protected view page errors: ${protectedClient.errors.join(' | ')}`);

        // A save in the editor must publish a new sealed snapshot to the open view page.
        await alpha.page.evaluate(() => {
            const editor = document.getElementById('editor');
            editor.value = 'READ ONLY BASE UPDATED';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.ok(await waitSaved(alpha.page, 20000), 'the updated view note did not save');
        let updatedValue = '';
        const updateDeadline = Date.now() + 20000;
        while (Date.now() < updateDeadline) {
            updatedValue = await viewClient.page.locator('#editor').inputValue().catch(() => '');
            if (updatedValue === 'READ ONLY BASE UPDATED') break;
            await sleep(250);
        }
        assert.equal(updatedValue, 'READ ONLY BASE UPDATED',
            'the view page did not receive the updated snapshot');

        // Burning the workspace clears the snapshot to null. The open view page
        // must drop the snapshot it shows, and a fresh open must say the same.
        const cleared = await patchCloudFields(viewDocId, { view: { nullValue: null } }, ['view']);
        assert.ok(cleared.ok, `could not clear the view snapshot: ${cleared.status}`);
        const goneMessage = 'no longer available';
        let goneValue = '';
        const goneDeadline = Date.now() + 15000;
        while (Date.now() < goneDeadline) {
            goneValue = await viewClient.page.locator('#editor').inputValue().catch(() => '');
            if (goneValue.includes(goneMessage)) break;
            await sleep(250);
        }
        assert.ok(goneValue.includes(goneMessage),
            `the open view page kept the cleared snapshot: ${JSON.stringify(goneValue)}`);
        goneClient = await openUrlClient(browser, viewUrl);
        await goneClient.page.waitForSelector('#editor', { state: 'visible', timeout: 60000 });
        let goneFresh = '';
        const freshDeadline = Date.now() + 15000;
        while (Date.now() < freshDeadline) {
            goneFresh = await goneClient.page.locator('#editor').inputValue().catch(() => '');
            if (goneFresh.includes(goneMessage)) break;
            await sleep(250);
        }
        assert.ok(goneFresh.includes(goneMessage),
            `a fresh open of the cleared view link did not report it: ${JSON.stringify(goneFresh)}`);
        assert.ok(!goneFresh.includes('READ ONLY BASE'),
            'the cleared view link still exposed the snapshot text');

        console.log('ok 5 - read-only links cannot edit or expose the live note');
    } finally {
        if (alpha) await alpha.context.close().catch(() => {});
        if (viewClient) await viewClient.context.close().catch(() => {});
        if (bypassClient) await bypassClient.context.close().catch(() => {});
        if (oldClient) await oldClient.context.close().catch(() => {});
        if (protectedClient) await protectedClient.context.close().catch(() => {});
        if (goneClient) await goneClient.context.close().catch(() => {});
        if (viewDocId) await deleteCloudWorkspaceDoc(viewDocId).catch(() => {});
        const cleaned = await deleteWorkspace(token);
        if (!cleaned) console.log('warning: read-only workspace was not deleted');
    }
}

async function patchCloudFields(workspaceId, fields, maskPaths) {
    const masks = maskPaths.map((path) => `updateMask.fieldPaths=${encodeURIComponent(path)}`).join('&');
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/workspaces/${encodeURIComponent(workspaceId)}?${masks}`;
    return fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
    });
}

// A workspace created before the live/view split lives at the bare id. On the
// first save the app must move every tab to the new live document, not just
// the tab that changed.
async function legacyMigrationCase(browser, baseUrl) {
    const token = newToken();
    const prefix = token.split('_')[0];
    const liveId = liveDocIdForToken(token);
    let alpha;
    try {
        alpha = await openClient(browser, baseUrl, token);
        await openNote(alpha.page);
        await alpha.page.evaluate(() => {
            const editor = document.getElementById('editor');
            editor.value = 'LEGACY BASE';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.ok(await waitSaved(alpha.page, 20000), 'the legacy base note did not save');

        const liveDoc = await readCloudWorkspaceDoc(liveId);
        assert.ok(liveDoc, 'could not read the live workspace');
        const fields = liveDoc.fields || {};
        const liveTabs = fields.tabs && fields.tabs.mapValue && fields.tabs.mapValue.fields;
        assert.ok(liveTabs && Object.keys(liveTabs).length > 0, 'the live workspace has no tabs');
        const sourceId = Object.keys(liveTabs)[0];
        const cloneId = 'legacy2';
        const legacyTabs = { ...liveTabs, [cloneId]: JSON.parse(JSON.stringify(liveTabs[sourceId])) };
        const order = (fields.tab_order && fields.tab_order.arrayValue && fields.tab_order.arrayValue.values || [])
            .map((value) => value.stringValue)
            .filter(Boolean);
        if (!order.includes(sourceId)) order.unshift(sourceId);
        if (!order.includes(cloneId)) order.push(cloneId);

        const patch = await patchCloudFields(prefix, {
            tabs: { mapValue: { fields: legacyTabs } },
            tab_order: { arrayValue: { values: order.map((id) => ({ stringValue: id })) } }
        }, ['tabs', 'tab_order']);
        if (patch.status === 403) {
            // The Firestore rules make the bare legacy id read-only, so a live
            // project cannot be seeded with a legacy workspace. That state can
            // only be prepared with the emulator (npm run test:rules). Report
            // a skip instead of a pass or a failure.
            console.log('skip 6 - legacy bare-id notes migrate without losing unedited tabs (live rules refuse legacy seeding)');
            return;
        }
        assert.ok(patch.ok, `could not seed the legacy workspace: ${patch.status} ${await patch.text()}`);
        const removed = await fetch(`https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/workspaces/${encodeURIComponent(liveId)}`, { method: 'DELETE' });
        assert.ok(removed.ok || removed.status === 404,
            `could not remove the live workspace for migration: ${removed.status}`);

        await alpha.page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
        const cardDeadline = Date.now() + 30000;
        let cardCount = 0;
        while (Date.now() < cardDeadline) {
            cardCount = await alpha.page.locator('.nh-card').count().catch(() => 0);
            if (cardCount >= 2) break;
            if (await alpha.page.locator('#editor').isVisible().catch(() => false)) {
                await alpha.page.click('#notes-home-btn').catch(() => {});
            }
            await sleep(500);
        }
        assert.ok(cardCount >= 2, `the legacy second note did not load (cards=${cardCount})`);

        await openNote(alpha.page);
        await appendText(alpha.page, ' MIGRATED');
        assert.ok(await waitSaved(alpha.page, 20000), 'the migrated note did not save');

        const migrated = await readCloudWorkspaceDoc(liveId);
        const migratedTabs = migrated && migrated.fields && migrated.fields.tabs && migrated.fields.tabs.mapValue && migrated.fields.tabs.mapValue.fields || {};
        assert.ok(migratedTabs[sourceId], 'the edited legacy tab is missing from the live note');
        assert.ok(migratedTabs[cloneId], 'an unedited legacy tab was lost during migration');
        console.log('ok 6 - legacy bare-id notes migrate without losing unedited tabs');
    } finally {
        if (alpha) await alpha.context.close().catch(() => {});
        const cleaned = await deleteWorkspace(token);
        if (!cleaned) console.log('warning: legacy workspace was not deleted');
    }
}

const cases = new Map([
    ['first-save', firstSaveCase],
    ['secret', secretCase],
    ['pending', pendingWriteCase],
    ['secret-pending', secretPendingCase],
    ['readonly', readOnlyCase],
    ['legacy-migration', legacyMigrationCase]
]);
const onlyCase = process.argv[2] || '';
if (onlyCase && !cases.has(onlyCase)) {
    throw new Error(`unknown case ${JSON.stringify(onlyCase)}; use one of: ${[...cases.keys()].join(', ')}`);
}

let server = null;
let browser = null;
try {
    server = await startServer();
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch();
    for (const [name, run] of cases) {
        if (!onlyCase || onlyCase === name) await run(browser, baseUrl);
    }
} finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise((done) => server.close(done));
}
