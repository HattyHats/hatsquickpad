// Regression test for the note body merge in app.js.
//
// Run with: node tests/merge-regression.mjs
//
// The sync code lives inside the browser bundle. This test extracts the same
// functions the app calls and checks the failures that made a note repeat
// itself:
//   1. repeated cloud snapshots must not grow the note;
//   2. a collaborator's insertion must not be dropped.

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const appSource = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fpStart = appSource.indexOf('function contentFingerprint');
const fpEnd = appSource.indexOf('function rememberSentBody');
const mergeStart = appSource.indexOf('function computeChange');
const mergeEnd = appSource.indexOf('// --- Unified Zero-Trace Burn Teardown ---');
assert.ok(fpStart > 0 && fpEnd > fpStart, 'app.js must contain contentFingerprint');
assert.ok(mergeStart > 0 && mergeEnd > mergeStart, 'app.js must contain the merge functions');

const factory = new Function(`
${appSource.slice(fpStart, fpEnd)}
${appSource.slice(mergeStart, mergeEnd)}
    return {
        contentFingerprint,
        isStaleSelfEchoBody,
        shouldDelayPendingBody,
        computeChange,
        keepSharedMergeBase,
        mergeConcurrentEdits,
        mergeRemoteSnapshot
    };`);
const {
    contentFingerprint,
    isStaleSelfEchoBody,
    shouldDelayPendingBody,
    computeChange,
    keepSharedMergeBase,
    mergeConcurrentEdits,
    mergeRemoteSnapshot
} = factory();

let checks = 0;
function check(name, fn) {
    fn();
    checks++;
    console.log(`ok ${checks} - ${name}`);
}

// 1. The app's snapshot guard must stop the same cloud body from being merged
//    twice. This case grows when the guard is removed:
//    "baaaXXaaba" -> "baaaaaaXXaaba".
check('repeated snapshots keep the note length stable', () => {
    const base = 'baaab\n\nba';
    const local = 'bXXaaba';
    const remote = 'baaaaaab\n\nba';
    const memo = {};

    let text = local;
    const lengths = [];
    for (let i = 0; i < 25; i++) {
        text = mergeRemoteSnapshot('main', base, text, remote, text.length, memo).text;
        lengths.push(text.length);
    }
    assert.equal(new Set(lengths).size, 1,
        `note grew on repeated snapshots: ${lengths.join(' -> ')}`);
});

// 2. The merge itself must not grow the historic duplication case, even when
//    the snapshot guard is not involved.
check('merge stays stable on the historic growth case', () => {
    const base = '\ncbbac\n';
    const local = '\ncbbabbc';
    const remote = '\ncbXXccbac\n';
    let text = local;
    const lengths = [];
    for (let i = 0; i < 25; i++) {
        text = mergeConcurrentEdits(base, text, remote, text.length).text;
        lengths.push(text.length);
    }
    assert.equal(new Set(lengths).size, 1,
        `merge grew on repeated input: ${lengths.join(' -> ')}`);
});

// 3. A collaborator's insertion must survive a local rewrite.
check('collaborator insertion survives a local rewrite', () => {
    const base = '\nb';
    const local = 'XXX';       // local user replaced the whole note
    const remote = 'bbb\nb';   // collaborator inserted "bbb" at the start
    const merged = mergeRemoteSnapshot('main', base, local, remote, local.length, {}).text;
    assert.ok(merged.includes('bbb'), `collaborator text was dropped: ${JSON.stringify(merged)}`);
});

// 4. A collaborator's appended text must not be repeated.
check('collaborator append appears once', () => {
    const base = 'hello';
    const local = 'hello local';
    const remote = 'hello remote';
    const memo = {};
    let text = local;
    for (let i = 0; i < 10; i++) {
        text = mergeRemoteSnapshot('main', base, text, remote, text.length, memo).text;
    }
    assert.equal((text.match(/remote/g) || []).length, 1,
        `collaborator text was repeated: ${JSON.stringify(text)}`);
});

// 5. A collaborator's deletion must be applied when the text is untouched.
check('collaborator deletion is applied', () => {
    const base = 'keep this remove-me keep that';
    const local = `${base} local tail`;
    const remote = 'keep this  keep that';
    const merged = mergeRemoteSnapshot('main', base, local, remote, local.length, {}).text;
    assert.ok(!merged.includes('remove-me'), `deletion was ignored: ${JSON.stringify(merged)}`);
    assert.ok(merged.includes('local tail'), `local text was lost: ${JSON.stringify(merged)}`);
});

// 6. A late echo of an older save from this device must be recognised.
check('late self echo is detected', () => {
    const sent = [contentFingerprint('older body')];
    assert.equal(isStaleSelfEchoBody('older body', 'newer body', true, false, sent), true);
    assert.equal(isStaleSelfEchoBody('newer body', 'newer body', true, false, sent), false);
    assert.equal(isStaleSelfEchoBody('remote body', 'local body', false, false, sent), false);
    assert.equal(isStaleSelfEchoBody('older body', 'newer body', true, true, sent), false);
});

