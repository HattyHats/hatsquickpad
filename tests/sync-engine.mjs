// Unit test for the pure helpers in sync-engine.js.
//
// Run with: node tests/sync-engine.mjs
//
// Covers the save status rules, countdown and word count formatting, view
// link expiry and the Markdown heading outline parser.

import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const QPSync = require('../sync-engine.js');

let checks = 0;
function check(name, fn) {
    fn();
    checks++;
    console.log(`ok ${checks} - ${name}`);
}

const token = 'ws-token';
const rev = 7;
const base = {
    status: 'settled',
    isReadOnly: false,
    isBurnMode: false,
    isDuressUnlocked: false,
    currentToken: token,
    revision: rev,
    localCheckpoint: null,
    cloudCheckpoint: null,
    online: true
};
const cp = (revision, ok = true, tok = token) => ({ token: tok, revision, ok });

check('synced needs the current cloud checkpoint', () => {
    const done = QPSync.evaluateSaveStatus({ ...base, localCheckpoint: cp(rev), cloudCheckpoint: cp(rev) });
    assert.equal(done.state, 'synced');
    assert.equal(done.label, 'Synced');
    const stale = QPSync.evaluateSaveStatus({ ...base, localCheckpoint: cp(rev), cloudCheckpoint: cp(rev - 1) });
    assert.equal(stale.state, 'local');
    assert.equal(stale.label, 'Saved on this device');
    const otherToken = QPSync.evaluateSaveStatus({ ...base, localCheckpoint: cp(rev, true, 'old'), cloudCheckpoint: cp(rev, true, 'old') });
    assert.equal(otherToken.state, 'unconfirmed');
});

check('settled without any checkpoint is never shown as synced', () => {
    const res = QPSync.evaluateSaveStatus({ ...base });
    assert.equal(res.state, 'unconfirmed');
    assert.equal(res.label, 'Save not confirmed');
});

check('local failure is reported instead of saved on device', () => {
    const res = QPSync.evaluateSaveStatus({ ...base, localCheckpoint: cp(rev, false) });
    assert.equal(res.state, 'not-saved');
    assert.equal(res.tone, 'error');
    const syncedWithFail = QPSync.evaluateSaveStatus({ ...base, localCheckpoint: cp(rev, false), cloudCheckpoint: cp(rev) });
    assert.equal(syncedWithFail.state, 'synced');
    assert.match(syncedWithFail.detail, /could not keep an offline copy/);
});

check('waiting state explains offline and local copy separately', () => {
    const offline = QPSync.evaluateSaveStatus({ ...base, status: 'waiting', online: false, localCheckpoint: cp(rev) });
    assert.equal(offline.state, 'waiting');
    assert.match(offline.detail, /offline/);
    assert.match(offline.detail, /saved on this device/);
    const error = QPSync.evaluateSaveStatus({ ...base, status: 'error', online: true });
    assert.equal(error.state, 'waiting');
    assert.equal(error.tone, 'error');
});

check('read-only, burn and quota states win over checkpoints', () => {
    const ro = QPSync.evaluateSaveStatus({ ...base, isReadOnly: true, cloudCheckpoint: cp(rev) });
    assert.equal(ro.state, 'readonly');
    const burn = QPSync.evaluateSaveStatus({ ...base, isBurnMode: true, cloudCheckpoint: cp(rev) });
    assert.equal(burn.state, 'stopped');
    const quota = QPSync.evaluateSaveStatus({ ...base, status: 'quota', localCheckpoint: cp(rev) });
    assert.equal(quota.state, 'quota');
    assert.equal(quota.label, 'Saved on this device');
});

check('editing state is not shown as saved', () => {
    const res = QPSync.evaluateSaveStatus({ ...base, status: 'editing', localCheckpoint: cp(rev), cloudCheckpoint: cp(rev) });
    assert.equal(res.state, 'editing');
    assert.equal(res.tone, 'saving');
});

check('countWords counts whitespace separated words', () => {
    assert.equal(QPSync.countWords(''), 0);
    assert.equal(QPSync.countWords('   \n\t '), 0);
    assert.equal(QPSync.countWords('one'), 1);
    assert.equal(QPSync.countWords('  one two\nthree\tfour  '), 4);
});

check('formatCountdown uses MM:SS then HH:MM:SS', () => {
    assert.equal(QPSync.formatCountdown(0), '00:00');
    assert.equal(QPSync.formatCountdown(-500), '00:00');
    assert.equal(QPSync.formatCountdown(59_999), '00:59');
    assert.equal(QPSync.formatCountdown(60_000), '01:00');
    assert.equal(QPSync.formatCountdown(3_599_000), '59:59');
    assert.equal(QPSync.formatCountdown(3_600_000), '01:00:00');
    assert.equal(QPSync.formatCountdown(90_061_000), '25:01:01');
});

check('formatTimeLeft uses short labels', () => {
    assert.equal(QPSync.formatTimeLeft(0), '0s');
    assert.equal(QPSync.formatTimeLeft(1500), '2s');
    assert.equal(QPSync.formatTimeLeft(59_001), '1m');
    assert.equal(QPSync.formatTimeLeft(59_000), '59s');
    assert.equal(QPSync.formatTimeLeft(60_000), '1m');
    assert.equal(QPSync.formatTimeLeft(3_599_000), '59m');
    assert.equal(QPSync.formatTimeLeft(3_600_000), '1h');
    assert.equal(QPSync.formatTimeLeft(18_300_000), '5h 05m');
    assert.equal(QPSync.formatTimeLeft(90_000_000), '1d 1h');
});

check('isViewLinkExpired only expires views with a positive past expiry', () => {
    const now = 10_000;
    assert.equal(QPSync.isViewLinkExpired(null, now), false);
    assert.equal(QPSync.isViewLinkExpired({}, now), false);
    assert.equal(QPSync.isViewLinkExpired({ expires_at: null }, now), false);
    assert.equal(QPSync.isViewLinkExpired({ expires_at: 0 }, now), false);
    assert.equal(QPSync.isViewLinkExpired({ expires_at: now + 1 }, now), false);
    assert.equal(QPSync.isViewLinkExpired({ expires_at: now }, now), false);
    assert.equal(QPSync.isViewLinkExpired({ expires_at: now - 1 }, now), true);
    assert.equal(QPSync.isViewLinkExpired({ expires_at: '5000' }, now), true);
});

check('parseMarkdownHeadings reads ATX headings outside fences', () => {
    const md = [
        '# Title',
        '',
        'Some text',
        '## Section **One**',
        '```md',
        '# not a heading',
        '```',
        '### `Code` [link](https://example.com)',
        '####### seven hashes',
        '#NoSpace',
        '   ~~~~',
        '## hidden in tilde fence',
        '   ~~~~',
        '###### Deep ###'
    ].join('\n');
    assert.deepEqual(QPSync.parseMarkdownHeadings(md), [
        { level: 1, text: 'Title', line: 0 },
        { level: 2, text: 'Section One', line: 3 },
        { level: 3, text: 'Code link', line: 7 },
        { level: 6, text: 'Deep', line: 13 }
    ]);
    assert.deepEqual(QPSync.parseMarkdownHeadings('plain text\r\n## CRLF heading'), [
        { level: 2, text: 'CRLF heading', line: 1 }
    ]);
    assert.deepEqual(QPSync.parseMarkdownHeadings(''), []);
});

console.log(`\n${checks} sync-engine checks passed.`);
