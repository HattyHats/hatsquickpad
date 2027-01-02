// Offline regression checks for the app's closure-private persistence and messaging code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
global.CryptoJS = require('../vendor/crypto-js.min.js');
const QP = require('../qp-crypto.js');
const source = read('app.js');
const functions = [
    'snapshotDeadline','writeCredential','commitment','addReceipt','authorizeEdit','writeView',
    'ensureTabOrder','publishViewSnapshot','buildViewPayload','deriveViewDocId','changeNoteLink','commitNoteView','revokeWorkspaceViewLink','applyViewPayload',
    'verifyScreenPass', 'idleLockDue', 'nextVersions', 'restoreQuickPadBackup', 'cardSyncLabel', 'validCachedTabs', 'foreignCachedRows', 'noteDisplayTitle', 'noteDisplayPreview', 'loadRecentWorkspaces', 'updateRecentWorkspaces', 'workspaceLinkToken', 'workspaceDirectoryKey', 'saveWorkspaceDirectoryLink', 'clearWorkspaceDirectory', 'listWorkspaceDirectory', 'buildTabsSnapshotCore', 'buildSanitizedTabsSnapshot', 'serializeTabsForLocalCache',
    'persistTabsCache', 'persistTabsCacheSync', 'deserializeTabsFromLocalCache',
    'qpScope', 'sealWorkspaceContent', 'openWorkspaceContent', 'isEnvelopeContent',
    'isSecretEnvelope', 'secretTabSalt', 'encryptSecretTabContent', 'encryptSecretTabContentAsync',
    'decryptSecretTabContent', 'deriveLiveDocId', 'initBroadcastSync', 'broadcastLocalSync',
    'persistActiveHash', 'cancelPendingStorageWrites', 'startFreshPrivateWorkspace'
].map(name => {
    const match = source.match(new RegExp('^    (?:async )?function ' + name + '\\([^]*?^    }', 'm'));
    assert.ok(match, name);
    return match[0];
}).join('\n');
function workspace() {
    const disk = new Map();
    const ctx = {
        QP, CryptoJS, Blob, currentToken: 'local.Testing12345', vaultPassword: 'temporary test key',
        urlKey: 'temporary test key', isDuressUnlocked: false, isBurnMode: false,
        tabsCacheWriteGeneration: 0, activeHashGeneration: 0, WORKSPACE_DIRECTORY_PREFIX:'quickpad_workspace_link_', MAX_ENVELOPE_UNWRAP: 4,
        SECRET_ENVELOPE_PREFIX: 'QPSEC1:', SECRET_ENVELOPE_V2_PREFIX: 'QPSEC2:',
        tabsData: { main: { name: 'private.txt', content: 'local body 🎯' } },
        normalizeNoteColor: () => '', normalizeNoteLabels: () => [], cloneNoteLabelRevs: () => ({}),
        disk, safeStorageGet: (k, fallback) => disk.get(k) ?? fallback, safeStorageSet: (k,v) => !!disk.set(k,v), safeStorageRemove: k => disk.delete(k),
        safeSessionSet: () => {}, safeSessionRemove: () => {},
        localSyncChannel: null, myDeviceId: 'device', myTabInstanceId: 'one',
        BroadcastChannel: class {
            constructor(name) { this.name = name; }
            postMessage(value) { this.last = structuredClone(value); }
            close() {}
        }
    };
    vm.runInNewContext(functions, ctx);
    return ctx;
}

