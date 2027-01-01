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