// 7. Deterministic fuzz: every insertion-only remote change is kept exactly
//    once, and a repeated snapshot does not grow the text.
check('fuzz: insertion-only changes are kept and are stable', () => {
    let seed = 0x5eed1234;
    const rand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };
    const edit = (base) => {
        let out = base;
        const ops = 1 + Math.floor(rand() * 2);
        for (let k = 0; k < ops; k++) {
            const pos = Math.floor(rand() * (out.length + 1));
            if (rand() < 0.75) {
                const chars = ['a', 'b', 'c', '\n', 'X'];
                const ins = chars[Math.floor(rand() * chars.length)].repeat(1 + Math.floor(rand() * 3));
                out = out.slice(0, pos) + ins + out.slice(pos);
            } else {
                const len = 1 + Math.floor(rand() * Math.min(4, out.length - pos));
                if (len > 0) out = out.slice(0, pos) + out.slice(pos + len);
            }
        }
        return out;
    };
    const randBase = () => {
        const chars = ['a', 'b', 'c', '\n'];
        let out = '';
        const len = Math.floor(rand() * 12);
        for (let i = 0; i < len; i++) out += chars[Math.floor(rand() * chars.length)];
        return out;
    };

    for (let i = 0; i < 3000; i++) {
        const base = randBase();
        const local = edit(base);
        const remote = edit(base);
        const change = computeChange(base, remote);
        if (!change || change.delCount !== 0 || !change.insertedText) continue;

        const memo = {};
        const merged = mergeRemoteSnapshot('main', base, local, remote, local.length, memo).text;
        assert.ok(merged.includes(change.insertedText),
            `remote insertion dropped: base=${JSON.stringify(base)} local=${JSON.stringify(local)} remote=${JSON.stringify(remote)}`);
        const again = mergeRemoteSnapshot('main', base, merged, remote, merged.length, memo).text;
        assert.equal(again, merged,
            `repeated snapshot changed the note: ${JSON.stringify(merged)} -> ${JSON.stringify(again)}`);
    }
});

// 8. A clean local note must still accept a collaborator deletion.
check('clean local note accepts a collaborator deletion', () => {
    const base = 'keep this remove-me keep that';
    const local = base;
    const remote = 'keep this  keep that';
    const start = keepSharedMergeBase(base, local, remote);
    const merged = mergeConcurrentEdits(start, local, remote, local.length).text;
    assert.equal(merged, remote, `deletion was rejected: ${JSON.stringify(merged)}`);
});

// 9. A clean local note must still accept a collaborator rewrite.
check('clean local note accepts a collaborator rewrite', () => {
    const base = 'hello world';
    const local = base;
    const remote = 'hi';
    const start = keepSharedMergeBase(base, local, remote);
    const merged = mergeConcurrentEdits(start, local, remote, local.length).text;
    assert.equal(merged, 'hi', `rewrite was mixed with the old text: ${JSON.stringify(merged)}`);
});

// 10. When the other side's new text was chosen as the base by mistake, the
// shared prefix must still keep both edits.
check('other side text is not used as a shared base', () => {
    const chosenBase = 'SECRET BASE ALPHA';
    const local = 'SECRET BASE BETA';
    const remote = 'SECRET BASE ALPHA';
    const start = keepSharedMergeBase(chosenBase, local, remote);
    const merged = mergeConcurrentEdits(start, local, remote, local.length).text;
    assert.equal(merged.split('ALPHA').length - 1, 1, `remote edit missing: ${JSON.stringify(merged)}`);
    assert.equal(merged.split('BETA').length - 1, 1, `local edit missing: ${JSON.stringify(merged)}`);
});

// 11. The pending-body guard must cover readable notes. A locked secret note
// has no readable body and must keep its lock path.
check('pending body guard covers normal and unlocked secret notes', () => {
    const input = (extra = {}) => ({
        isSecret: false,
        hasSecretPass: false,
        hasPendingWrites: true,
        isSelfWriter: true,
        isInitialLoad: false,
        content: 'new body',
        localContent: 'old body',
        ...extra
    });
    assert.equal(shouldDelayPendingBody(input()), true, 'normal note must wait');
    assert.equal(shouldDelayPendingBody(input({ isSecret: true, hasSecretPass: true })), true,
        'unlocked secret note must wait');
    assert.equal(shouldDelayPendingBody(input({ isSecret: true, hasSecretPass: false })), false,
        'locked secret note must keep its lock path');
    assert.equal(shouldDelayPendingBody(input({ hasPendingWrites: false })), false,
        'confirmed snapshot must apply');
    assert.equal(shouldDelayPendingBody(input({ content: 'same body', localContent: 'same body' })), false,
        'unchanged body must apply');
});

console.log(`\n${checks} merge checks passed.`);