test('workspace cache round trips Unicode and rejects a different link key', () => {
    const c = workspace();
    assert.equal(c.persistTabsCacheSync(c.currentToken), true);
    const raw = [...c.disk.values()][0];
    assert.ok(!raw.includes('private.txt') && !raw.includes('local body'));
    assert.equal(c.deserializeTabsFromLocalCache(raw).main.content, c.tabsData.main.content);
    c.vaultPassword = 'other key';
    assert.equal(c.deserializeTabsFromLocalCache(raw), null);
});
test('a cold key cannot certify stale text, async save seals current text', async () => {
    const c = workspace(), pass = 'test passphrase only';
    const old = await c.encryptSecretTabContentAsync('earlier', pass);
    assert.ok(old);
    c.tabsData.main = { name: 'secret', content: 'latest', is_secret: true, secret_pass: pass, encrypted_blob: old };
    QP.clearCache();
    assert.equal(c.persistTabsCacheSync(c.currentToken), false);
    assert.equal(c.disk.size, 0);
    assert.equal(await c.persistTabsCache(c.currentToken), true);
    const note = c.deserializeTabsFromLocalCache([...c.disk.values()][0]).main;
    assert.equal(note.secret_pass, null);
    assert.equal(note.content, '');
    assert.equal(c.decryptSecretTabContent(note.encrypted_blob, pass).text, 'latest');
    c.tabsData.main = note;
    assert.equal(c.persistTabsCacheSync(c.currentToken), true);
    c.tabsData.main.encrypted_blob = '';
    assert.equal(await c.persistTabsCache(c.currentToken), false);
});
test('pending device link and cache writes cannot repopulate a cleared workspace', async () => {
    const c = workspace();
    c.sealLocalString = async () => 'sealed';
    const jobs = [c.persistActiveHash('link'), c.persistTabsCache(c.currentToken)];
    c.cancelPendingStorageWrites();
    await Promise.all(jobs);
    assert.equal(c.disk.size, 0);
});
test('matching workspace prefix alone does not join the same local channel', () => {
    const c = workspace();
    c.initBroadcastSync(c.currentToken);
    const first = c.localSyncChannel.name;
    c.urlKey = 'independent key';
    c.initBroadcastSync(c.currentToken);
    assert.notEqual(c.localSyncChannel.name, first);
    assert.ok(!c.localSyncChannel.name.includes(c.urlKey));
});
test('locked peer receives a sealed edit without receiving password or text', async () => {
    const sender = workspace(), peer = workspace(), pass = 'temporary phrase';
    sender.initBroadcastSync(sender.currentToken);
    peer.myTabInstanceId = 'two';
    peer.initBroadcastSync(peer.currentToken);
    sender.tabsData.main = {is_secret:true, secret_pass:pass};
    peer.tabsData.main = {is_secret:true, content:''};
    await QP.warmPass(pass, sender.secretTabSalt());
    sender.broadcastLocalSync({type:'tab_content',tid:'main',content:'private edit'});
    const data = sender.localSyncChannel.last;
    assert.ok(data.sealedContent && !JSON.stringify(data).includes('private edit'));
    assert.ok(!JSON.stringify(data).includes(pass));
    await peer.localSyncChannel.onmessage({data});
    assert.equal(peer.tabsData.main.content, '');
    assert.equal(peer.decryptSecretTabContent(peer.tabsData.main.encrypted_blob, pass).text, 'private edit');
});
test('new pad after burn starts private without reopening old workspace', () => {
    const c = workspace(), actions = [];
    c.isBurnMode = true;
    c.getAppBaseUrl = () => 'https://example.invalid/';
    c.generateToken = () => 'fresh';
    c.window = {history:{replaceState:(_,__,url)=>actions.push(url)}, location:{reload:()=>actions.push('reload')}};
    c.startFreshPrivateWorkspace();
    assert.deepEqual(actions, ['https://example.invalid/#local.fresh', 'reload']);
});
test('all pinned scripts match their bundled bytes and offline assets exist', () => {
    const entries = [...read('boot-vendor.js').matchAll(/src: '([^']+)', sri: 'sha384-([^']+)'/g)];
    assert.ok(entries.length >= 13);
    for (const [,file,hash] of entries)
        assert.equal(crypto.createHash('sha384').update(read(file)).digest('base64'),hash,file);
    for (const [,file] of read('sw.js').matchAll(/'\.\/([^']+)'/g))
        assert.ok(fs.existsSync(path.join(__dirname, '..', file)), file);
});
test('failed legacy migration warns and retains the original local copy', () => {
    const c = workspace();
    const raw = JSON.stringify(c.tabsData);
    c.disk.set('legacy', raw);
    c.safeStorageSet = () => false;
    let warning;
    c.showToast = text => { warning = text; };
    assert.equal(c.deserializeTabsFromLocalCache(raw, 'legacy').main.name, 'private.txt');
    assert.equal(c.disk.get('legacy'), raw);
    assert.match(warning, /unencrypted/);
    assert.equal(c.deserializeTabsFromLocalCache('{"main":null}', 'legacy'), null);
    assert.equal(c.disk.get('legacy'), raw);
});
test('partial device vault failure does not erase saved links on the next edit', async () => {
    const c = workspace();
    const original = JSON.stringify([{enc:'opens'}, {enc:'unavailable'}]);
    Object.assign(c, {recentWorkspaceCache:[], isReadOnly:false, safeStorageGet:()=>original,
        openLocalString:async enc => enc === 'opens' ? 'known_key' : null, sealLocalString:async ()=>'sealed'});
    c.disk.set('quickpad_recents',original);
    await c.loadRecentWorkspaces();
    await c.updateRecentWorkspaces('other_key');
    assert.equal(c.disk.get('quickpad_recents'), original);
    assert.equal(c.recentWorkspaceCache[0].hash,'other_key');
});
test('private burn message closes the matching peer workspace', async () => {
    const c = workspace();
    c.isPrivateWorkspace = () => true;
    let closed;
    c.teardownBurnedWorkspace = token => { closed = token; };
    c.initBroadcastSync(c.currentToken);
    await c.localSyncChannel.onmessage({data:{type:'private_workspace_burned',senderTabInstance:'two'}});
    assert.equal(closed,c.currentToken);
});
function worker() {
    const events = {}, stored = new Map(), removed = [];
    const origin = 'https://example.invalid';
    const cache = {
        put: (key,value) => stored.set(key,value),
        match: key => stored.get(key),
        add: async () => {}
    };
    const ctx = {
        URL, Response,
        self: {registration:{scope:origin+'/'}, location:{origin}, clients:{claim:async()=>{}},
            addEventListener:(event,listener)=>{events[event]=listener;}},
        caches:{open: async()=>cache, keys:async()=>['quickpad-v175','unrelated','quickpad-v183','quickpad-v184','quickpad-v185','quickpad-v186','quickpad-v187','quickpad-v188','quickpad-v189','quickpad-v190','quickpad-v191','quickpad-v192','quickpad-v193','quickpad-v194','quickpad-v195','quickpad-v196','quickpad-v197'],
            delete:async key=>removed.push(key)},
        fetch:async req=>({status:200,type:'basic',clone:()=>req.url})
    };
    vm.runInNewContext(read('sw.js'),ctx);
    async function request(url,mode='navigate') {
        let response, done;
        events.fetch({request:{url:origin+url,method:'GET',mode,destination:'document'},
            respondWith: p=>{response=p;},waitUntil:p=>{done=p;}});
        await done;
        return response;
    }
    return {ctx,events,stored,removed,origin,request};
}
test('shared links, unknown paths and unrecognized queries cannot replace cached shell', async () => {
    const w = worker();
    await w.request('/index.html');
    await w.request('/app.js?v=197','cors');
    await w.request('/vendor/fonts/Inter-400-normal-4.woff2','cors');
    for (const path of ['/index.html?view=test','/?burn=test','/?pad=test','/api/data','/index.html?unknown=test'])
        await w.request(path);
    assert.equal(w.stored.size,3);
    w.ctx.fetch = async()=>{throw new Error('offline');};
    assert.equal(await w.request('/?view=test'), w.origin+'/index.html');
    assert.equal(await w.request('/app.js?v=197','cors'),w.origin+'/app.js?v=197');
    assert.equal((await w.request('/api/data','cors')).status,503);
});
test('service worker upgrade only removes older QuickPad caches', async () => {
    const w = worker();
    let done;
    w.events.activate({waitUntil:p=>{done=p;}});
    await done;
    assert.deepEqual(w.removed,['quickpad-v175','quickpad-v183','quickpad-v184','quickpad-v185','quickpad-v186','quickpad-v187','quickpad-v188','quickpad-v189','quickpad-v190','quickpad-v191','quickpad-v192','quickpad-v193','quickpad-v194','quickpad-v195','quickpad-v196']);
});
test('idle lock respects user timeouts, clock rollback and disabled state', () => {
    const c=workspace();
    for (const minutes of [1,5,15,30]) {
        const due=200+minutes*60000;
        assert.equal(c.idleLockDue({minutes},200,due-1),false);
        assert.equal(c.idleLockDue({minutes},200,due),true);
        assert.equal(c.idleLockDue({minutes},200,100),true);
    }
    assert.equal(c.idleLockDue(null,0,9000000),false);
});
test('screen lock rejects incorrect passwords and accepts the set passphrase', async () => {
    const c=workspace();
    c.proofText='QuickPad screen lock v1';
    const pass='temporary test phrase';
    const config={proof:await QP.sealPass(c.proofText,pass)};
    assert.ok(!config.proof.includes(pass));
    assert.equal(await c.verifyScreenPass('wrong',config),false);
    assert.equal(await c.verifyScreenPass(pass,config),true);
    assert.equal(await c.verifyScreenPass('',config),false);
});
test('versions keep five newest snapshots and deduplicate IDs',()=>{
    const c=workspace();
    let items=[];
    for (let id=0;id<7;id++) items=c.nextVersions(items,{id});
    items=c.nextVersions(items,{id:6});
    assert.deepEqual(Array.from(items,x=>x.id),[6,5,4,3,2]);
});
test('checking a backup cannot enter the import path or change current notes',async()=>{
    const c=workspace();
    const pass='temporary test passphrase';
    const before=JSON.stringify(c.tabsData);
    const backup={encrypted:true,payload:await QP.sealPass(JSON.stringify({encrypted:false,tabs:{main:{name:'a.txt',content:'draft'}}}),pass)};
    const messages=[];
    Object.assign(c,{canRestoreBackup:()=>true,showCustomPrompt:async()=>pass,looksLikeQuickPadBackup:()=>true,
        backupNoteRows:x=>Object.values(x.tabs),showToast:text=>messages.push(text),
        chooseBackupNotes:()=>assert.fail('Verification invoked the importer')});
    await c.restoreQuickPadBackup(backup,'test',c.currentToken,false,true);
    assert.match(messages[0],/1 readable entries/);
    assert.equal(JSON.stringify(c.tabsData),before);
});
test('saved versions never replace even if a stale dialog returns replace',async()=>{
    const c=workspace();
    Object.assign(c,{canRestoreBackup:()=>true,backupNoteRows:()=>[{}],
        chooseBackupNotes:async (file,parsed,rows,only)=>{assert.equal(only,true);return {replace:true,rows};},
        showCustomConfirm:()=>assert.fail('Replacement prompt should never open')});
    await c.restoreQuickPadBackup({encrypted:false},'test',c.currentToken,true);
});
test('empty and editing private cards do not claim cloud sync',()=>{
    const c=workspace();
    assert.equal(c.cardSyncLabel('ready'),'Private');
    assert.equal(c.cardSyncLabel('editing'),'Saving…');
    assert.equal(c.cardSyncLabel('local'),'On this device');
    assert.equal(c.cardSyncLabel('local',true),'Local only');
    assert.equal(c.cardSyncLabel('ready',true),'Local only');
    assert.equal(c.cardSyncLabel('not-saved',true),'Not saved');
});

