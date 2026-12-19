// Two real browser clients edit the same note at the same time.
//
// Run with: node tests/two-clients.mjs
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

async function openWorkspace(browser, baseUrl, token) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    // The page owns an auto-reload on service-worker change. The test needs no
    // worker, so replace the API with a quiet stub.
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
    const conflicts = { count: 0 };
    page.on('response', (response) => {
        // Firestore retries a transaction on a version conflict. The SDK logs
        // the rejected commit as a generic 400 or 409 resource error; that
        // retry is expected and is not an application error.
        if ((response.status() === 400 || response.status() === 409) &&
            response.url().includes(':commit')) conflicts.count++;
    });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(`${baseUrl}/#${token}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    try {
        await page.waitForSelector('.nh-card', { timeout: 60000 });
    } catch (error) {
        const state = await page.evaluate(() => ({
            title: document.title,
            bodyClass: document.body.className,
            splash: document.getElementById('splash-screen')?.style.display,
            text: document.body.innerText.slice(0, 300)
        })).catch(() => ({}));
        console.error('page did not show the notes grid:', state, errors);
        throw error;
    }
    await page.locator('.nh-card').first().click();
    await page.waitForSelector('#editor', { state: 'visible', timeout: 60000 });
    await page.waitForTimeout(1500);
    return { context, page, errors, conflicts };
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

const count = (text, part) => text.split(part).length - 1;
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
const token = `twoclienttest${random()}${random()}_${random()}${random()}`;
const A_TEXT = 'AAAAA one two three';
const B_TEXT = 'BBBBB four five six';

let server = null;
let browser = null;
try {
    server = await startServer();
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    browser = await chromium.launch();

    const alpha = await openWorkspace(browser, baseUrl, token);
    const beta = await openWorkspace(browser, baseUrl, token);
    // Let both listeners receive the empty initial snapshot before the first
    // simultaneous edit. Without this, one client's first save can race its
    // own initial snapshot on a cold connection.
    await sleep(4000);

    // Both clients type into the same note at the same moment.
    await alpha.page.locator('#editor').click();
    await beta.page.locator('#editor').click();
    await Promise.all([
        alpha.page.keyboard.type(A_TEXT, { delay: 35 }),
        beta.page.keyboard.type(B_TEXT, { delay: 35 })
    ]);

    // Wait until both clients show the same note and both texts are present once.
    const deadline = Date.now() + 30000;
    let alphaValue = '';
    let betaValue = '';
    while (Date.now() < deadline) {
        alphaValue = await alpha.page.locator('#editor').inputValue();
        betaValue = await beta.page.locator('#editor').inputValue();
        if (alphaValue === betaValue &&
            count(alphaValue, A_TEXT) === 1 &&
            count(alphaValue, B_TEXT) === 1) break;
        await sleep(500);
    }

    assert.equal(alphaValue, betaValue, `clients did not converge:\nA=${JSON.stringify(alphaValue)}\nB=${JSON.stringify(betaValue)}`);
    assert.equal(count(alphaValue, A_TEXT), 1, `client A text is missing or repeated: ${JSON.stringify(alphaValue)}`);
    assert.equal(count(alphaValue, B_TEXT), 1, `client B text is missing or repeated: ${JSON.stringify(alphaValue)}`);
    assert.ok(alphaValue.length <= A_TEXT.length + B_TEXT.length + 5,
        `note is longer than both clients typed: ${alphaValue.length} chars`);

    // Nothing more may arrive after the clients settle.
    await sleep(5000);
    const settled = await alpha.page.locator('#editor').inputValue();
    assert.equal(settled, alphaValue, `note kept growing after the clients settled: ${JSON.stringify(settled)}`);

    const appErrors = (client) => {
        const unexpected = client.errors.filter(error => !/status of (400|409)/.test(error));
        const generic400 = client.errors.filter(error => /status of (400|409)/.test(error));
        // One console message per rejected transaction commit is expected. More
        // generic 400 messages mean a different request failed.
        if (generic400.length > client.conflicts.count) {
            unexpected.push(...generic400.slice(client.conflicts.count));
        }
        return unexpected;
    };
    assert.deepEqual(appErrors(alpha), [], `client A page errors: ${alpha.errors.join(' | ')}`);
    assert.deepEqual(appErrors(beta), [], `client B page errors: ${beta.errors.join(' | ')}`);

    console.log('ok 1 - two clients converged to the same note');
    console.log('ok 2 - both clients\' text is present exactly once');
    console.log('ok 3 - the note did not grow after the clients settled');
    console.log(`\nfinal note: ${JSON.stringify(alphaValue)}`);
} finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise((done) => server.close(done));
    const cleaned = await deleteWorkspace(token);
    console.log(cleaned ? 'test workspace deleted' : 'warning: test workspace was not deleted');
}
