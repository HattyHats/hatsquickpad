// Password-protected notes stay open after unlock.
//
// A snapshot can arrive after the user unlocks a note. If its lock epoch is
// newer than the local copy, the old code locked the note again and dropped
// its sealed body. The next password attempt then failed with
// "encrypted vault payload is missing".
//
// Run with: node tests/lock-regression.mjs
// Needs: npm install (Playwright is a dev dependency).
//
// The test writes one temporary workspace to the live Firestore project and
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
const PASS = 'lock-regression-pass';
const SECRET = 'secret text that must stay visible after unlock';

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
const liveDocIdForToken = (value) => {
    const text = String(value);
    const sep = text.indexOf('_');
    if (sep < 0) return text;
    const prefix = text.slice(0, sep);
    const key = text.slice(sep + 1);
    const digest = createHash('sha256').update(`qp_live_doc|${prefix}|${key}`).digest('hex').slice(0, 40);
    return `${prefix}_${digest}`;
};
const token = `locktest${random()}${random()}_${random()}${random()}`;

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

const docUrl = () =>
    `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents/workspaces/${encodeURIComponent(liveDocIdForToken(token))}`;

async function readDoc() {
    const response = await fetch(docUrl());
    assert.ok(response.ok, `could not read the test workspace: ${response.status}`);
    return response.json();
}

async function patchLock(tid, epoch, name) {
    const fields = {
        lock_epoch: { integerValue: String(epoch) },
        name: { stringValue: name }
    };
    const body = {
        fields: {
            tabs: { mapValue: { fields: { [tid]: { mapValue: { fields } } } } },
            locked_tabs: { mapValue: { fields: { [tid]: { integerValue: String(epoch) } } } }
        }
    };
    const masks = [
        `tabs.${encodeURIComponent(tid)}.lock_epoch`,
        `tabs.${encodeURIComponent(tid)}.name`,
        `locked_tabs.${encodeURIComponent(tid)}`
    ];
    const url = `${docUrl()}?${masks.map((mask) => `updateMask.fieldPaths=${mask}`).join('&')}`;
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    assert.ok(response.ok, `could not patch the test lock: ${response.status} ${await response.text()}`);
}