function sharing() {
    const c=workspace();
    c.currentToken='QP2Testing12345';
    const live={tabs:{main:{}},view_key:c.sealWorkspaceContent('reader')}, views=new Map();
    Object.assign(c,{
        live,views,activeTabId:'main',tabOrder:['main'],viewKey:'reader',viewExpiresAt:null,
        isReadOnly:false,viewLinkRotating:false,viewLinkGeneration:0,viewExpiryLocalPending:false,
        noteViewCleanupInFlight:new Set(),noteViewGenerations:{},noteViewsPending:0,
        liveWorkspaceRef:()=> 'live', viewSnapshotRef:()=> ({id:c.deriveViewDocId(c.currentToken,c.viewKey),type:'snapshot'}), captureActiveEditorState:()=>{},
        generateCryptoRandom:n=> n===24 ? crypto.randomBytes(12).toString('hex') : 'replacement',showToast:()=>{},syncShareExpirySelectFromState:()=>{},
        awaitCloudWrite:p=>p,CLOUD_WRITE_TIMEOUT_MS:1000,
        db:{collection:type=>({doc:id=>({type,id})}),runTransaction:async fn=>{
            const writes=[];
            const result=await fn({
                get:async()=>({exists:true,data:()=>live}),
                update:(ref,data)=>writes.push(()=>Object.assign(live,data)),
                set:(ref,data)=>writes.push(()=>{
                    if(ref.type==='qp_receipts') {
                        assert.match(data.witness,/^[a-f0-9]{64}:[a-zA-Z0-9]{24}$/);
                        assert.equal(ref.id.split('_').at(-1),crypto.createHash('sha256').update(data.witness.split(':')[0]).digest('hex'));
                    } else views.set(ref.type==='snapshot'?'snapshot':ref.id,data.view);
                })
            });
            if(c.failCommit) throw Error('simulated failure');
            for(const write of writes) write();
            return result;
        }}
    });
    return c;
}
test('old workspace clients cannot republish or rotate a revoked key',async()=>{
    const c=sharing();
    assert.equal(await c.publishViewSnapshot(),true);
    assert.equal(JSON.parse(QP.openFast(c.views.get('snapshot').payload,'reader','view')).tabs.main.content,c.tabsData.main.content);
    assert.equal(await c.revokeWorkspaceViewLink(),true);
    assert.equal(c.views.get('snapshot'),null);
    c.viewKey='reader';
    assert.equal(await c.publishViewSnapshot(),false);
    assert.equal(await c.revokeWorkspaceViewLink(),false);
    assert.equal(c.views.get('snapshot'),null);
});
test('failed rotation leaves original key and snapshot together',async()=>{
    const c=sharing();
    assert.ok(await c.publishViewSnapshot());
    c.failCommit=true;
    assert.equal(await c.revokeWorkspaceViewLink(),false);
    assert.equal(c.openWorkspaceContent(c.live.view_key),'reader');
    assert.ok(c.views.get('snapshot').payload);
});
test('background saves respect updated expiry and remote lock manifest',async()=>{
    const c=sharing();
    c.viewExpiresAt=Date.now()+60000;
    c.viewExpiryLocalPending=true;
    assert.ok(await c.publishViewSnapshot());
    assert.equal(c.live.view_expires_at,c.views.get('snapshot').expires_at);
    c.viewExpiresAt=null;
    assert.equal(await c.publishViewSnapshot(),false);
    c.viewExpiresAt=c.live.view_expires_at;
    c.live.locked_tabs={main:0};
    assert.equal(await c.publishViewSnapshot(),false);
});
test('single-note link publishes, honors remote protection and stays revoked after stale refresh',async()=>{
    const c=sharing(), info={key:'one',expiresAt:null};
    const id=c.deriveViewDocId(c.currentToken,info.key);
    assert.ok(await c.commitNoteView('main',info,'configure'));
    assert.ok(c.views.get(id).payload);
    assert.ok(await c.commitNoteView('main',info,'refresh'));
    c.live.locked_tabs={main:1};
    assert.equal(await c.commitNoteView('main',info,'refresh'),false);
    assert.ok(await c.commitNoteView('main',info,'revoke','one'));
    delete c.live.locked_tabs;
    assert.equal(await c.commitNoteView('main',info,'refresh'),false);
    assert.equal(c.views.get(id),null);
    assert.equal(c.noteViewsPending,0);
});
test('malformed shared records leave the editor state unchanged',()=>{
    const c=sharing(), tabs=c.tabsData;
    assert.equal(c.applyViewPayload({tabs:{main:{content:{}}}}),false);
    assert.equal(c.applyViewPayload({tabs:{constructor:{name:'bad'}}}),false);
    assert.equal(c.tabsData,tabs);
});
test('valid read-only snapshot opens with safe tab ordering and no local history',()=>{
    const c=sharing();
    Object.assign(c,{isReadOnly:true,switchTab:id=>c.opened=id,updatePreview(){},updateHUD(){}});
    assert.ok(c.applyViewPayload({tabs:{main:{content:'shared'},second:{name:'two'}},tab_order:['main','main','missing']}));
    assert.equal(c.opened,'main');
    assert.deepEqual([...c.tabOrder],['main','second']);
    assert.equal(c.disk.size,0);
});

