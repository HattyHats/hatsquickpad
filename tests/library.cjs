// Offline tests for the real closure-private library and guide helpers.
const {test}=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm'), path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');
const names=['normalizeNoteColor','normalizeNoteLabels','parseNoteMetaRev','noteMetaRevCounter','observeNoteMetaRev','nextNoteMetaRev','compareNoteMetaRev','normalizeNoteLabelRevs','cloneNoteLabelRevs','noteLabelsFromRevs','emptyNoteMeta','normalizeNoteMeta','noteLabelListKey','noteMetaEquals','mergeNoteMeta','updateNoteMeta','notebookPath','isNotebook','isFavorite','notebookTree','notebookCounts','noteDisplayTitle','noteDisplayPreview','libraryMatches','sortLibraryIds','getNoteSize','labelsAfterBulk','upgradeGuideHeading','upgradeExistingGuideTabs','whiteboardThumbnailSource'];
const code=names.map(n=>{const m=source.match(new RegExp('^    (?:async )?function '+n+'\\([^]*?^    }','m'));assert.ok(m,n);return m[0]}).join('\n');
function context(){
 const c={NOTE_LABEL_LIMIT:8,NOTE_LABEL_MAX_LEN:24,NOTE_COLOR_IDS:['','red'],noteMetaClock:0,NOTE_META_CLOCK_KEY:'clock',myDeviceId:'test',FAVORITE_LABEL:'★ Favorite',safeStorageSet(){},Blob,atob,noteByteCache:new WeakMap(),tabsData:{},noteBurnAt:{},isReadOnly:false,isBurnMode:false,isDuressUnlocked:false,dirtyTabIds:new Set(),metadataDirtyTabIds:new Set(),tabsContentDirty:false,editor:null,multiNoteMode:1,currentToken:'local.test',persistTabsCache:async()=>true,notesHomeOpen:false,noteMetaPopoverTabId:null,broadcastLocalSync(){},scheduleWorkspaceSave(){},tabOrder:[]};
 vm.runInNewContext(code,c);return c;
}
const plain=x=>JSON.parse(JSON.stringify(x));
test('legacy special labels survive normalization, copying and encrypted JSON serialization',()=>{
 const c=context(), m=c.normalizeNoteMeta({labels:['__proto__','constructor','toString']});
 assert.deepEqual(plain(m.labels),['__proto__','constructor','toString']);
 assert.equal(Object.hasOwn(m.label_revs,'__proto__'),true);
 const round=c.normalizeNoteMeta(JSON.parse(JSON.stringify(m)));
 assert.deepEqual(plain(round),plain(m));
 assert.equal(Object.hasOwn(c.cloneNoteLabelRevs(m.label_revs),'__proto__'),true);
 assert.equal({}.on,undefined);
});
test('special label removal tombstone merges with stale records in both directions',()=>{
 const c=context(); c.tabsData.one={content:'untouched',labels:[]};
 assert.equal(c.updateNoteMeta('one',{labels:['__proto__']},true),true);
 const old=plain(c.normalizeNoteMeta(c.tabsData.one));
 assert.equal(c.updateNoteMeta('one',{labels:[]},true),true);
 const removed=c.normalizeNoteMeta(c.tabsData.one);
 assert.deepEqual(plain(c.mergeNoteMeta(old,removed).labels),[]);
 assert.deepEqual(plain(c.mergeNoteMeta(removed,old).labels),[]);
 assert.equal(c.tabsData.one.content,'untouched');
 assert.equal(c.metadataDirtyTabIds.has('one'),true);
 assert.equal(c.dirtyTabIds.has('one'),false);
});
test('notebook counts include descendants once, case insensitive',()=>{
 const c=context(), tabs={x:{labels:['/Work','/Work/Ideas']},y:{labels:['/work/Other']},z:{labels:['/Home']}};
 assert.deepEqual(Object.fromEntries(c.notebookCounts(tabs,Object.keys(tabs))),{'/work':2,'/work/ideas':1,'/work/other':1,'/home':1});
});
test('search never matches locked or drawing bodies, notebook ancestors match',()=>{
 const c=context();const note={name:'secret.txt',content:'hiddenword',is_secret:true,labels:['/Work/Ideas']};
 assert.equal(c.libraryMatches(note,'/work','',''),true);
 assert.equal(c.libraryMatches(note,'all','hiddenword',''),false);
 assert.equal(c.libraryMatches({name:'sketch.draw',content:'hiddenword',labels:[]},'all','hiddenword',''),false);
});
test('sort uses actual UTF-8 bytes and keeps locked size unknown, original order retained',()=>{
 const c=context(), tabs={a:{name:'B.txt',content:'𐀀',updated_at:1},b:{name:'A.txt',content:'abc',updated_at:2},c:{name:'C.txt',content:'secret',is_secret:true,updated_at:3}};
 const ids=['c','b','a']; assert.deepEqual(plain(c.sortLibraryIds(ids,tabs,'size')),['a','b','c']);
 assert.deepEqual(plain(c.sortLibraryIds(ids,tabs,'name')),['b','a','c']);
 assert.deepEqual(plain(c.sortLibraryIds(ids,tabs,'edited')),['c','b','a']);
 assert.deepEqual(ids,['c','b','a']); assert.equal(c.getNoteSize(tabs.c),null);
});
test('bulk add/remove is case insensitive, never evicts existing labels',()=>{
 const c=context(), full=['a','b','c','d','e','f','g','h'];
 assert.deepEqual(plain(c.labelsAfterBulk(full,'new',false)),full);
 assert.deepEqual(plain(c.labelsAfterBulk(['A','/Work'],'a',false)),['A','/Work']);
 assert.deepEqual(plain(c.labelsAfterBulk(['A','/Work'],'a',true)),['/Work']);
 assert.deepEqual(plain(c.labelsAfterBulk(['A'],'__proto__',false)),['A','__proto__']);
});
test('guide only upgrades recognized older first heading and preserves body exactly',async()=>{
 const c=context(), body='\r\n- [x] Edited checklist\nPersonal text';
 for(const v of ['4.2','5.0','5.1','5.2','5.3','5.4']) assert.equal(c.upgradeGuideHeading('# ⚡ Welcome to QuickPad v'+v+' Pro'+body),'# ⚡ Welcome to QuickPad v5.5 Pro'+body);
 for(const v of ['5.5','6.0']) assert.equal(c.upgradeGuideHeading('# ⚡ Welcome to QuickPad v'+v+' Pro'+body),'# ⚡ Welcome to QuickPad v'+v+' Pro'+body);
 assert.equal(c.upgradeGuideHeading('# ⚡ Welcome to QuickPad v5.2 Pro customized'+body),'# ⚡ Welcome to QuickPad v5.2 Pro customized'+body);
 c.tabsData={normal:{name:'Guide ⚡',content:'# ⚡ Welcome to QuickPad v5.2 Pro'+body},locked:{name:'Guide ⚡-2',is_secret:true,content:'# ⚡ Welcome to QuickPad v5.2 Pro'+body},timed:{name:'Guide ⚡-3',content:'# ⚡ Welcome to QuickPad v5.2 Pro'+body}};
 c.noteBurnAt.timed=Date.now()+10000;
 assert.equal(await c.upgradeExistingGuideTabs(),true);assert.deepEqual([...c.dirtyTabIds],['normal']);
 assert.equal(c.tabsData.locked.content,c.tabsData.timed.content);
 assert.equal(await c.upgradeExistingGuideTabs(),false);
});