async function deleteWorkspace() {
    // The bare id is legacy read-only: the deployed rules deny deleting it
    // (403), which is not a cleanup failure.
    const liveId = liveDocIdForToken(token);
    const ids = [liveId, token.split('_')[0]];
    let allDeleted = true;
    for (const workspaceId of [...new Set(ids)]) {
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

async function unlock(page) {
    assert.equal(await page.locator('#locked-tab-overlay').isVisible(), true, 'note should start locked');
    await page.fill('#locked-tab-pass-input', PASS);
    await page.click('#locked-tab-unlock-btn');
    await page.waitForSelector('#locked-tab-overlay', { state: 'hidden', timeout: 15000 });
    // The page CSP blocks eval-based waitForFunction, so poll the editor value.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if ((await page.inputValue('#editor')).includes(SECRET)) return;
        await sleep(250);
    }
    assert.fail('the unlocked note did not show its text');
}

let server = null;
let browser = null;
try {
    server = await startServer();
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch();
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
    let conflicts = 0;
    page.on('response', (response) => {
        if ((response.status() === 400 || response.status() === 409) &&
            response.url().includes(':commit')) conflicts++;
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
    });

    await page.goto(`${baseUrl}/#${token}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('.nh-card', { timeout: 60000 });
    await page.locator('.nh-card').first().click();
    await page.waitForSelector('#editor', { state: 'visible', timeout: 60000 });
    await page.waitForTimeout(1500);
    await page.locator('#editor').click();
    await page.keyboard.type(SECRET, { delay: 10 });
    await page.waitForTimeout(2500);

    await page.click('#notes-home-btn');
    await page.waitForSelector('.nh-card', { timeout: 10000 });
    await page.locator('.nh-card-menu').first().click();
    await page.click('#nmp-lock');
    await page.waitForSelector('#dialog-input', { state: 'visible', timeout: 10000 });
    await page.fill('#dialog-input', PASS);
    await page.click('#dialog-confirm-btn');
    await page.waitForSelector('#locked-tab-overlay', { state: 'visible', timeout: 15000 });
    // The lock save can take longer than the UI animation. Poll until the
    // cloud document has the locked note instead of waiting a fixed time.
    let serverTabs = {};
    let tid = null;
    const lockDeadline = Date.now() + 12000;
    while (Date.now() < lockDeadline) {
        const lockedDoc = await readDoc().catch(() => null);
        serverTabs = lockedDoc?.fields?.tabs?.mapValue?.fields || {};
        tid = Object.keys(serverTabs).find((key) => serverTabs[key].mapValue.fields.is_secret?.booleanValue);
        if (tid) break;
        await sleep(500);
    }
    assert.ok(tid, 'the test workspace must contain the locked note');
    const epoch = Number(serverTabs[tid].mapValue.fields.lock_epoch?.integerValue || 0);
    assert.ok(epoch > 0, 'the locked note must have a lock epoch');

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('.nh-card', { timeout: 60000 });
    await page.waitForTimeout(1800);
    await page.locator('.nh-card').first().click();
    await page.waitForTimeout(1200);
    await unlock(page);

    // A newer lock epoch and a changed name force the snapshot handler to run
    // again. This is the case that used to close the note a second after unlock.
    await patchLock(tid, epoch + 10000, 'renamed-by-server.txt');
    for (let step = 0; step < 12; step++) {
        await sleep(500);
        assert.equal(await page.locator('#locked-tab-overlay').isVisible(), false,
            `note locked again ${(step + 1) * 0.5}s after unlock`);
        const value = await page.inputValue('#editor');
        assert.ok(value.includes(SECRET), 'the unlocked note lost its text');
    }

    // Positive control: the forced snapshot really ran and renamed the note.
    await page.click('#notes-home-btn');
    await page.waitForSelector('.nh-card', { timeout: 10000 });
    const titles = await page.locator('.nh-card-title').allInnerTexts();
    assert.ok(titles.some((title) => title.includes('renamed by server')),
        `the forced snapshot was not applied; card titles: ${JSON.stringify(titles)}`);
    await page.locator('.nh-card').first().click();
    await page.waitForTimeout(800);
    assert.equal(await page.locator('#locked-tab-overlay').isVisible(), false,
        'the note locked again after the forced snapshot');

    // A second client unlocks the same protected note. Its edit must arrive.
    const contextB = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await contextB.addInitScript(() => {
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
    const pageB = await contextB.newPage();
    const errorsB = [];
    let conflictsB = 0;
    pageB.on('response', (response) => {
        if ((response.status() === 400 || response.status() === 409) &&
            response.url().includes(':commit')) conflictsB++;
    });
    pageB.on('pageerror', (error) => errorsB.push(error.message));
    pageB.on('console', (message) => {
        if (message.type() === 'error') errorsB.push(message.text());
    });
    await pageB.goto(`${baseUrl}/#${token}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await pageB.waitForSelector('.nh-card', { timeout: 60000 });
    await pageB.locator('.nh-card').first().click();
    await pageB.waitForTimeout(1000);
    await unlock(pageB);

    const COLLAB = ' COLLAB_EDIT';
    await page.locator('#editor').click();
    await page.keyboard.type(COLLAB, { delay: 20 });
    const collabDeadline = Date.now() + 15000;
    let valueB = '';
    while (Date.now() < collabDeadline) {
        valueB = await pageB.inputValue('#editor');
        if (valueB.includes(COLLAB)) break;
        await sleep(300);
    }
    assert.ok(valueB.includes(COLLAB), `the second client did not receive the edit: ${JSON.stringify(valueB)}`);
    const valueA = await page.inputValue('#editor');
    assert.equal(valueA.split(COLLAB).length - 1, 1, `the edit was repeated: ${JSON.stringify(valueA)}`);
    // Each rejected transaction commit is an expected retry and logs one
    // generic resource error. Count the retries; do not hide extra failures.
    const genericB = errorsB.filter((error) => /status of (400|409)/.test(error));
    const unexpectedB = errorsB.filter((error) => !/status of (400|409)/.test(error));
    if (genericB.length > conflictsB) unexpectedB.push(...genericB.slice(conflictsB));
    assert.deepEqual(unexpectedB, [], `client B page errors: ${errorsB.join(' | ')}`);
    await pageB.close();
    await contextB.close();

    // A normal edit and reload must keep both the text and the password.
    await page.locator('#editor').click();
    await page.keyboard.type(' edited', { delay: 10 });
    await page.waitForTimeout(3000);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('.nh-card', { timeout: 60000 });
    await page.waitForTimeout(1500);
    await page.locator('.nh-card').first().click();
    await page.waitForTimeout(1000);
    await unlock(page);
    // The cached copy can open first; wait for the cloud snapshot to arrive.
    const editDeadline = Date.now() + 15000;
    let sawEdit = false;
    while (Date.now() < editDeadline) {
        if ((await page.inputValue('#editor')).includes('edited')) { sawEdit = true; break; }
        await sleep(300);
    }
    assert.ok(sawEdit, 'the saved edit is missing after reload');

    const generic = errors.filter((error) => /status of (400|409)/.test(error));
    const unexpected = errors.filter((error) => !/status of (400|409)/.test(error));
    if (generic.length > conflicts) unexpected.push(...generic.slice(conflicts));
    assert.deepEqual(unexpected, [], `page errors: ${errors.join(' | ')}`);

    console.log('ok 1 - the note stays unlocked after a newer lock snapshot');
    console.log('ok 2 - a second unlocked client receives an edit exactly once');
    console.log('ok 3 - the note locks on reload and unlocks again');
} finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise((done) => server.close(done));
    const cleaned = await deleteWorkspace();
    console.log(cleaned ? 'test workspace deleted' : 'warning: test workspace was not deleted');
}