test('only the edit key derives the original snapshot write location',()=>{
    const c=sharing(), prefix=c.currentToken, view=c.deriveViewDocId(prefix,'reader');
    assert.match(view,/^QP2[A-Za-z0-9]{12}_view_[a-f0-9]{64}$/);
    c.urlKey='reader';
    assert.notEqual(c.deriveViewDocId(prefix,'reader'),view);
    c.isReadOnly=true;
    assert.throws(()=>c.authorizeEdit({}),/editable/);
    assert.throws(()=>c.writeView({},{id:view},'reader',null),/identity/);
});
test('existing edit links keep their original encrypted document address',()=>{
    const c=sharing(), prefix='Legacy123456', key='sample';
    const old=crypto.createHash('sha256').update('qp_live_doc|'+prefix+'|'+key).digest('hex').slice(0,40);
    assert.equal(c.deriveLiveDocId(prefix,key),prefix+'_'+old);
});
test('new snapshots inherit the earliest active deadline',()=>{
    const c=sharing();
    assert.equal(c.snapshotDeadline(null,null),null);
    assert.equal(c.snapshotDeadline(null,200),200);
    assert.equal(c.snapshotDeadline(300,200),200);
    assert.equal(c.snapshotDeadline(100,200),100);
});

test('release version agrees across package, startup, header and guide',()=>{
    const version=JSON.parse(read('package.json')).version;
    const label=version.split('.').slice(0,2).join('.');
    const lock=JSON.parse(read('package-lock.json'));
    assert.equal(lock.version,version);
    assert.equal(lock.packages[''].version,version);
    for (const text of ['class="brand-ver-tag">v'+label+'<','VERSION '+label+' PRO','• v'+label+' Pro']) {
        assert.ok(read('index.html').includes(text),text);
    }
    assert.ok(source.includes('Welcome to QuickPad v'+label+' Pro'));
    const build=read('sw.js').match(/quickpad-v(\d+)/)[1];
    assert.ok(read('boot-vendor.js').includes("app.js?v="+build+"'"));
    assert.ok(read('index.html').includes('style.css?v='+build+'"'));
});


