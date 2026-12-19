// Firestore rules test for QuickPad v5.0.
//
// Run: npm run test:rules
// Needs: Java 11+ and the firebase-tools dev dependency.
//
// The test starts with `firebase emulators:exec`, so it uses a local Firestore
// emulator and the rules in firestore.rules. It does not touch the live project.
//
// Terms:
//   bare id  = the old workspace id (legacy read-only)
//   live id  = <prefix>_<sha256(edit key)>
//   view id  = <prefix>_view_<sha256(view key)>
//
// A client that knows only the bare id can read the old legacy document, but
// it cannot form either one-way id. It cannot write or delete the bare id, the
// live document, or the view document. A guessed one-way id is a different
// document and does not change the real note or snapshot.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

const PROJECT = process.env.GCLOUD_PROJECT || 'demo-quickpad';
const HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const BASE = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const ADMIN_HEADERS = {
    'Content-Type': 'application/json',
    // The Firestore emulator treats this token as the admin bypass.
    Authorization: 'Bearer owner'
};
const CLIENT_HEADERS = { 'Content-Type': 'application/json' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const random = () => randomBytes(12).toString('hex');
const sha = (value) => createHash('sha256').update(value).digest('hex');
const text = (value) => ({ stringValue: value });
const map = (fields) => ({ mapValue: { fields } });

async function call(method, path, body, admin = false) {
    const response = await fetch(`${BASE}${path}`, {
        method,
        headers: admin ? ADMIN_HEADERS : CLIENT_HEADERS,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const raw = await response.text();
    let json = null;
    try { json = JSON.parse(raw); } catch {}
    return { status: response.status, json, raw };
}

function expect(result, status, label) {
    assert.equal(result.status, status,
        `${label}: expected ${status}, got ${result.status} ${result.raw}`);
    return result;
}

function expectDenied(result, label) {
    // A rules evaluation error also returns 403. Require a real permission
    // denial and reject the error text that a broken rules function produces.
    assert.equal(result.status, 403,
        `${label}: expected 403, got ${result.status} ${result.raw}`);
    assert.ok(!/Function not found|Unknown function|Invalid function/i.test(result.raw),
        `${label}: rules error: ${result.raw}`);
}

async function adminCreate(collection, id, fields) {
    const path = `/${collection}?documentId=${encodeURIComponent(id)}`;
    return expect(await call('POST', path, { fields }, true), 200,
        `admin create ${collection}/${id}`);
}

const tabContent = (result) => result.json
    .fields.tabs.mapValue.fields.main.mapValue.fields.content.stringValue;

async function main() {
    // Wait for the emulator to accept requests.
    for (let attempt = 0; attempt < 40; attempt++) {
        try {
            const probe = await call('GET', '/workspaces/__probe__', undefined, true);
            if (probe.status === 200 || probe.status === 404) break;
        } catch {}
        await sleep(250);
    }

    const prefix = `ruletest${random()}`;
    const editKey = random();
    const viewKey = random();
    const liveId = `${prefix}_${sha(`qp_live_doc|${prefix}|${editKey}`).slice(0, 40)}`;
    const viewId = `${prefix}_view_${sha(`qp_view_doc|${prefix}|${viewKey}`).slice(0, 40)}`;
    const LEGACY = 'LEGACY CIPHERTEXT';
    const LIVE = 'LIVE NOTE CIPHERTEXT';
    const VIEW = 'SEALED VIEW SNAPSHOT';

    await adminCreate('workspaces', prefix, {
        tabs: map({ main: map({ content: text(LEGACY) }) })
    });
    await adminCreate('workspaces', liveId, {
        tabs: map({ main: map({ content: text(LIVE) }) }),
        view_key: text('sealed-view-key'),
        last_writer: text('owner')
    });
    await adminCreate('workspaces', viewId, {
        view: map({ payload: text(VIEW), updated_at: { integerValue: '1' } })
    });
    await adminCreate(`workspaces/${liveId}/strokes`, 'stroke1', {
        tabId: text('main'),
        payload: text('sealed-stroke')
    });
    console.log('ok 1 - bare, live, and view documents are seeded');

    // The known bare id returns its legacy document only. It must not expose
    // the live note, the live view key, or the view snapshot.
    const bare = expect(await call('GET', `/workspaces/${prefix}`), 200, 'bare legacy read');
    assert.equal(tabContent(bare), LEGACY, 'the bare document changed');
    assert.ok(!bare.json.fields.view, 'the bare document exposed the view snapshot');
    assert.ok(!bare.json.fields.view_key, 'the bare document exposed the live view key');
    assert.notEqual(liveId, prefix, 'the live id must differ from the bare id');
    assert.notEqual(viewId, prefix, 'the view id must differ from the bare id');
    console.log('ok 2 - the known bare id returns only the legacy document');

    // A known bare id cannot create, update, delete, or list workspaces.
    expectDenied(await call('PATCH', `/workspaces/${prefix}?updateMask.fieldPaths=tabs`, {
        fields: { tabs: map({ hacked: map({ content: text('HACKED') }) }) }
    }), 'bare update');
    expectDenied(await call('DELETE', `/workspaces/${prefix}`), 'bare delete');
    const bareNewId = prefix + 'new';
    expectDenied(await call('POST', `/workspaces?documentId=${encodeURIComponent(bareNewId)}`, {
        fields: { tabs: map({ main: map({ content: text('HACKED') }) }) }
    }), 'bare create');
    expect(await call('GET', `/workspaces/${bareNewId}`, undefined, true), 404,
        'a denied bare create left no document');
    expectDenied(await call('GET', '/workspaces'), 'workspace list');
    const bareAgain = expect(await call('GET', `/workspaces/${prefix}`), 200, 'bare read after attacks');
    assert.equal(tabContent(bareAgain), LEGACY, 'a bare write changed the legacy document');
    console.log('ok 3 - the bare id cannot create, update, delete, or list');

    // Guessed one-way ids are different documents. They cannot read the real
    // note or snapshot, and they cannot change them.
    const guessedLiveId = `${prefix}_${'0'.repeat(40)}`;
    const guessedViewId = `${prefix}_view_${'0'.repeat(40)}`;
    expect(await call('GET', `/workspaces/${guessedLiveId}`), 404, 'guessed live read');
    expect(await call('GET', `/workspaces/${guessedViewId}`), 404, 'guessed view read');
    // A guessed live id is a new live-capability document, not the real one.
    expect(await call('PATCH', `/workspaces/${guessedLiveId}?updateMask.fieldPaths=tabs`, {
        fields: { tabs: map({ guessed: map({ content: text('GUESSED') }) }) }
    }), 200, 'guessed live write creates a separate doc');
    expect(await call('DELETE', `/workspaces/${guessedLiveId}`), 200,
        'guessed live delete removes only the separate doc');
    // A guessed view id can hold a separate snapshot, never the real one.
    expect(await call('PATCH', `/workspaces/${guessedViewId}?updateMask.fieldPaths=view`, {
        fields: { view: map({ payload: text('GUESSED VIEW') }) }
    }), 200, 'guessed view write creates a separate doc');
    const liveAfterGuess = expect(await call('GET', `/workspaces/${liveId}`, undefined, true), 200,
        'admin live read after guessed ids');
    assert.equal(tabContent(liveAfterGuess), LIVE, 'a guessed live id changed the real note');
    const viewAfterGuess = expect(await call('GET', `/workspaces/${viewId}`, undefined, true), 200,
        'admin view read after guessed ids');
    assert.equal(viewAfterGuess.json.fields.view.mapValue.fields.payload.stringValue, VIEW,
        'a guessed view id changed the real snapshot');
    console.log('ok 4 - guessed ids do not read or change the real live note or view snapshot');

    // The live id is the capability. It can read and update the live document.
    const liveRead = expect(await call('GET', `/workspaces/${liveId}`), 200, 'live link read');
    assert.equal(tabContent(liveRead), LIVE, 'the live link read the wrong content');
    expect(await call('PATCH', `/workspaces/${liveId}?updateMask.fieldPaths=tabs`, {
        fields: { tabs: map({ main: map({ content: text('LIVE UPDATED') }) }) }
    }), 200, 'live link update');
    const liveUpdated = expect(await call('GET', `/workspaces/${liveId}`, undefined, true), 200,
        'admin live read after update');
    assert.equal(tabContent(liveUpdated), 'LIVE UPDATED', 'the live link update did not apply');
    console.log('ok 5 - the live id can read and update the live document');

    // The view id can read and change only its view snapshot.
    const viewRead = expect(await call('GET', `/workspaces/${viewId}`), 200, 'view link read');
    assert.equal(viewRead.json.fields.view.mapValue.fields.payload.stringValue, VIEW);
    expect(await call('PATCH', `/workspaces/${viewId}?updateMask.fieldPaths=view`, {
        fields: { view: map({ payload: text('VIEW UPDATED'), updated_at: { integerValue: '2' } }) }
    }), 200, 'view link update');
    expectDenied(await call('PATCH', `/workspaces/${viewId}?updateMask.fieldPaths=tabs`, {
        fields: { tabs: map({ main: map({ content: text('NOT ALLOWED') }) }) }
    }), 'view tabs update');
    expectDenied(await call('DELETE', `/workspaces/${viewId}`), 'view delete');

    const newViewId = `${prefix}_view_${'1'.repeat(40)}`;
    expect(await call('POST', `/workspaces?documentId=${encodeURIComponent(newViewId)}`, {
        fields: { view: map({ payload: text('NEW VIEW') }) }
    }), 200, 'view create with only view');
    const badViewId = `${prefix}_view_${'2'.repeat(40)}`;
    expectDenied(await call('POST', `/workspaces?documentId=${encodeURIComponent(badViewId)}`, {
        fields: { tabs: map({ main: map({ content: text('NOT ALLOWED') }) }) }
    }), 'view create with tabs');
    expect(await call('GET', `/workspaces/${badViewId}`, undefined, true), 404,
        'a denied view create left no document');
    console.log('ok 6 - the view id can change only the view snapshot');

    // Strokes need the live id. The bare id cannot read or create strokes.
    expect(await call('GET', `/workspaces/${liveId}/strokes/stroke1`), 200, 'live stroke read');
    expectDenied(await call('GET', `/workspaces/${prefix}/strokes/stroke1`), 'bare stroke read');
    const badStrokeId = 'badstroke';
    expectDenied(await call('POST', `/workspaces/${prefix}/strokes?documentId=${encodeURIComponent(badStrokeId)}`, {
        fields: { payload: text('NOT ALLOWED') }
    }), 'bare stroke create');
    expect(await call('GET', `/workspaces/${prefix}/strokes/${badStrokeId}`, undefined, true), 404,
        'a denied bare stroke create left no document');
    console.log('ok 7 - strokes are allowed only under the live id');

    // The live id can delete its own document. The view delete stays denied.
    expect(await call('DELETE', `/workspaces/${liveId}`), 200, 'live link delete');
    expect(await call('GET', `/workspaces/${liveId}`, undefined, true), 404, 'live deleted');
    console.log('ok 8 - the live id can delete its own document');

    const burnId = 'bn' + random();
    const burnPath = '/burn_notes/' + burnId;
    expect(await call('POST', '/burn_notes?documentId=' + burnId, {
        fields: { content: text('sealed note') }
    }), 200, 'create burn note');
    expectDenied(await call('PATCH', burnPath, {
        fields: { content: text('replacement') }
    }), 'overwrite burn note');
    expectDenied(await call('GET', '/burn_notes'), 'list burn notes');
    assert.equal(expect(await call('GET', burnPath), 200, 'read burn note').json.fields.content.stringValue, 'sealed note');
    expect(await call('DELETE', burnPath), 200, 'consume burn note');
    expect(await call('GET', burnPath), 404, 'burn note removed');
    console.log('ok 9 - burn notes cannot be listed or overwritten');

    console.log('\nAll Firestore rules checks passed.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