test('whiteboard previews accept bounded raster data and reject protected, timed, external or oversized images',()=>{
 const c=context();
 const png=Buffer.alloc(24); Buffer.from([137,80,78,71,13,10,26,10]).copy(png);png.writeUInt32BE(13,8);png.write('IHDR',12);png.writeUInt32BE(320,16);png.writeUInt32BE(240,20);
 const data='data:image/png;base64,'+png.toString('base64'), tab={name:'sketch.draw',content:data};
 assert.equal(c.whiteboardThumbnailSource(tab,false),data);
 assert.equal(c.whiteboardThumbnailSource({...tab,is_secret:true,secret_pass:'unlocked'},false),'');
 assert.equal(c.whiteboardThumbnailSource(tab,Date.now()+1000),'');
 for(const content of ['https://example.invalid/x.png','data:image/svg+xml;base64,PHN2Zz4=','data:image/png;base64,QUJD','data:image/png;base64,'+'A'.repeat(2*1024*1024)]) assert.equal(c.whiteboardThumbnailSource({...tab,content},false),'');
 png.writeUInt32BE(999999,16);
 assert.equal(c.whiteboardThumbnailSource({...tab,content:'data:image/png;base64,'+png.toString('base64')},false),'');
 const webp=Buffer.alloc(30);webp.write('RIFF',0);webp.write('WEBP',8);webp.write('VP8X',12);webp[24]=99;webp[27]=99;
 const webpData='data:image/webp;base64,'+webp.toString('base64');
 assert.equal(c.whiteboardThumbnailSource({...tab,content:webpData},false),webpData);
 webp[20]=2; assert.equal(c.whiteboardThumbnailSource({...tab,content:'data:image/webp;base64,'+webp.toString('base64')},false),'');
 const jpeg=Buffer.from([0xff,0xd8,0xff,0xc0,0,11,8,0,100,0,200,1,1,0x11,0]);
 const jpegData='data:image/jpeg;base64,'+jpeg.toString('base64');
 assert.equal(c.whiteboardThumbnailSource({...tab,content:jpegData},false),jpegData);
});
test('unrelated label edits do not advance an old removal or erase a concurrent re-add',()=>{
 const c=context();c.tabsData.one={content:'untouched',label_revs:{alpha:{name:'Alpha',rev:'1:old',on:false}}};
 const remote={label_revs:{alpha:{name:'Alpha',rev:'2:remote',on:true}}};
 c.normalizeNoteMeta(remote);
 assert.ok(c.updateNoteMeta('one',{labels:['Beta']},true));
 const updated=c.normalizeNoteMeta(c.tabsData.one);
 assert.equal(updated.label_revs.alpha.rev,'1:old');
 const merged=c.mergeNoteMeta(updated,remote);
 assert.deepEqual(plain(merged.labels),['Alpha','Beta']);
});