test('encrypted workspace directory retains more than ten links, distinguishes same-prefix keys and clears only burned workspace links', async () => {
    const c = workspace(), entries = new Map(), storage = {};
    Object.assign(c, {
        isReadOnly:false, isPanicActive:false, workspaceLinkAllowed:()=>true,
        currentToken:'',urlKey:'',localStorage:storage,
        safeStorageGet:(k,f=null)=>Object.hasOwn(storage,k)?storage[k]:f,
        safeStorageSet:(k,v)=>{storage[k]=v;return true;},safeStorageRemove:k=>delete storage[k],
        safeSessionGet:()=>'',getRecentWorkspaces:()=>[],recentWorkspacesLoadPromise:Promise.resolve(),
        openLocalString:async enc => entries.get(enc)||null
    });
    const hashes = Array.from({length:14},(_,i)=>'local.'+String(i).padStart(12,'0')+'_'+String(i).padStart(28,'9'));
    hashes.push('local.'+String(0).padStart(12,'0')+'_'+String(3).padStart(28,'8'));
    hashes.forEach((hash,i)=>{
        const enc='qpv1:fixture'+i;entries.set(enc,hash);
        assert.equal(c.saveWorkspaceDirectoryLink(hash,enc,i+1),true);
    });
    assert.equal(Object.keys(storage).length,15);
    assert.ok(Object.values(storage).every(v=>!hashes.some(hash=>v.includes(hash))));
    assert.equal((await c.listWorkspaceDirectory()).length,15);
    c.clearWorkspaceDirectory(hashes[0].split('_')[0]);
    assert.equal((await c.listWorkspaceDirectory()).length,13);
    c.clearWorkspaceDirectory();
    assert.equal(Object.keys(storage).length,0);
});


