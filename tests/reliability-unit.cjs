const assert=require('node:assert/strict'), {test}=require('node:test'), fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8'),source=read('app.js');
const extract=n=>source.match(new RegExp('^    (?:async )?function '+n+'\\([^]*?^    }','m'))[0];
test('Cancel delete must preserve per-note undo history and content',async()=>{
 const c={currentToken:'local.fixture',qpEditorHistory:new Map([['main',{undo:[{before:'original'}]}]]),isReadOnly:false,isBurnMode:false,isDuressUnlocked:false,tabsData:{main:{name:'test.md',content:'synthetic'}},notesHomeOpen:false,showCustomConfirm:async()=>false};
 vm.createContext(c);vm.runInContext(extract('performDeleteTab'),c);await c.performDeleteTab('main');
 assert.equal(c.tabsData.main.content,'synthetic');assert.equal(c.qpEditorHistory.has('main'),true);
});
test('Offline lock/deletion warns that read-only views may still work, without a futile relay transaction',()=>{
 let attempted=0;const messages=[];const c={isPrivateWorkspace:()=>false,liveDocId:'fixture',isReadOnly:false,isBurnMode:false,isDuressUnlocked:false,currentToken:'fixture',navigator:{onLine:false},hasLoadedInitialCloudSnapshot:true,db:{},noteViews:{one:{key:'dummy'}},showToast:x=>messages.push(x),removeNoteViewLink:()=>{attempted++;return Promise.resolve(true)}};
 vm.createContext(c);vm.runInContext(extract('reportNoteViewRevocation'),c);c.reportNoteViewRevocation('one');
 assert.equal(attempted,0);assert.match(messages[0],/may still show earlier content/);
});
test('Online failed revocation does not claim success; successful revocation confirms only the individual link',async()=>{
 let answer=false;const messages=[];const c={isPrivateWorkspace:()=>false,liveDocId:'fixture',isReadOnly:false,isBurnMode:false,isDuressUnlocked:false,currentToken:'fixture',navigator:{onLine:true},hasLoadedInitialCloudSnapshot:true,db:{},noteViews:{one:{key:'dummy'}},showToast:(x,t)=>messages.push({x,t}),removeNoteViewLink:()=>Promise.resolve(answer)};
 vm.createContext(c);vm.runInContext(extract('reportNoteViewRevocation'),c);c.reportNoteViewRevocation('one');await Promise.resolve();await Promise.resolve();
 assert.match(messages.at(-1).x,/unconfirmed/);assert.equal(messages.at(-1).t,'warning');
 answer=true;c.reportNoteViewRevocation('one');await Promise.resolve();await Promise.resolve();
 assert.equal(messages.at(-1).x,'Individual read-only link revoked.');assert.equal(messages.at(-1).t,'success');
});
test('PDF parser disables eval and releases its worker; vendored sanitizer is integrity-pinned',()=>{
 assert.match(extract('extractTextFromPdf'),/getDocument\(\{ data: new Uint8Array\(arrayBuffer\), isEvalSupported: false \}\)/);
 assert.match(extract('extractTextFromPdf'),/loadingTask\.destroy\(/);
 const raw=fs.readFileSync(path.join(__dirname,'../vendor/purify.min.js'));
 const sri=require('node:crypto').createHash('sha384').update(raw).digest('base64');
 assert.ok(read('boot-vendor.js').includes("src: 'vendor/purify.min.js', sri: 'sha384-"+sri+"'"));
 assert.match(raw.toString().slice(0,100),/DOMPurify 3\.5\.3/);
});

test('A local write or cached snapshot cannot confirm a workspace burn',()=>{
 const c=vm.createContext({});vm.runInContext(extract('confirmedBurnSnapshot'),c);
 for (const pending of [true,false]) for(const cached of [true,false])
   assert.equal(c.confirmedBurnSnapshot({metadata:{hasPendingWrites:pending,fromCache:cached}}),!pending&&!cached);
 assert.equal(c.confirmedBurnSnapshot({}),false);
 assert.match(source,/if \(data\?\.burned && !confirmedBurnSnapshot\(docSnap\)\) return/);
});
function burnFixture(){
 const views=[],writes=[],reads=[];
 const ref={collection:()=>({limit:()=>({get:async options=>{reads.push(options.source);return {empty:true}}})})};
 const tx={get:async()=>({exists:true,data:()=>({view_key:'remote',note_views:{a:'{"key":"individual"}'}})}),set:(doc,data)=>writes.push(data)};
 const c=vm.createContext({workspaceBurnInFlight:false,workspaceBurnObserved:false,isReadOnly:false,isDuressUnlocked:false,
   isBurnMode:false,liveDocId:'D',urlKey:'K',currentToken:'T',deriveLiveDocId:()=> 'D',writeCredential:()=> 'W',
   db:{collection:()=>({doc:()=>ref}),runTransaction:async fn=>fn(tx)},addReceipt:()=>{},
   CLOUD_WRITE_TIMEOUT_MS:100,awaitCloudWrite:async promise=>promise,openWorkspaceContent:x=>x,
   viewKey:'previous',noteViews:{b:{key:'other'}},eraseView:async key=>views.push(key),setTimeout,
   noteBurnAt:{},noteBurnDirty:true,lastSentBurnManifest:{},console:{warn(){}}});
 vm.runInContext(extract('purgeWorkspaceCloudData'),c);return {c,views,writes,reads,tx};
}
test('Burn revokes current and previously cached views and verifies strokes on the server',async()=>{
 const {c,views,writes,reads}=burnFixture();const r=await c.purgeWorkspaceCloudData();
 assert.ok(r.burned && r.complete);assert.equal(writes.length,1);assert.equal(writes[0].burned,true);
 assert.deepEqual(views.sort(),['individual','other','previous','remote']);assert.deepEqual(reads,['server']);assert.equal(c.workspaceBurnInFlight,false);
});
test('Rejected burn preserves the workspace and never starts secondary cleanup',async()=>{
 const {c,views,reads}=burnFixture();c.db.runTransaction=async()=>{throw Error('offline')};
 const r=await c.purgeWorkspaceCloudData();assert.ok(!r.burned && !r.complete);assert.equal(c.workspaceBurnInFlight,false);
 assert.equal(c.noteViews.b.key,'other');assert.equal(views.length+reads.length,0);
});
test('After timeout a late transaction retry cannot start a burn',async()=>{
 const {c,tx,writes}=burnFixture();let retry;
 c.db.runTransaction=async fn=>{retry=fn;throw Error('timeout')};
 assert.equal((await c.purgeWorkspaceCloudData()).burned,false);
 c.workspaceBurnInFlight=true;await assert.rejects(retry(tx));assert.equal(writes.length,0);
});
test('A failed view revocation reports partial cleanup after confirmed deletion',async()=>{
 const {c}=burnFixture();c.eraseView=async()=>{throw Error('offline')};
 const r=await c.purgeWorkspaceCloudData();assert.ok(r.burned && !r.complete);
});
test('Switching workspaces during burn confirmation cancels deletion',async()=>{
 const c=vm.createContext({currentToken:'first',workspaceBurnInFlight:false,isReadOnly:false,isBurnMode:false,isDuressUnlocked:false,
   showCustomConfirm:async()=>{c.currentToken='second';return true},templateAccessAllowed:t=>t===c.currentToken});
 vm.runInContext(extract('instantBurnWorkspace'),c);await c.instantBurnWorkspace();
});

function transferFixture(cloud) {
 const fields=[],tx={get:async()=>({exists:!!cloud,data:()=>cloud}),set(){},update:(ref,row)=>fields.push(row)};
 const transfer={collection:()=>({doc:id=>({id})}),runTransaction:fn=>fn(tx)};
 const c=vm.createContext({navigator:{onLine:true},Blob,MAX_WORKSPACE_BYTES:900000,CLOUD_WRITE_TIMEOUT_MS:100,
   QP:{sealFast:()=> 'sealed body or meta',sealTabName:()=> 'sealed title'},normalizeNoteMeta:()=>({}),
   workspaceLinkToken:h=>h.split('_')[0],estimateWorkspaceStorage:()=>({total:200}),
   writeCredential:()=> 'w',deriveLiveDocId:()=> 'dest',CryptoJS:{HmacSHA256:()=> 'abc'},
   generateCryptoRandom:()=> 'random',firebaseConfig:{},firebase:{initializeApp:()=>({firestore:()=>transfer,delete:async()=>{}})},
   awaitCloudWrite:async p=>p,TAB_NAME_ENVELOPE_PREFIX:'sealed:',tabsData:{sibling:{content:'private sibling'}}});
 vm.runInContext(extract('appendToSavedSyncWorkspace'),c);
 return {fields,run:(guard=()=>true)=>c.appendToSavedSyncWorkspace('target_key',{name:'private title',content:'private text'},['copy'],'',guard)};
}
test('Single-note transfer appends only the selected sealed fields and keeps the destination order',async()=>{
 const {fields,run}=transferFixture({tabs:{main:{},two:{}},tab_order:['two','main']});
 const r=await run();assert.equal(r.created,true);assert.equal(fields.length,1);
 assert.deepEqual([...fields[0].tab_order],['two','main',r.id]);assert.ok(fields[0]['tabs.'+r.id]);
 assert.ok(!('tabs' in fields[0]));assert.doesNotMatch(JSON.stringify(fields),/private/);
});
test('Transfer rejects a missing, burned, expired or full target without a write',async()=>{
 for(const data of [null,{burned:true},{expires_at:1},{extra:'x'.repeat(900000)}]){
   const {fields,run}=transferFixture(data);await assert.rejects(run());assert.equal(fields.length,0);
 }
});
test('Transfer cancels if the source changes while reading the destination',async()=>{
 const {fields,run}=transferFixture({tabs:{}});let checks=0;
 await assert.rejects(run(()=>++checks===1),/source changed/);assert.equal(fields.length,0);
});
test('Unchanged copy retry leaves an existing synced note untouched',async()=>{
 const {fields,run}=transferFixture({tabs:{copy_abc:{content:'newer'}}});
 assert.equal((await run()).created,false);assert.equal(fields.length,0);
});