test('archive state is independent of labels/pins and restore wins over stale archive revisions',()=>{
 const c=context(); c.tabsData.one={name:'old.txt',content:'unchanged',pinned:true,labels:['Work']};
 const before=c.normalizeNoteMeta(c.tabsData.one);
 assert.equal(before.archived,false);assert.equal(before.archive_rev,'');
 assert.equal(c.libraryMatches(c.tabsData.one,'all','',''),true);
 assert.equal(c.updateNoteMeta('one',{archived:true},true),true);
 const archived=plain(c.normalizeNoteMeta(c.tabsData.one));
 assert.equal(archived.archived,true);assert.equal(archived.pinned,true);assert.deepEqual(archived.labels,['Work']);
 assert.equal(c.tabsData.one.content,'unchanged');
 assert.equal(c.dirtyTabIds.has('one'),false);assert.equal(c.metadataDirtyTabIds.has('one'),true);
 for(const view of ['all','recent','favorites','pinned','protected','/Work']) assert.equal(c.libraryMatches(c.tabsData.one,view,'',''),false);
 assert.equal(c.libraryMatches(c.tabsData.one,'archive','unchanged','Work'),true);
 assert.equal(c.updateNoteMeta('one',{archived:false},true),true);
 const restored=plain(c.normalizeNoteMeta(c.tabsData.one));
 assert.equal(restored.archived,false);
 assert.equal(c.noteMetaEquals(restored,before),false,'a restore carries its revision even when the visible state matches older data');
 assert.deepEqual(plain(c.mergeNoteMeta(archived,restored)),plain(c.mergeNoteMeta(restored,archived)));
 assert.equal(c.mergeNoteMeta(archived,restored).archived,false);
 assert.equal(c.mergeNoteMeta(before,archived).archived,true);
 assert.equal(c.mergeNoteMeta(before,restored).archive_rev,restored.archive_rev);
 const other={labels:['Other'],label_revs:{other:{name:'Other',rev:'999:remote',on:true}}};
 const combined=c.mergeNoteMeta(archived,other);
 assert.deepEqual(plain(combined.labels),['Other','Work']);assert.equal(combined.archived,true);
 assert.equal(c.libraryMatches({...c.tabsData.one,archived:true,is_secret:true,content:'hidden'},'archive','hidden',''),false);
});