test('unified library reads foreign encrypted summaries without touching active notes', () => {
    const c = workspace(), local = 'local.ABCDEFGHIJKL', sync = 'QP2abcdef123456', key = 'A'.repeat(28);
    const localBody = 'Private synthetic **note** content';
    const localNotes = { main: { name: 'Local.txt', content: localBody }, locked: {name:'Locked.txt', content:'secret', is_secret:true} };
    const cloudNotes = { main: { name: 'Synced.md', content:'remote synthetic body' } };
    for (const [token, notes] of [[local, localNotes], [sync, cloudNotes]]) {
        c.disk.set('quickpad_cached_tabs_'+token, 'QP_LC_ENC1:'+QP.sealFast(JSON.stringify(notes), key, 'vault|'+token));
    }
    const before = JSON.stringify(c.tabsData), disk = [...c.disk.entries()];
    const rows = c.foreignCachedRows({hash:local+'_'+key});
    assert.equal(rows.length, 2);
    assert.equal(rows[0].title,'Local');
    assert.equal(rows[0].preview,'Private synthetic note content');
    assert.equal(rows[0].local,true);
    assert.equal(rows[1].preview,'');
    assert.equal(rows[1].size,null);
    assert.equal(c.foreignCachedRows({hash:sync+'_'+key})[0].preview,'');
    assert.equal(c.foreignCachedRows({hash:sync+'_'+key})[0].local,false);
    assert.equal(c.foreignCachedRows({hash:local+'_'+'B'.repeat(28)}).length,0);
    c.currentToken = local;
    assert.equal(c.foreignCachedRows({hash:local+'_'+key}).length,0);
    assert.equal(JSON.stringify(c.tabsData),before);
    assert.deepEqual([...c.disk.entries()],disk);
});
