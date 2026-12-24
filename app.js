// QuickPad v5.2 - Universal Client Script
(function() {
    'use strict';

    // Older cached pages load scripts before markup has necessarily arrived.
    // Never start the editor against a partially upgraded home screen.
    if (!document.getElementById('library-nav') || !document.getElementById('nmp-book-add') || !document.getElementById('screen-lock')) {
        const showUpdate = () => {
            document.body.textContent = 'QuickPad needs the updated page. Reconnect and reload to finish updating.';
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showUpdate);
        else showUpdate();
        return;
    }

    // Pure merge, save-status, countdown and outline helpers live in sync-engine.js.
    const QPSync = (typeof window !== 'undefined' && window.QPSync) ? window.QPSync : null;

    // --- Safe Storage, CSPRNG & URL Utilities ---
    const SECURE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    function generateCryptoRandom(length = 24, alphabet = SECURE_ALPHABET) {
        const len = alphabet.length;
        let out = '';
        if (typeof window !== 'undefined' && window.crypto && window.crypto.getRandomValues) {
            const maxValid = Math.floor(256 / len) * len;
            const buf = new Uint8Array(length * 2);
            while (out.length < length) {
                window.crypto.getRandomValues(buf);
                for (let i = 0; i < buf.length && out.length < length; i++) {
                    if (buf[i] < maxValid) out += alphabet[buf[i] % len];
                }
            }
            return out;
        }
        throw new Error('Secure randomness unavailable');
    }

    if (!window.crypto?.getRandomValues) {
        const showUnsupportedBrowser = () => {
            document.body.textContent = 'QuickPad needs a browser with secure random numbers. Please open it in an updated browser.';
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showUnsupportedBrowser);
        else showUnsupportedBrowser();
        return;
    }

    function safeStorageGet(key, fallback = null) {
        try {
            const val = localStorage.getItem(key);
            return val !== null ? val : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function safeStorageSet(key, val) {
        try {
            localStorage.setItem(key, val);
            return true;
        } catch (e) {
            // A recovery copy may be the only copy of an offline workspace.
            // A different save can never evict it (including metadata writes).
            return false;
        }
    }

    function safeStorageRemove(key) {
        try { localStorage.removeItem(key); } catch (e) {}
    }

    function safeSessionGet(key, fallback = null) {
        try {
            const val = sessionStorage.getItem(key);
            return val !== null ? val : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function safeSessionSet(key, val) {
        try { sessionStorage.setItem(key, val); return true; } catch (e) { return false; }
    }

    function safeSessionRemove(key) {
        try { sessionStorage.removeItem(key); } catch (e) {}
    }

    // --- Device-bound local vault ---
    // Workspace links contain the decryption key. Do not keep that key in
    // localStorage as plain text. A non-extractable AES key in IndexedDB wraps
    // the link; sessionStorage still gives a same-tab reload fast access.
    const LOCAL_VAULT_DB = 'quickpad_local_vault';
    const LOCAL_VAULT_STORE = 'keys';
    const LOCAL_VAULT_TIMEOUT_MS = 1200;
    let deviceVaultKeyPromise = null;

    function withLocalTimeout(promise, ms = LOCAL_VAULT_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Local vault timeout')), ms);
            Promise.resolve(promise).then(
                (value) => { clearTimeout(timer); resolve(value); },
                (err) => { clearTimeout(timer); reject(err); }
            );
        });
    }

    function openLocalVaultDb() {
        return withLocalTimeout(new Promise((resolve, reject) => {
            if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
            const req = indexedDB.open(LOCAL_VAULT_DB, 1);
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains(LOCAL_VAULT_STORE)) {
                    req.result.createObjectStore(LOCAL_VAULT_STORE);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
        }));
    }

    function vaultRequest(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
        });
    }

    async function vaultGet(id) {
        if (window.location.protocol === 'file:') return null;
        const db = await openLocalVaultDb();
        try {
            return await withLocalTimeout(vaultRequest(db.transaction(LOCAL_VAULT_STORE, 'readonly').objectStore(LOCAL_VAULT_STORE).get(id)));
        } finally {
            try { db.close(); } catch (e) {}
        }
    }

    async function vaultPut(id, value) {
        if (window.location.protocol === 'file:') return null;
        const db = await openLocalVaultDb();
        try {
            return await withLocalTimeout(vaultRequest(db.transaction(LOCAL_VAULT_STORE, 'readwrite').objectStore(LOCAL_VAULT_STORE).put(value, id)));
        } finally {
            try { db.close(); } catch (e) {}
        }
    }

    async function vaultDelete(id) {
        if (window.location.protocol === 'file:') return null;
        const db = await openLocalVaultDb();
        try {
            return await withLocalTimeout(vaultRequest(db.transaction(LOCAL_VAULT_STORE, 'readwrite').objectStore(LOCAL_VAULT_STORE).delete(id)));
        } finally {
            try { db.close(); } catch (e) {}
        }
    }

    async function getDeviceVaultKey() {
        if (window.location.protocol === 'file:') return null;
        if (deviceVaultKeyPromise) return deviceVaultKeyPromise;
        deviceVaultKeyPromise = (async () => {
            if (!window.crypto || !window.crypto.subtle) return null;
            const db = await openLocalVaultDb();
            try {
                const existing = await withLocalTimeout(vaultRequest(db.transaction(LOCAL_VAULT_STORE, 'readonly').objectStore(LOCAL_VAULT_STORE).get('device')));
                if (existing) return existing;
                const key = await withLocalTimeout(window.crypto.subtle.generateKey(
                    { name: 'AES-GCM', length: 256 },
                    false,
                    ['encrypt', 'decrypt']
                ));
                // Two fresh tabs may generate candidates concurrently. Only the
                // first committed key wins; never replace a saved recovery key.
                try {
                    await withLocalTimeout(new Promise((resolve, reject) => {
                        const tx = db.transaction(LOCAL_VAULT_STORE, 'readwrite');
                        tx.oncomplete = () => resolve();
                        tx.onabort = () => reject(tx.error || new Error('Device key was not saved'));
                        tx.onerror = () => reject(tx.error || new Error('Device key was not saved'));
                        tx.objectStore(LOCAL_VAULT_STORE).add(key, 'device');
                    }));
                    return key;
                } catch (e) {
                    const winner = await withLocalTimeout(vaultRequest(db.transaction(LOCAL_VAULT_STORE, 'readonly').objectStore(LOCAL_VAULT_STORE).get('device')));
                    if (winner) return winner;
                    throw e;
                }
            } finally {
                try { db.close(); } catch (e) {}
            }
        })().catch(() => { deviceVaultKeyPromise = null; return null; });
        return deviceVaultKeyPromise;
    }

    async function sealLocalString(value) {
        try {
            const key = await getDeviceVaultKey();
            if (!key) return null;
            const iv = window.crypto.getRandomValues(new Uint8Array(12));
            const cipher = await withLocalTimeout(window.crypto.subtle.encrypt(
                { name: 'AES-GCM', iv },
                key,
                new TextEncoder().encode(String(value))
            ));
            return 'qpv1:' + arrayBufferToBase64(iv.buffer) + '.' + arrayBufferToBase64(cipher);
        } catch (e) {
            return null;
        }
    }

    async function openLocalString(payload) {
        try {
            if (!payload || !payload.startsWith('qpv1:')) return null;
            const key = await getDeviceVaultKey();
            if (!key) return null;
            const parts = payload.slice(5).split('.');
            if (parts.length !== 2) return null;
            const plain = await withLocalTimeout(window.crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: new Uint8Array(base64ToArrayBuffer(parts[0])) },
                key,
                base64ToArrayBuffer(parts[1])
            ));
            return new TextDecoder().decode(plain);
        } catch (e) {
            return null;
        }
    }

    let activeHashGeneration = 0;
    function cancelPendingStorageWrites() {
        ++activeHashGeneration;
        ++tabsCacheWriteGeneration;
        safeSessionRemove('quickpad_previous_workspace');
        safeSessionRemove('quickpad_open_staged_note');
    }

    async function persistActiveHash(hash) {
        if (!hash || isBurnMode || isDuressUnlocked) return;
        const generation = ++activeHashGeneration;
        safeSessionSet('quickpad_active_hash', hash);
        const sealed = await sealLocalString(hash);
        if (generation !== activeHashGeneration) return;
        if (sealed) safeStorageSet('quickpad_last_active_hash_enc', sealed);
        // Remove any old plaintext key left by earlier versions.
        safeStorageRemove('quickpad_last_active_hash');
    }

    async function readActiveHash() {
        const inSession = safeSessionGet('quickpad_active_hash', '');
        if (inSession && inSession.length > 3) return inSession;
        const legacy = safeStorageGet('quickpad_last_active_hash', '');
        if (legacy && legacy.length > 3) {
            await persistActiveHash(legacy);
            return legacy;
        }
        const sealed = safeStorageGet('quickpad_last_active_hash_enc', '');
        if (sealed) {
            const opened = await openLocalString(sealed);
            if (opened && opened.length > 3) {
                safeSessionSet('quickpad_active_hash', opened);
                return opened;
            }
        }
        return '';
    }

    function getAppBaseUrl() {
        return window.location.href.split('#')[0].split('?')[0];
    }

    function cssEscapeAttr(val) {
        const str = String(val || '');
        if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
            return CSS.escape(str);
        }
        return str.replace(/["\\]/g, '\\$&');
    }

    // --- Cross-Device & Mobile Detection + Stable Device Identity Engine ---
    const myTabInstanceId = 'tab_' + Date.now().toString(36) + '_' + generateCryptoRandom(10);
    const joinedWorkspaceAt = Date.now();

    const isMobileDevice = (typeof navigator !== 'undefined') && (
        /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || '') ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    );

    function getCookieValue(name) {
        try {
            const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
            return match ? decodeURIComponent(match[1]) : null;
        } catch(e) { return null; }
    }

    function setCookieValue(name, val) {
        try {
            const sec = (typeof window !== 'undefined' && window.location && window.location.protocol === 'https:') ? '; Secure' : '';
            document.cookie = `${name}=${encodeURIComponent(val)}; path=/; max-age=31536000; SameSite=Lax${sec}`;
        } catch(e) {}
    }

    let myDeviceInstanceId = safeStorageGet('quickpad_device_instance_id') || getCookieValue('qp_dev_inst');
    if (!myDeviceInstanceId) {
        myDeviceInstanceId = 'inst_' + Date.now().toString(36) + '_' + generateCryptoRandom(12);
    }
    safeStorageSet('quickpad_device_instance_id', myDeviceInstanceId);
    setCookieValue('qp_dev_inst', myDeviceInstanceId);

    const myDeviceSig = (function() {
        try {
            const w = window.screen ? Math.min(window.screen.width, window.screen.height) : 0;
            const h = window.screen ? Math.max(window.screen.width, window.screen.height) : 0;
            const dpr = window.devicePixelRatio || 1;
            const plat = (typeof navigator !== 'undefined' && navigator.platform) ? navigator.platform : '';
            const tz = (typeof Intl !== 'undefined' && Intl.DateTimeFormat) ? (Intl.DateTimeFormat().resolvedOptions().timeZone || '') : '';
            const lang = (typeof navigator !== 'undefined' && navigator.language) ? navigator.language : '';
            return [isMobileDevice ? 'M' : 'D', `${w}x${h}@${dpr}`, plat, tz, lang].join('|');
        } catch(e) {
            return isMobileDevice ? 'M|generic' : 'D|generic';
        }
    })();

    // Maintain stable device ID across reloads, QR handoffs, and mobile tabs, preventing ghost duplicate collaborators
    let myDeviceId;
    let isPrimaryDeviceTab = false;
    {
        let primaryDevId = safeStorageGet('quickpad_device_id') || getCookieValue('qp_dev_id');
        const sessionDevId = safeSessionGet('quickpad_tab_dev_id');
        const sessionTabId = safeSessionGet('quickpad_tab_inst_id');
        if (!primaryDevId) {
            primaryDevId = sessionDevId || ('dev_' + Date.now().toString(36) + '_' + generateCryptoRandom(10));
        }
        safeStorageSet('quickpad_device_id', primaryDevId);
        setCookieValue('qp_dev_id', primaryDevId);

        if (isMobileDevice) {
            // On mobile & tablet devices, always use the unified device ID so QR scans or new tabs never spawn duplicate users
            myDeviceId = primaryDevId;
            isPrimaryDeviceTab = true;
            safeSessionSet('quickpad_tab_dev_id', myDeviceId);
            safeSessionSet('quickpad_tab_inst_id', myTabInstanceId);
        } else {
            // On desktop, use the primary device ID unless another tab in the same browser is actively holding the primary lock
            let activeLock = null;
            try {
                const rawLock = safeStorageGet('quickpad_primary_tab_lock');
                if (rawLock) activeLock = JSON.parse(rawLock);
            } catch(e) {}

            const now = Date.now();
            const isReloadOfPrimaryTab = activeLock && sessionTabId && activeLock.tabId === sessionTabId;
            const lockHeldByOtherLiveTab = activeLock &&
                activeLock.tabId &&
                activeLock.tabId !== myTabInstanceId &&
                !isReloadOfPrimaryTab &&
                (now - (activeLock.ts || 0) < 12000);

            if (!lockHeldByOtherLiveTab) {
                myDeviceId = primaryDevId;
                isPrimaryDeviceTab = true;
                safeSessionSet('quickpad_tab_dev_id', myDeviceId);
                safeSessionSet('quickpad_tab_inst_id', myTabInstanceId);
                safeStorageSet('quickpad_primary_tab_lock', JSON.stringify({ tabId: myTabInstanceId, devId: myDeviceId, ts: now }));

                // Detect browser "Duplicate Tab" (which clones sessionStorage) using Web Locks API
                if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
                    navigator.locks.request('quickpad_primary_tab_web_lock', { ifAvailable: true }, (lock) => {
                        if (!lock) {
                            // Another live tab already owns the primary lock — rotate to a unique secondary ID
                            isPrimaryDeviceTab = false;
                            myDeviceId = 'dev_' + Date.now().toString(36) + '_' + generateCryptoRandom(10);
                            safeSessionSet('quickpad_tab_dev_id', myDeviceId);
                            safeSessionSet('quickpad_tab_inst_id', myTabInstanceId);
                            return;
                        }
                        // Hold lock for the lifetime of this tab
                        return new Promise(() => {});
                    }).catch(() => {});
                }
            } else {
                if (sessionDevId && sessionDevId !== primaryDevId) {
                    myDeviceId = sessionDevId;
                } else {
                    myDeviceId = 'dev_' + now.toString(36) + '_' + generateCryptoRandom(10);
                    safeSessionSet('quickpad_tab_dev_id', myDeviceId);
                }
                safeSessionSet('quickpad_tab_inst_id', myTabInstanceId);
            }
        }
    }

    // iOS Keyboard Dismiss Fix (skip scroll jump when moving focus directly between two inputs)
    if (isMobileDevice) {
        window.addEventListener('focusout', (e) => {
            const next = e.relatedTarget;
            if (next && (next.tagName === 'INPUT' || next.tagName === 'TEXTAREA' || next.tagName === 'SELECT')) return;
            window.scrollTo(0, 0);
        });
    }

    // macOS Platform Detection & Dynamic Keyboard Label Adapter (Desktop Mac vs Windows/Linux)
    const isMacPlatform = !isMobileDevice && (typeof navigator !== 'undefined') && (
        (navigator.platform && navigator.platform.toUpperCase().indexOf('MAC') >= 0) ||
        (navigator.userAgent && navigator.userAgent.toUpperCase().indexOf('MAC') >= 0)
    );

    function adaptMacKeyboardBadges() {
        if (isMacPlatform) {
            document.querySelectorAll('kbd').forEach(el => {
                if (el.textContent.includes('Alt+')) {
                    el.textContent = el.textContent.replace(/Alt\+/g, '⌥');
                }
            });
            document.querySelectorAll('[title*="Alt+"], [title*="Ctrl+"]').forEach(el => {
                if (el.title) {
                    el.title = el.title
                        .replace(/Alt\+/g, '⌥')
                        .replace(/Ctrl\+(B|I|Enter|F|K)/g, '⌘$1');
                }
            });
        } else {
            document.querySelectorAll('kbd').forEach(el => {
                if (el.textContent.includes('⌘')) {
                    el.textContent = el.textContent.replace(/⌘/g, 'Ctrl+');
                }
            });
            document.querySelectorAll('[title*="⌘"]').forEach(el => {
                if (el.title) {
                    el.title = el.title.replace(/⌘/g, 'Ctrl+');
                }
            });
        }
    }

    let isAppInitialized = false;
    let lastKnownHash = window.location.hash;
    window.addEventListener('hashchange', async () => {
        if (!isAppInitialized) return;
        if (window.location.hash !== lastKnownHash) {
            // A hash change can arrive before the last keystroke was saved.
            try {
                if (!await flushCurrentNote()) {
                    window.history.replaceState({}, '', lastKnownHash || getAppBaseUrl());
                    return;
                }
            } catch(e) { return; }
            lastKnownHash = window.location.hash;
            if (typeof removeMyCloudPresence === 'function') {
                removeMyCloudPresence();
            }
            window.location.reload();
        }
    });

    // Firebase Initialization (Compat mode for universal file:// and HTTPS compatibility)
    const firebaseConfig = {
        apiKey: "AIzaSyD1TZ6sqpssStpPYVh5jW5uSG8yinIisug",
        authDomain: "quick-note-4133c.firebaseapp.com",
        databaseURL: "https://quick-note-4133c-default-rtdb.firebaseio.com",
        projectId: "quick-note-4133c",
        storageBucket: "quick-note-4133c.firebasestorage.app",
        messagingSenderId: "318442277",
        appId: "1:318442277:web:db1cc3d82f0cb90b2ea8cc",
        measurementId: "G-J4FWXDL1MF"
    };

    let db = null;
    let privateWorkspace = false;
    function isPrivateWorkspace() { return privateWorkspace; }
    function connectCloud() {
        if (isPrivateWorkspace()) return null;
        if (db) return db;
        try {
            if (typeof firebase !== 'undefined' && firebase.firestore) {
                if (!firebase.apps || !firebase.apps.length) firebase.initializeApp(firebaseConfig);
                db = firebase.firestore();
            }
        } catch (err) {
            console.warn("Firebase initialization warning:", err);
        }
        return db;
    }

    // --- Core DOM Elements ---
    const editor = document.getElementById('editor');
    const preview = document.getElementById('preview');
    const loader = document.getElementById('loader');
    const loaderText = document.getElementById('loader-text');
    const mdToggleBtn = document.getElementById('md-toggle-btn');
    const splitToggleBtn = document.getElementById('split-toggle-btn');
    const copyBtn = document.getElementById('copy-btn');
    const burnBtn = document.getElementById('burn-btn');
    const instantBurnBtn = document.getElementById('instant-burn-btn');
    const newBtn = document.getElementById('new-btn');
    const timerBtn = document.getElementById('timer-btn');
    const nameBtn = document.getElementById('name-btn');
    const infoBtn = document.getElementById('info-btn');
    const zenBtn = document.getElementById('zen-btn');
    const zenExitBtn = document.getElementById('zen-exit-btn');
    const shareBtn = document.getElementById('share-btn');
    const cmdPaletteBtn = document.getElementById('cmd-palette-btn');

    // --- Presence & Profile Elements ---
    const profilePillBtn = document.getElementById('profile-pill-btn');
    const profileAvatarDisplay = document.getElementById('profile-avatar-display');
    const profileNameDisplay = document.getElementById('profile-name-display');
    const profilePreviewAvatar = document.getElementById('profile-preview-avatar');
    const profilePreviewName = document.getElementById('profile-preview-name');
    const peerAvatarsList = document.getElementById('peer-avatars-list');
    const onlineCountText = document.getElementById('online-count-text');
    const onlineCountBadge = document.getElementById('online-count-badge');
    const avatarPresetBtns = document.querySelectorAll('.avatar-preset-btn');
    const profileAvatarFileInput = document.getElementById('profile-avatar-file-input');
    const profileAvatarClearBtn = document.getElementById('profile-avatar-clear-btn');
    const insertImageBtn = document.getElementById('insert-image-btn');
    const noteImageFileInput = document.getElementById('note-image-file-input');

    // --- Modals ---
    const infoModal = document.getElementById('info-modal');
    const shareModal = document.getElementById('share-modal');
    const profileModal = document.getElementById('profile-modal');
    const mergeModal = document.getElementById('merge-modal');
    const cmdPaletteModal = document.getElementById('cmd-palette-modal');
    const customDialogModal = document.getElementById('custom-dialog-modal');
    const collaboratorsModal = document.getElementById('collaborators-modal');
    const collaboratorsList = document.getElementById('collaborators-list');
    const privacyInspectorModal = document.getElementById('privacy-inspector-modal');
    const privacyInspectorBtn = document.getElementById('privacy-inspector-btn');
    const closePrivacyInspector = document.getElementById('close-privacy-inspector');
    const copyInspectionLogBtn = document.getElementById('copy-inspection-log-btn');
    const inspectorPlaintextView = document.getElementById('inspector-plaintext-view');
    const inspectorCiphertextView = document.getElementById('inspector-ciphertext-view');
    const inspectorPlainLength = document.getElementById('inspector-plain-length');
    const inspectorCipherLength = document.getElementById('inspector-cipher-length');
    const inspectorSaltHex = document.getElementById('inspector-salt-hex');
    const inspectorCipherHex = document.getElementById('inspector-cipher-hex');
    const inspectorFormatLabel = document.getElementById('inspector-format-label');
    let lastCipherFormat = 'None';

    // --- Nested Secret Tab Vault Elements ---
    const lockedTabOverlay = document.getElementById('locked-tab-overlay');
    const lockedTabTitle = document.getElementById('locked-tab-title');
    const lockedTabPassInput = document.getElementById('locked-tab-pass-input');
    const lockedTabUnlockBtn = document.getElementById('locked-tab-unlock-btn');
    const lockedTabError = document.getElementById('locked-tab-error');

    // --- Modal Close Buttons ---
    const closeInfo = document.getElementById('close-info');
    const closeShare = document.getElementById('close-share');
    const closeProfile = document.getElementById('close-profile');
    const closeMerge = document.getElementById('close-merge');
    const closeCustomDialog = document.getElementById('close-custom-dialog');
    const closeCollaborators = document.getElementById('close-collaborators');
    const cardExportModal = document.getElementById('card-export-modal');
    const closeCardModal = document.getElementById('close-card-modal');

    // --- Share Modal Inputs ---
    const shareEditLink = document.getElementById('share-edit-link');
    const shareViewLink = document.getElementById('share-view-link');
    const copyEditLink = document.getElementById('copy-edit-link');
    const copyViewLink = document.getElementById('copy-view-link');
    const shareQrImg = document.getElementById('share-qr-img');

    // --- Merge Modal Elements ---
    const mergeServerText = document.getElementById('merge-server-text');
    const mergeLocalText = document.getElementById('merge-local-text');
    const mergeFinalText = document.getElementById('merge-final-text');
    const btnMergeApprove = document.getElementById('btn-merge-approve');
    let activeMergeTabId = null;

    // --- Direct Messaging Elements ---
    const dmWindow = document.getElementById('dm-window');
    const dmTitle = document.getElementById('dm-title');
    const closeDm = document.getElementById('close-dm');
    const dmMessages = document.getElementById('dm-messages');
    const dmInput = document.getElementById('dm-input');
    const dmSend = document.getElementById('dm-send');

    // --- Notes, Editor & HUD Elements ---
    const multiNote2Btn = document.getElementById('multi-note-2-btn');
    const multiPane1Header = document.getElementById('multi-pane-1-header');
    const multiPane1Title = document.getElementById('multi-pane-1-title');
    const multiPane1SingleBtn = document.getElementById('multi-pane-1-single-btn');
    const multiPane2 = document.getElementById('multi-pane-2');
    const multiPane2Select = document.getElementById('multi-pane-2-select');
    const multiPane2MdBtn = document.getElementById('multi-pane-2-md-btn');
    const multiPane2CloseBtn = document.getElementById('multi-pane-2-close-btn');
    const multiPane2Editor = document.getElementById('multi-pane-2-editor');
    const multiPane2Preview = document.getElementById('multi-pane-2-preview');
    let liveHud = document.getElementById('live-hud');
    const hudChars = document.getElementById('hud-chars');
    const hudWords = document.getElementById('hud-words');
    const hudRead = document.getElementById('hud-read');
    const hudTimerBadge = document.getElementById('hud-timer-badge');
    const hudTimerVal = document.getElementById('hud-timer-val');
    const editorMirror = document.getElementById('editor-mirror');
    const cursorsContainer = document.getElementById('cursors-container');
    const themeBtns = document.querySelectorAll('.theme-btn');
    const toastContainer = document.getElementById('toast-container');

    // --- Typography Controls ---
    const fontMonoBtn = document.getElementById('font-mono-btn');
    const fontSansBtn = document.getElementById('font-sans-btn');
    const fontSerifBtn = document.getElementById('font-serif-btn');
    const fontIncBtn = document.getElementById('font-inc-btn');
    const fontDecBtn = document.getElementById('font-dec-btn');
    const fontSizeLabel = document.getElementById('font-size-label');

    // --- Find & Replace Elements ---
    const findToggleBtn = document.getElementById('find-toggle-btn');
    const findReplaceBar = document.getElementById('find-replace-bar');
    const findInput = document.getElementById('find-input');
    const replaceInput = document.getElementById('replace-input');
    const findMatchCount = document.getElementById('find-match-count');
    const findPrevBtn = document.getElementById('find-prev-btn');
    const findNextBtn = document.getElementById('find-next-btn');
    const replaceBtn = document.getElementById('replace-btn');
    const replaceAllBtn = document.getElementById('replace-all-btn');
    const findCloseBtn = document.getElementById('find-close-btn');

    // --- File Export/Import ---
    const exportMdBtn = document.getElementById('export-md-btn');
    const exportTxtBtn = document.getElementById('export-txt-btn');
    const exportJsonBtn = document.getElementById('export-json-btn');
    const exportHtmlBtn = document.getElementById('export-html-btn');
    const importFileBtn = document.getElementById('import-file-btn');
    const fileImportInput = document.getElementById('file-import-input');
    const deleteTabMenuBtn = document.getElementById('delete-tab-menu-btn');
    const exampleGuideBtn = document.getElementById('example-guide-btn');
    const fileExampleGuideBtn = document.getElementById('file-example-guide-btn');
    const aboutOpenGuideBtn = document.getElementById('about-open-guide-btn');

    // --- Stealth & Security Elements ---
    const panicBtn = document.getElementById('panic-btn');
    const panicOverlay = document.getElementById('panic-overlay');
    const panicExitBtn = document.getElementById('panic-exit-btn');
    const duressBtn = document.getElementById('duress-btn');
    const duressModal = document.getElementById('duress-modal');
    const closeDuress = document.getElementById('close-duress');
    const duressPinInput = document.getElementById('duress-pin-input');
    const duressContentInput = document.getElementById('duress-content-input');
    const duressSaveBtn = document.getElementById('duress-save-btn');
    const duressClearBtn = document.getElementById('duress-clear-btn');

    // --- Sensory & Settings Controls ---
    const soundFxBtns = document.querySelectorAll('.sound-fx-btn');
    const glitchToggle = document.getElementById('glitch-toggle');

    // --- Whiteboard Canvas Elements ---
    const canvasContainer = document.getElementById('canvas-container');
    const whiteboardCanvas = document.getElementById('whiteboard-canvas');
    const wbPenBtn = document.getElementById('wb-pen-btn');
    const wbEraserBtn = document.getElementById('wb-eraser-btn');
    const wbColorBtns = document.querySelectorAll('.wb-color');
    const wbSizeSlider = document.getElementById('wb-size');
    const wbUndoBtn = document.getElementById('wb-undo-btn');
    const wbClearBtn = document.getElementById('wb-clear-btn');

    // --- HUD Enhancements & Voice Walkie-Talkie ---
    const hudVoiceBtn = document.getElementById('hud-voice-btn');
    const hudVoiceStatus = document.getElementById('hud-voice-status');
    const hudVoiceMaskTag = document.getElementById('hud-voice-mask-tag');
    const hudVoiceMaskBtn = document.getElementById('hud-voice-mask-btn');
    const hudVoiceMaskToolBtn = document.getElementById('hud-voice-mask-tool-btn');
    const hudDictateBtn = document.getElementById('hud-dictate-btn');
    const hudDictateStatus = document.getElementById('hud-dictate-status');
    const flareBar = document.getElementById('flare-bar');
    const flareBtns = document.querySelectorAll('.flare-btn');
    const hudWpmContainer = document.getElementById('hud-wpm-container');
    const hudWpm = document.getElementById('hud-wpm');
    const hudTasksContainer = document.getElementById('hud-tasks-container');
    const hudTasks = document.getElementById('hud-tasks');

    // --- Screensaver & Themes ---
    const matrixCanvas = document.getElementById('matrix-canvas');
    const ssMenuBtns = document.querySelectorAll('.ss-btn');
    const bgColorPicker = document.getElementById('bg-color-picker');

    // --- Profile Form Elements ---
    const profileNameInput = document.getElementById('profile-name-input');
    const profileAvatarInput = document.getElementById('profile-avatar-input');
    const saveProfileBtn = document.getElementById('save-profile-btn');

    // --- v3.0 Power Suite Elements ---
    const typewriterToggleBtn = document.getElementById('typewriter-toggle-btn');
    const focusToggleBtn = document.getElementById('focus-toggle-btn');
    const focusLineIndicator = document.getElementById('focus-line-indicator');
    const spotlightToggleBtn = document.getElementById('spotlight-toggle-btn');
    const codeRunnerToggleBtn = document.getElementById('code-runner-toggle-btn');
    const hudLaserBtn = document.getElementById('hud-laser-btn');
    const hudRunnerBtn = document.getElementById('hud-runner-btn');
    const laserCanvas = document.getElementById('laser-canvas');

    const stegOpenBtn = document.getElementById('steg-open-btn');
    const stegModal = document.getElementById('steg-modal');
    const closeSteg = document.getElementById('close-steg');
    const stegTabHide = document.getElementById('steg-tab-hide');
    const stegTabExtract = document.getElementById('steg-tab-extract');
    const stegPanelHide = document.getElementById('steg-panel-hide');
    const stegPanelExtract = document.getElementById('steg-panel-extract');
    const stegCanvas = document.getElementById('steg-canvas');
    const stegCarrierDropzone = document.getElementById('steg-carrier-dropzone');
    const stegCarrierFile = document.getElementById('steg-carrier-file');
    const stegGenPatternBtn = document.getElementById('steg-gen-pattern-btn');
    const stegHideText = document.getElementById('steg-hide-text');
    const stegLoadCurrentBtn = document.getElementById('steg-load-current-btn');
    const stegHidePass = document.getElementById('steg-hide-pass');
    const stegEncodeBtn = document.getElementById('steg-encode-btn');
    const stegRevealDropzone = document.getElementById('steg-reveal-dropzone');
    const stegRevealPrompt = document.getElementById('steg-reveal-prompt');
    const stegRevealPreview = document.getElementById('steg-reveal-preview');
    const stegRevealFile = document.getElementById('steg-reveal-file');
    const stegRevealPass = document.getElementById('steg-reveal-pass');
    const stegExtractedContainer = document.getElementById('steg-extracted-container');
    const stegExtractedText = document.getElementById('steg-extracted-text');
    const stegLoadEditorBtn = document.getElementById('steg-load-editor-btn');
    const stegNewTabBtn = document.getElementById('steg-new-tab-btn');
    const stegDecodeBtn = document.getElementById('steg-decode-btn');

    const wormholeOpenBtn = document.getElementById('wormhole-open-btn');
    const wormholeModal = document.getElementById('wormhole-modal');
    const closeWormhole = document.getElementById('close-wormhole');
    const wormholePeersList = document.getElementById('wormhole-peers-list');
    const wormholeDropzone = document.getElementById('wormhole-dropzone');
    const wormholeFileInput = document.getElementById('wormhole-file-input');
    const wormholeFileMeta = document.getElementById('wormhole-file-meta');
    const wormholeFileName = document.getElementById('wormhole-file-name');
    const wormholeFileSize = document.getElementById('wormhole-file-size');
    const wormholeDropPrompt = document.getElementById('wormhole-drop-prompt');
    const wormholeProgressContainer = document.getElementById('wormhole-progress-container');
    const wormholeStatusText = document.getElementById('wormhole-status-text');
    const wormholePercentage = document.getElementById('wormhole-percentage');
    const wormholeProgressFill = document.getElementById('wormhole-progress-fill');
    const wormholeSpeedText = document.getElementById('wormhole-speed-text');
    const wormholeSendBtn = document.getElementById('wormhole-send-btn');
 
    // --- Biometric Voice Mask Modal ---
    const voiceMaskModal = document.getElementById('voice-mask-modal');
    const closeVoiceMask = document.getElementById('close-voice-mask');
    const audioSignalDot = document.getElementById('audio-signal-dot');
    const voiceMonitorLabel = document.getElementById('voice-monitor-label');
    const voiceTestMonitorBtn = document.getElementById('voice-test-monitor-btn');
    const voiceTestIcon = document.getElementById('voice-test-icon');
    const voiceTestText = document.getElementById('voice-test-text');
    const voiceVisualizerCanvas = document.getElementById('voice-visualizer-canvas');
    const voicePresetCards = document.querySelectorAll('.voice-preset-card');
    const voiceModalToggleBtn = document.getElementById('voice-modal-toggle-btn');
    const voiceModalToggleIcon = document.getElementById('voice-modal-toggle-icon');
    const voiceModalToggleText = document.getElementById('voice-modal-toggle-text');

    const codeRunnerDrawer = document.getElementById('code-runner-drawer');
    const runnerModeBadge = document.getElementById('runner-mode-badge');
    const runCodeBtn = document.getElementById('run-code-btn');
    const clearConsoleBtn = document.getElementById('clear-console-btn');
    const closeRunnerBtn = document.getElementById('close-runner-btn');
    const consoleOutput = document.getElementById('console-output');
    const sandboxIframeContainer = document.getElementById('sandbox-iframe-container');
    const sandboxIframe = document.getElementById('sandbox-iframe');

    const slashPopup = document.getElementById('slash-popup');
    const slashItems = document.getElementById('slash-items');

    // --- State Variables ---
    let isSplitMode = false;
    let isMarkdown = false;
    let isBurnMode = false;
    let isReadOnly = false;
    let closeAllDropdowns = function() {
        document.querySelectorAll('.dropdown-menu').forEach(m => {
            m.classList.remove('show');
            m.classList.remove('hidden');
        });
        document.querySelectorAll('.dropdown-group').forEach(g => {
            g.classList.remove('active');
        });
    };
    let currentToken = '';
    let urlKey = null;
    let vaultPassword = null;
    // Live notes use a one-way id (prefix_<hash>). The read-only snapshot uses
    // a view-key-derived id; the bare id is legacy read-only.
    let liveDocId = '';
    let viewKey = null;
    let viewExpiresAt = null;
    let viewLinkGeneration = 0;
    let viewExpiryLocalPending = false;
    let viewLinkRotating = false;
    let noteViewsPending = 0;
    let migratingLegacyWorkspace = false;
    let activeWorkspaceRef = null;
    let lastViewPayload = '';
    let debounceTimeout = null;
    let saveMaxWaitTimer = null;
    const SAVE_DEBOUNCE_MS = 300;
    const SAVE_MAX_WAIT_MS = 1000;

    // Status only: a late cloud acknowledgement must not certify a newer edit.
    let saveUiRevision = 0;
    let localSaveCheckpoint = null;
    let cloudSaveCheckpoint = null;
    // True after a save error, timeout or incomplete merge: the cloud copy is
    // not known to match local state, so a clean no-op save must not certify it.
    let cloudSaveUncertain = false;

    function scheduleWorkspaceSave() {
        if (isReadOnly || isBurnMode) return;
        ++saveUiRevision;
        setSaveStatus('editing');
        if (debounceTimeout) clearTimeout(debounceTimeout);
        debounceTimeout = setTimeout(() => {
            if (saveMaxWaitTimer) {
                clearTimeout(saveMaxWaitTimer);
                saveMaxWaitTimer = null;
            }
            saveWorkspace();
        }, SAVE_DEBOUNCE_MS);

        if (!saveMaxWaitTimer) {
            saveMaxWaitTimer = setTimeout(() => {
                saveMaxWaitTimer = null;
                if (debounceTimeout) {
                    clearTimeout(debounceTimeout);
                    debounceTimeout = null;
                }
                saveWorkspace();
            }, SAVE_MAX_WAIT_MS);
        }
    }

    let unsubscribeWorkspace = null;
    let timerMinutes = null;
    let countdownInterval = null;
    let isTyping = false;
    let typingTabId = null;
    let typingResetTimeout = null;
    const dirtyTabIds = new Set();
    // Pin/color/label changes are saved separately from note bodies.
    const metadataDirtyTabIds = new Set();
    let isTabOrderDirty = false;

    function isTypingInTab(tid) {
        return isTyping && (typingTabId === tid);
    }

    // Short content fingerprint. Only used to recognise a body again, never as
    // encryption or as a uniqueness guarantee. The pure helpers live in
    // sync-engine.js (window.QPSync).
    function contentFingerprint(text) { return QPSync.contentFingerprint(text); }
    function isStaleSelfEchoBody(content, localContent, isSelfWriterFlag, isInitialLoadFlag, sentKeys) {
        return QPSync.isStaleSelfEchoBody(content, localContent, isSelfWriterFlag, isInitialLoadFlag, sentKeys);
    }
    function shouldDelayPendingBody(options) { return QPSync.shouldDelayPendingBody(options); }

    // True when a cloud body is a note body this device sent in this session.
    // Such a body is our own history, not a collaborator edit. Merging it into
    // newer local text pasted the old tail into the sentence again.
    function isOwnSentBody(tid, text) {
        if (!tid || typeof text !== 'string' || text === '') return false;
        if (lastSentByMeTabs[tid] !== undefined && lastSentByMeTabs[tid] === text) return true;
        const keys = lastSentBodyKeys[tid];
        return Array.isArray(keys) && keys.includes(contentFingerprint(text));
    }

    // True when a snapshot must never be merged into the local note: this
    // device already sent that body earlier, so the local text is newer.
    function isStaleOwnHistoryBody(tid, localText, remoteText) {
        return typeof remoteText === 'string' && remoteText !== '' &&
            remoteText !== localText && isOwnSentBody(tid, remoteText);
    }

    function rememberSentBody(tid, text) {
        if (!tid) return;
        const key = contentFingerprint(text);
        const recent = lastSentBodyKeys[tid] || (lastSentBodyKeys[tid] = []);
        if (recent[recent.length - 1] !== key) recent.push(key);
        // Keep a wide window. A slow connection can deliver an older own body
        // many saves late; a short window let that body be merged as if a
        // collaborator had written it, and the note repeated its last words.
        // 4096 saves cover about one hour of continuous typing; the entries
        // are tiny hashes.
        while (recent.length > 4096) recent.shift();
    }
    let activeTabId = 'main';
    let tabsData = { 'main': { name: 'main.txt', content: '', is_encrypted: false } };
    let tabOrder = ['main'];

    // Multi-Note Side-by-Side View State (Max 2 notes open simultaneously)
    let multiNoteMode = 1; // 1 = Single Note, 2 = 2 Notes Side-by-Side
    let multiPaneTabs = { pane2: null };
    let multiPanePreviews = { pane2: false };
    let lastSyncedServerTabs = {};
    // Content last observed from another writer (or the initial snapshot).
    // Unlike lastSyncedServerTabs this is not advanced by our own saves, so a
    // simultaneous remote edit still has the pre-edit base to merge against.
    let lastRemoteTabs = {};
    // True when lastRemoteTabs holds this device's own save, not a snapshot
    // from another writer. A local save is not a shared ancestor for another
    // client's concurrent first save.
    let lastRemoteWasOwnSave = {};
    // The shared base before this client's own save. If a concurrent remote
    // write does not contain the new save, this older base is the real common
    // ancestor and must be used instead of a whole-document concatenation.
    let previousOwnSaveBases = {};
    // Content of the tab when the current local edit began. This is the base
    // for a three-way merge even when our own save acknowledgement replaced
    // lastRemoteTabs before a concurrent remote write arrived.
    let editBaseTabs = {};
    // Fingerprint of the last (base, remote) pair merged into each tab.
    // Firestore can deliver the same snapshot again (cursor heartbeats rewrite
    // the document); merging it twice pasted the same words again and again.
    let lastMergedRemoteKeys = {};
    // Fingerprints of the last note bodies this device sent to the cloud. A late
    // echo of an older save must never overwrite or revive newer local text.
    let lastSentBodyKeys = {};
    // Last locked-tab manifest observed from the cloud. It lets a fresh client
    // enforce a lock even when a stale writer uploads a plaintext payload.
    let lastLockManifest = {};
    let lastSentByMeTabs = {};
    let lastSavedTabsJSON = "";
    let tabsContentDirty = false;
    let isPollsDirty = false;
    let pendingCloudSaveAfterInit = false;
    let localSyncChannel = null;
    let isCloudQuotaExceeded = false;
    let hasWarnedQuota = false;
    let lastFirestoreCursorSync = 0;
    let peerCursorsData = {}; // cid -> { pos, name, pubKey, avatar, tabId }
    let activeChatId = null;
    let unreadMessages = {};
    let decryptedCache = {};
    let globalDms = {};
    let myPrivateKey = null;
    let myPublicKeyJwk = null;
    let currentActiveUsers = new Map();

    // Collaborator Neon Color Palette
    const PEER_COLORS = [
        { color: '#00fff9', text: '#000' }, // Cyan
        { color: '#00ff88', text: '#000' }, // Emerald
        { color: '#ff007f', text: '#fff' }, // Hot Pink
        { color: '#ffd600', text: '#000' }, // Gold
        { color: '#a855f7', text: '#fff' }, // Purple
        { color: '#ff6b35', text: '#fff' }, // Orange
        { color: '#38bdf8', text: '#000' }  // Sky Blue
    ];

    function getPeerColor(peerId) {
        let hash = 0;
        const str = peerId || 'anon';
        for (let i = 0; i < str.length; i++) hash = (hash << 5) - hash + str.charCodeAt(i);
        const index = Math.abs(hash) % PEER_COLORS.length;
        return PEER_COLORS[index];
    }

    // Remote typing hint for the split-pane note picker. The tab strip is gone,
    // but the Pane 2 picker still shows when a collaborator edits another note.
    const remoteTabActivity = new Map();
    function isTabCurrentlyViewedLocally(tid) {
        if (!tid) return false;
        if (tid === activeTabId) return true;
        if (multiNoteMode === 2 && multiPaneTabs && multiPaneTabs.pane2 === tid) return true;
        return false;
    }
    function triggerTabRemoteActivity(tid) {
        if (!tid) return;
        if (isTabCurrentlyViewedLocally(tid)) {
            clearTabRemoteActivity(tid);
            return;
        }
        const existing = remoteTabActivity.get(tid);
        if (existing && existing.timeoutId) clearTimeout(existing.timeoutId);
        const timeoutId = setTimeout(() => clearTabRemoteActivity(tid), 3200);
        remoteTabActivity.set(tid, { timestamp: Date.now(), timeoutId });
        if (multiNoteMode === 2 && typeof updateMultiPaneSelectors === 'function') {
            updateMultiPaneSelectors();
        }
    }
    function clearTabRemoteActivity(tid) {
        if (!tid) return;
        const existing = remoteTabActivity.get(tid);
        if (!existing) return;
        if (existing.timeoutId) clearTimeout(existing.timeoutId);
        remoteTabActivity.delete(tid);
        if (multiNoteMode === 2 && typeof updateMultiPaneSelectors === 'function') {
            updateMultiPaneSelectors();
        }
    }

    // v3.0 Power Suite State
    let isTypewriterMode = false;
    let isFocusMode = false;
    let isSpotlightMode = false;
    let isLaserActive = false;
    let localLaser = { x: null, y: null, visible: false, inBounds: false, opacity: 0 };
    let laserTrail = [];
    let remoteLasers = {}; // cid -> { x, y, targetX, targetY, trail: [], color, name, active, opacity, lastUpdate }
    let laserCtx = null;
    let laserAnimId = null;
    let workspacePolls = {}; // pollId -> { options: { optIdx: [cids] } }
    let selectedWormholePeer = null;
    let selectedWormholeFile = null;
    let wormholePeerConn = null;
    let wormholeDataChannel = null;
    let incomingFileBuffer = [];
    let incomingFileMeta = null;
    let incomingReceivedBytes = 0;
    let lastProcessedWormholeTimestamp = 0;
    let slashFilteredTemplates = [];
    let slashSelectedIndex = 0;
    let slashActive = false;
    let slashQuery = '';
    let slashCaretPos = 0;
    let slashStartIndex = -1;

    let lastFocusedPane = 1;
    let isPanicActive = false;
    let originalDocumentTitle = document.title;
    const deletedTabIds = new Set();
    const lastWireCiphertext = {};
    const processedWormholeSignalIds = new Set();
    let isWormholeTransferring = false;

    // Mechanical Audio & Sensory State
    let audioFxProfile = safeStorageGet('quickpad_audio_fx', 'off');
    let isGlitchDecryptEnabled = safeStorageGet('quickpad_glitch_decrypt', 'true') !== 'false';
    let keystrokeHistory = [];
    let currentWpm = 0;
    let latestFlare = null;
    let lastEscapeTime = 0;

    // Duress Decoy State (Hashed PIN storage — never repopulated in cleartext)
    let duressPinHash = safeStorageGet('quickpad_duress_pin_hash', '');
    let legacyDuressPin = safeStorageGet('quickpad_duress_pin', '');
    if (legacyDuressPin && !duressPinHash) {
        // Migrate legacy plaintext PIN to hashed form immediately
        duressPinHash = (typeof CryptoJS !== 'undefined')
            ? ('qp_dh1:' + CryptoJS.SHA256('qp_duress_salt_v1:' + legacyDuressPin).toString())
            : ('qp_dp0:' + legacyDuressPin);
        safeStorageSet('quickpad_duress_pin_hash', duressPinHash);
        safeStorageRemove('quickpad_duress_pin');
        legacyDuressPin = '';
    }
    let duressContent = safeStorageGet('quickpad_duress_content', '');
    let isDuressUnlocked = false;

    function hashDuressPinValue(pin) {
        if (!pin) return '';
        if (typeof CryptoJS !== 'undefined') {
            return 'qp_dh1:' + CryptoJS.SHA256('qp_duress_salt_v1:' + pin).toString();
        }
        return 'qp_dp0:' + pin;
    }

    function verifyDuressPin(entered) {
        if (!entered || !duressPinHash) return false;
        const trimmed = entered.trim();
        if (duressPinHash.startsWith('qp_dh1:') && typeof CryptoJS !== 'undefined') {
            return duressPinHash === ('qp_dh1:' + CryptoJS.SHA256('qp_duress_salt_v1:' + trimmed).toString());
        }
        if (duressPinHash.startsWith('qp_dp0:')) {
            return duressPinHash === ('qp_dp0:' + trimmed);
        }
        return duressPinHash === trimmed;
    }

    // Whiteboard Canvas State
    let wbCtx = null;
    let wbIsDrawing = false;
    let wbLastX = 0;
    let wbLastY = 0;
    let wbStrokeMeta = null;
    let wbColor = '#00fff9';
    let wbSize = 4;
    let wbTool = 'pen';
    let wbHistory = [];
    let strokeBatch = [];
    let strokeBatchTimeout = null;
    let wbSaveDebounceTimer = null;
    let strokesUnsubscribe = null;

    // WebRTC Voice Walkie-Talkie State
    let localAudioStream = null;
    let isVoiceActive = false;
    let isVoiceTransmitting = false;
    let isDictating = false;
    let recognition = null;
    let voicePeerConnections = {};

    // User Profile
    let myUsername = safeStorageGet('quickpad_username', 'Anon');
    let myAvatarUrl = safeStorageGet('quickpad_avatar', '');

    // Welcome template for new guide notes
    const WELCOME_CHECKLIST_TEMPLATE = `# ⚡ Welcome to QuickPad v5.2 Pro

Your hyper-fast, serverless scratchpad with **zero-knowledge end-to-end encryption**.
Everything you type is encrypted directly in your browser with AES-256 before leaving your device. No signups, no trackers, 100% private.

### 🚀 Getting Started Checklist
- [x] Create a private workspace (You're here!)
- [ ] Upload or drag & drop documents (.docx Word, .pdf, .txt, .md, code)
- [ ] Try formatting text with the floating toolbar (Highlight any text)
- [ ] Start a Pomodoro focus sprint with the 🍅 timer in the bottom HUD
- [ ] Export a beautiful image card from File -> Export Note as Image Card
- [ ] Inspect your encryption live with the 🛡️ Shield button in the header
- [ ] Share your note or create a password-protected link via 🔗 Share

### 💡 Pro Tips & Shortcuts
- **⚡ Command Palette:** Press \`Cmd+K\` (or \`Ctrl+K\`) for instant actions and recent notes.
- **📄 Document Upload:** Upload or drag & drop Word documents (\`.docx\`), PDFs, Markdown, text, and code files to edit them directly.
- **🎨 Markdown Preview:** Press \`Option+M\` / \`Cmd+M\` on Mac (or \`Alt+M\` on Windows) / \`Option+S\` for Split View.
- **👥 2-Note Split View:** Press \`Option+2\` on Mac (or \`Alt+2\` on Windows) to edit two notes side-by-side.
- **🎨 Whiteboard:** Create a new note with a name ending in \`.draw\` (e.g. \`sketch.draw\`) for real-time drawing.
- **🔒 Secret Vault:** Open a note card's ⋯ menu and choose **Lock note** to add a passphrase for nested privacy.
- **🕶️ Panic Camouflage:** Press \`Alt+P\` or double-tap \`Esc\` to instantly disguise your screen.
`;

    // Custom Background & Theme Restore
    function applyThemeClass(themeName) {
        if (!document.body) return;
        const toRemove = [];
        document.body.classList.forEach(cls => {
            if (cls.startsWith('theme-')) toRemove.push(cls);
        });
        toRemove.forEach(cls => document.body.classList.remove(cls));
        const normalized = (themeName && typeof themeName === 'string') ? themeName.trim() : '';
        if (normalized) {
            normalized.split(/\s+/).forEach(cls => {
                if (cls) document.body.classList.add(cls);
            });
        }
        document.querySelectorAll('.theme-btn').forEach(btn => {
            btn.classList.toggle('active', (btn.getAttribute('data-theme') || '') === normalized);
        });
    }

    function applyCustomBgColor(hexColor) {
        if (!hexColor || !/^#[0-9a-fA-F]{6}$/.test(hexColor)) {
            document.documentElement.style.removeProperty('--bg-color');
            document.body.style.backgroundColor = '';
            document.body.classList.remove('light-bg');
            const metaTheme = document.querySelector('meta[name="theme-color"]');
            if (metaTheme) metaTheme.setAttribute('content', '#0b0f19');
            return;
        }
        document.documentElement.style.setProperty('--bg-color', hexColor);
        document.body.style.backgroundColor = hexColor;
        const r = parseInt(hexColor.slice(1, 3), 16);
        const g = parseInt(hexColor.slice(3, 5), 16);
        const b = parseInt(hexColor.slice(5, 7), 16);
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        document.body.classList.toggle('light-bg', lum > 0.55);
        const metaTheme = document.querySelector('meta[name="theme-color"]');
        if (metaTheme) metaTheme.setAttribute('content', hexColor);
    }

    // --- Authenticated QPV3 envelopes (see qp-crypto.js) ---
    // Legacy QPSEC1/U2FsdGVkX1 payloads remain readable so existing vaults keep working.
    const SECRET_ENVELOPE_PREFIX = 'QPSEC1:';
    const SECRET_ENVELOPE_V2_PREFIX = 'QPSEC2:';
    const TAB_NAME_ENVELOPE_PREFIX = 'QPN3:';
    const QP = (typeof window !== 'undefined' && window.QPCrypto) ? window.QPCrypto : null;

    function qpScope(kind) { return kind + '|' + (currentToken || 'local'); }
    // Shape rules live in qp-crypto.js so tools/compat-test.mjs exercises the
    // exact policy the app uses rather than a copy of it.
    function isEnvelopeContent(value) { return QP ? QP.isSealedValue(value) : false; }
    function isSecretEnvelope(value) {
        return QP ? QP.isSecretPayload(value, SECRET_ENVELOPE_PREFIX, SECRET_ENVELOPE_V2_PREFIX) : false;
    }
    // Pre-QPV3 secret tabs are CryptoJS payloads. Keep them readable, but never
    // treat a plaintext note body as a payload.
    function isLegacySecretBody(value) {
        return typeof value === 'string' && value.startsWith('U2FsdGVkX1') && value.length > 24;
    }
    function looksLikeSecretBody(value) {
        return isSecretEnvelope(value) || isLegacySecretBody(value);
    }

    // A v119 client can wrap an already-sealed (QPV3S) note in a legacy AES
    // layer. Peel at most a few nested layers; anything deeper is corruption.
    const MAX_ENVELOPE_UNWRAP = 4;
    const SKIP_UNREADABLE_TAB = Symbol('skipUnreadableTab');
    let hasWarnedUnreadableTab = false;

    // Never re-seal a body that is still ciphertext: that would wrap the note
    // twice and leave it unreadable. Leaving the cloud copy untouched is safe.
    function noteSkippedUnreadableTab() {
        if (hasWarnedUnreadableTab) return;
        hasWarnedUnreadableTab = true;
        try {
            if (typeof showToast === 'function') {
                showToast('A note could not be decrypted, so it was left unchanged in the cloud. Reload this page on the updated version.', 'warning', 9000);
            }
        } catch (e) {}
    }

    // Workspace payloads are keyed by the high-entropy URL-fragment key, so the
    // key schedule is a fast SHA-512 derivation rather than a slow PBKDF2.
    function sealWorkspaceContent(plaintext) {
        if (!vaultPassword || !QP) return null;
        try { return QP.sealFast(plaintext, vaultPassword, qpScope('vault')); } catch (e) { return null; }
    }

    function openWorkspaceContent(ciphertext) {
        if (typeof ciphertext !== 'string' || !ciphertext || !vaultPassword || !QP) return null;
        // Legacy clients (the deployed v119 build) re-encrypt whatever they read,
        // so a note can arrive as legacy AES around a QPV3S envelope. The shared
        // opener handles both formats and the bounded nesting limit.
        return QP.openWorkspaceLayers(ciphertext, vaultPassword, qpScope('vault'), MAX_ENVELOPE_UNWRAP);
    }

    // File names are content too: keep them out of the relay's metadata view.
    function sealTabName(name) {
        if (!name) return name;
        // Fail closed: a name is never uploaded in the clear.
        if (!vaultPassword || !QP) throw new Error('Encryption engine unavailable');
        try {
            return QP.sealTabName(String(name), vaultPassword, qpScope('tabname'));
        } catch (e) {
            throw new Error('Tab name sealing failed');
        }
    }

    function openTabName(name) {
        if (typeof name !== 'string' || !name) return 'note.txt';
        if (!name.startsWith(TAB_NAME_ENVELOPE_PREFIX)) return name;
        if (!vaultPassword || !QP) return 'note.txt';
        // A plaintext name that merely starts with the label is not ciphertext.
        if (!QP.isEnvelopeShape(name.slice(TAB_NAME_ENVELOPE_PREFIX.length))) return name;
        const dec = QP.openTabName(name, vaultPassword, qpScope('tabname'));
        return dec || 'note.txt';
    }

    function secretTabSalt() {
        return QP ? QP.stableSalt('secrettab|' + (currentToken || 'local')) : null;
    }

    async function warmSecretTabPass(pass) {
        if (!QP || !pass) return false;
        try { return await QP.warmPass(pass, secretTabSalt()); } catch (e) { return false; }
    }

    // Synchronous path: only valid once warmSecretTabPass() has run for this pass.
    function encryptSecretTabContent(plaintext, pass) {
        if (!pass || typeof CryptoJS === 'undefined' || !QP) return '';
        try {
            const sealed = QP.sealPassCached(SECRET_ENVELOPE_PREFIX + (plaintext || ''), pass, secretTabSalt());
            return sealed ? SECRET_ENVELOPE_V2_PREFIX + sealed : '';
        } catch (e) { return ''; }
    }

    async function encryptSecretTabContentAsync(plaintext, pass) {
        if (!pass || !QP) return '';
        try {
            const sealed = await QP.sealPass(SECRET_ENVELOPE_PREFIX + (plaintext || ''), pass, secretTabSalt());
            return sealed ? SECRET_ENVELOPE_V2_PREFIX + sealed : '';
        } catch (e) { return ''; }
    }

    function decryptSecretTabContent(ciphertext, pass) {
        if (!ciphertext || !pass || typeof CryptoJS === 'undefined' || !QP) return { ok: false, text: '' };
        // Same nested-layer problem as workspace notes: an old client can wrap a
        // QPSEC2 blob in legacy AES(pass). qp-crypto owns the shared unwrapping.
        const res = QP.openSecretLayers(ciphertext, pass, SECRET_ENVELOPE_PREFIX, SECRET_ENVELOPE_V2_PREFIX, MAX_ENVELOPE_UNWRAP);
        if (res.needKeyEnvelope) return { ok: false, text: '', needKey: true, envelope: res.needKeyEnvelope };
        if (res.opened === null) return { ok: false, text: '' };
        if (res.opened.startsWith(SECRET_ENVELOPE_PREFIX)) {
            return { ok: true, text: res.opened.slice(SECRET_ENVELOPE_PREFIX.length) };
        }
        // Legacy secret tab encrypted without envelope
        if (res.opened) return { ok: true, text: res.opened };
        if (res.sawAuthenticated) return { ok: true, text: '' };
        return { ok: false, text: '' };
    }

    async function decryptSecretTabContentAsync(ciphertext, pass) {
        const syncRes = decryptSecretTabContent(ciphertext, pass);
        if (syncRes.ok || !syncRes.needKey || !QP) return syncRes;
        try {
            const inner = await QP.openPass(syncRes.envelope, pass);
            if (inner === null) return { ok: false, text: '' };
            const text = inner.startsWith(SECRET_ENVELOPE_PREFIX)
                ? inner.slice(SECRET_ENVELOPE_PREFIX.length)
                : inner;
            return { ok: true, text };
        } catch (e) {
            return { ok: false, text: '' };
        }
    }

    // One mapper for both callers. When the caller can wait for a fresh PBKDF2
    // derive, stored blobs are skipped so a stale sealed payload can never win
    // over the tab's current plaintext.
    function buildTabsSnapshotCore(tabsObj, allowStoredBlob) {
        const safeTabs = {};
        if (!tabsObj || typeof tabsObj !== 'object') return safeTabs;
        for (let tid in tabsObj) {
            const t = tabsObj[tid];
            if (!t) continue;
            if (t.is_secret) {
                let encBlob = '';
                if (t.secret_pass) {
                    try { encBlob = encryptSecretTabContent(t.content || '', t.secret_pass); } catch(e) {}
                }
                if (!encBlob && (allowStoredBlob || !t.secret_pass)) {
                    if (t.encrypted_blob) encBlob = t.encrypted_blob;
                    else if (t.content && isSecretEnvelope(t.content)) encBlob = t.content;
                }
                safeTabs[tid] = {
                    name: t.name,
                    content: '',
                    encrypted_blob: encBlob,
                    is_encrypted: !!t.is_encrypted,
                    is_secret: true,
                    lock_epoch: t.lock_epoch || 0,
                    pinned: !!t.pinned,
                    pin_rev: typeof t.pin_rev === 'string' ? t.pin_rev : '',
                    color: normalizeNoteColor(t.color),
                    color_rev: typeof t.color_rev === 'string' ? t.color_rev : '',
                    labels: normalizeNoteLabels(t.labels),
                    label_revs: cloneNoteLabelRevs(t.label_revs),
                    updated_at: Number(t.updated_at) > 0 ? Number(t.updated_at) : 0,
                    secret_pass: null
                };
            } else {
                safeTabs[tid] = {
                    name: t.name,
                    content: t.content || '',
                    is_encrypted: !!t.is_encrypted,
                    is_secret: false,
                    pinned: !!t.pinned,
                    pin_rev: typeof t.pin_rev === 'string' ? t.pin_rev : '',
                    color: normalizeNoteColor(t.color),
                    color_rev: typeof t.color_rev === 'string' ? t.color_rev : '',
                    labels: normalizeNoteLabels(t.labels),
                    label_revs: cloneNoteLabelRevs(t.label_revs),
                    updated_at: Number(t.updated_at) > 0 ? Number(t.updated_at) : 0
                };
            }
        }
        return safeTabs;
    }

    // Synchronous variant for BroadcastChannel: keeps message order deterministic
    // and never posts a Promise. Secret tabs use the cached key, their last
    // sealed blob, or nothing at all (plaintext never crosses the channel).
    function sanitizeTabsSnapshotSync(tabsObj) {
        return buildTabsSnapshotCore(tabsObj, true);
    }

    async function buildSanitizedTabsSnapshot(tabsObj, onStaleSecret) {
        const safeTabs = buildTabsSnapshotCore(tabsObj, false);
        if (!tabsObj || typeof tabsObj !== 'object') return safeTabs;
        // Key-cache miss: derive once so a backup or recovery cache is never blank
        // and never silently stale.
        for (let tid in tabsObj) {
            const t = tabsObj[tid];
            if (!t || !t.is_secret) continue;
            const safe = safeTabs[tid];
            let encBlob = safe.encrypted_blob;
            if (!encBlob && t.secret_pass) {
                encBlob = await encryptSecretTabContentAsync(t.content || '', t.secret_pass);
            }
            if (!encBlob) {
                if (t.secret_pass && onStaleSecret) onStaleSecret();
                if (t.encrypted_blob) encBlob = t.encrypted_blob;
                else if (t.content && isSecretEnvelope(t.content)) encBlob = t.content;
            }
            if (encBlob) safe.encrypted_blob = encBlob;
            else if (!t.secret_pass && onStaleSecret) onStaleSecret();
        }
        return safeTabs;
    }

    async function serializeTabsForLocalCache(tabsObj, onStaleSecret) {
        const json = JSON.stringify(await buildSanitizedTabsSnapshot(tabsObj, onStaleSecret));
        // Fail closed: never persist note bodies to localStorage in the clear.
        if (!vaultPassword || !QP) return null;
        try {
            const sealed = sealWorkspaceContent(json);
            if (sealed) return 'QP_LC_ENC1:' + sealed;
        } catch (e) {}
        return null;
    }

    let tabsCacheWriteGeneration = 0;

    async function persistTabsCache(token) {
        if (!token || isBurnMode || isDuressUnlocked) return false;
        const generation = ++tabsCacheWriteGeneration;
        let complete = true;
        const cache = await serializeTabsForLocalCache(tabsData, () => { complete = false; });
        // A newer mutation may have written the cache while this snapshot was
        // being built. Never let an older, unlocked snapshot win the race.
        if (generation !== tabsCacheWriteGeneration || isBurnMode || isDuressUnlocked) return null;
        return complete && !!cache && safeStorageSet('quickpad_cached_tabs_' + token, cache);
    }

    // Write the locked snapshot synchronously before returning to the event
    // loop. This gives an immediate reload the locked state without waiting for
    // a potentially slow multi-tab PBKDF2 pass, and it invalidates any cache
    // write that was already in flight from before the lock.
    function persistTabsCacheSync(token) {
        if (!token || !vaultPassword || !QP || isBurnMode || isDuressUnlocked) return false;
        try {
            // An unlocked note must be freshly sealed or this checkpoint failed.
            const snapshot = buildTabsSnapshotCore(tabsData, false);
            if (Object.values(snapshot).some(tab => tab.is_secret && !tab.encrypted_blob)) return false;
            const sealed = sealWorkspaceContent(JSON.stringify(snapshot));
            if (!sealed || !safeStorageSet('quickpad_cached_tabs_' + token, 'QP_LC_ENC1:' + sealed)) return false;
            ++tabsCacheWriteGeneration;
            return true;
        } catch (e) { return false; }
    }

    function validCachedTabs(value) {
        return !!value && typeof value === 'object' && !Array.isArray(value) &&
            Object.entries(value).every(([id, tab]) =>
                id && !Object.hasOwn(Object.prototype, id) &&
                tab && typeof tab === 'object' && !Array.isArray(tab) &&
                typeof tab.name === 'string' && (tab.content == null || typeof tab.content === 'string'));
    }

    function deserializeTabsFromLocalCache(raw, storageKey) {
        if (!raw || typeof raw !== 'string') return null;
        try {
            if (raw.startsWith('QP_LC_ENC1:')) {
                if (!vaultPassword || typeof CryptoJS === 'undefined') return null;
                const body = raw.slice('QP_LC_ENC1:'.length);
                const dec = isEnvelopeContent(body)
                    ? openWorkspaceContent(body)
                    : CryptoJS.AES.decrypt(body, vaultPassword).toString(CryptoJS.enc.Utf8);
                return dec ? JSON.parse(dec) : null;
            }
            const legacy = JSON.parse(raw);
            // Replace legacy plaintext atomically. If storage is full, keep the
            // only recovery copy intact and make the exposure visible.
            if (!validCachedTabs(legacy)) return null;
            if (storageKey) {
                const resealed = sealWorkspaceContent(JSON.stringify(legacy));
                if (!resealed || !safeStorageSet(storageKey, 'QP_LC_ENC1:' + resealed)) {
                    showToast('Your older local copy is still unencrypted. Export an encrypted backup and free browser storage before editing.', 'warning', 12000);
                }
            }
            return legacy;
        } catch (e) {
            return null;
        }
    }

    let customBgColor = safeStorageGet('quickpad_bg', '');
    if (customBgColor) applyCustomBgColor(customBgColor);
    const savedTheme = safeStorageGet('quickpad_theme', '');
    applyThemeClass(savedTheme);

    // Reduce Motion & Comfort preference. Defaults to the system preference
    // until the user makes an explicit choice in Settings.
    const reduceMotionQuery = (typeof window.matchMedia === 'function')
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    const storedReduceMotion = safeStorageGet('quickpad_reduce_motion', null);
    let reduceMotionEnabled = storedReduceMotion === '1' ||
        (storedReduceMotion === null && !!(reduceMotionQuery && reduceMotionQuery.matches));

    function applyReduceMotion(enabled, persist = true) {
        reduceMotionEnabled = !!enabled;
        if (document.body) document.body.classList.toggle('reduce-motion', reduceMotionEnabled);
        const toggle = document.getElementById('reduce-motion-toggle');
        if (toggle) toggle.checked = reduceMotionEnabled;
        if (persist) safeStorageSet('quickpad_reduce_motion', reduceMotionEnabled ? '1' : '0');
    }
    applyReduceMotion(reduceMotionEnabled, false);

    // Screensaver Timeout State
    let storedTime = safeStorageGet('quickpad_screensaver_time', null);
    let screensaverTimeoutMins = storedTime !== null && !isNaN(parseInt(storedTime, 10)) ? parseInt(storedTime, 10) : 2;
    if (storedTime === "0") screensaverTimeoutMins = 0;

    // Editor Font & Size Preferences
    let currentFontFamily = safeStorageGet('quickpad_font_family', 'mono');
    let currentFontSize = parseInt(safeStorageGet('quickpad_font_size', '16'), 10) || 16;

    // Preserve native browser Undo/Redo stack when modifying textarea selections
    function insertTextPreservingUndo(targetEditor, start, end, text) {
        if (!targetEditor) return;
        const wasFocused = document.activeElement === targetEditor;
        if (!wasFocused) targetEditor.focus();
        targetEditor.setSelectionRange(start, end);
        let inserted = false;
        try {
            inserted = document.execCommand('insertText', false, text);
        } catch (e) {
            inserted = false;
        }
        if (!inserted) {
            if (typeof targetEditor.setRangeText === 'function') {
                targetEditor.setRangeText(text, start, end, 'end');
            } else {
                const v = targetEditor.value;
                targetEditor.value = v.substring(0, start) + text + v.substring(end);
                targetEditor.setSelectionRange(start + text.length, start + text.length);
            }
        }
    }

    // --- Helper Functions ---
    function escapeHtml(unsafe) { 
        return (unsafe || '').toString().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;"); 
    }

    function arrayBufferToBase64(buffer) { 
        let binary = ''; 
        const bytes = new Uint8Array(buffer); 
        for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]); 
        return window.btoa(binary); 
    }

    function base64ToArrayBuffer(base64) { 
        const binary_string = window.atob(base64); 
        const len = binary_string.length; 
        const bytes = new Uint8Array(len); 
        for (let i = 0; i < len; i++) bytes[i] = binary_string.charCodeAt(i); 
        return bytes.buffer; 
    }

    // --- Toast Notification Manager ---
    function showToast(message, type = 'info', duration = 3000) {
        if (!toastContainer) return;
        const safeDuration = Math.max(800, Number(duration) || 3000);
        const fadeStart = Math.max(0, safeDuration - 250);
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.style.setProperty('--toast-delay', `${fadeStart}ms`);
        let icon = 'ℹ️';
        if (type === 'success') icon = '✅';
        if (type === 'error') icon = '⚠️';
        toast.innerHTML = `<span>${icon}</span> <span>${escapeHtml(message)}</span>`;
        toastContainer.appendChild(toast);
        setTimeout(() => toast.classList.add('toast-exiting'), fadeStart);
        setTimeout(() => {
            if (toast.parentNode) toast.remove();
        }, safeDuration);
    }
    window.showToast = showToast;

    // --- Resilient Clipboard Helper ---
    async function copyToClipboard(text, successMessage = "Copied to clipboard!") {
        const str = String(text ?? '');
        if (navigator.clipboard && window.isSecureContext) {
            try {
                await navigator.clipboard.writeText(str);
                showToast(successMessage, 'success');
                return true;
            } catch (e) {
                // Fall through to execCommand fallback (e.g., iOS Safari after async prompt)
            }
        }
        try {
            const textarea = document.createElement('textarea');
            textarea.value = str;
            textarea.readOnly = true;
            textarea.style.position = 'fixed';
            textarea.style.top = '0';
            textarea.style.left = '0';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();
            try { textarea.setSelectionRange(0, str.length); } catch (_) {}
            const ok = document.execCommand('copy');
            textarea.remove();
            if (!ok) throw new Error('execCommand copy failed');
            showToast(successMessage, 'success');
            return true;
        } catch (err) {
            showToast("Press Ctrl+C to copy manually", 'error');
            return false;
        }
    }

    // --- Custom Dialog Engine (Prompt / Confirm) ---
    let customDialogResolve = null;

    function showCustomPrompt(title, message, defaultValue = "", options = {}) {
        if (customDialogResolve) {
            const prevResolve = customDialogResolve;
            customDialogResolve = null;
            prevResolve(null);
        }
        return new Promise((resolve) => {
            customDialogResolve = resolve;
            const titleEl = document.getElementById('dialog-title');
            const msgEl = document.getElementById('dialog-message');
            if (titleEl) titleEl.innerText = title;
            if (msgEl) msgEl.innerText = message;
            const input = document.getElementById('dialog-input');
            if (input) {
                input.type = (options && options.password) ? 'password' : 'text';
                input.style.display = 'block';
                input.value = defaultValue;
            }
            if (customDialogModal) customDialogModal.classList.remove('hidden');
            if (input) { input.focus(); input.select(); }
        });
    }

    function showCustomConfirm(title, message) {
        if (customDialogResolve) {
            const prevResolve = customDialogResolve;
            customDialogResolve = null;
            prevResolve(null);
        }
        return new Promise((resolve) => {
            customDialogResolve = (val) => resolve(!!val);
            const titleEl = document.getElementById('dialog-title');
            const msgEl = document.getElementById('dialog-message');
            if (titleEl) titleEl.innerText = title;
            if (msgEl) msgEl.innerText = message;
            const input = document.getElementById('dialog-input');
            if (input) input.style.display = 'none';
            if (customDialogModal) customDialogModal.classList.remove('hidden');
            const confirmBtn = document.getElementById('dialog-confirm-btn');
            if (confirmBtn) setTimeout(() => confirmBtn.focus(), 30);
        });
    }

    const dialogConfirmBtn = document.getElementById('dialog-confirm-btn');
    const dialogCancelBtn = document.getElementById('dialog-cancel-btn');
    const dialogInput = document.getElementById('dialog-input');

    if (dialogConfirmBtn) {
        dialogConfirmBtn.addEventListener('click', () => {
            if (customDialogModal) customDialogModal.classList.add('hidden');
            if (customDialogResolve) {
                const val = (dialogInput && dialogInput.style.display !== 'none') ? dialogInput.value : true;
                if (dialogInput?.type === 'password') dialogInput.value = '';
                customDialogResolve(val);
                customDialogResolve = null;
            }
        });
    }

    if (dialogCancelBtn) {
        dialogCancelBtn.addEventListener('click', () => {
            if (dialogInput?.type === 'password') dialogInput.value = '';
            if (customDialogModal) customDialogModal.classList.add('hidden');
            if (customDialogResolve) {
                customDialogResolve(null);
                customDialogResolve = null;
            }
        });
    }

    if (dialogInput) {
        dialogInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                dialogConfirmBtn && dialogConfirmBtn.click();
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                dialogCancelBtn && dialogCancelBtn.click();
            }
        });
    }

    if (closeCustomDialog) closeCustomDialog.addEventListener('click', () => dialogCancelBtn && dialogCancelBtn.click());

    // =========================================================================
    // --- NEXT-GEN FEATURE ENGINES: SENSORY, STEALTH, MULTIPLAYER & TOOLS ---
    // =========================================================================

    // 1. --- Synthesized Mechanical Keystroke Audio Engine (Web Audio API) ---
    let audioCtx = null;
    let cachedThockNoiseBuffer = null;
    function getAudioContext() {
        if (!audioCtx) {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (AudioContextClass) audioCtx = new AudioContextClass();
        }
        if (audioCtx && audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        }
        return audioCtx;
    }

    function playMechanicalSound(keyType = 'key') {
        if (audioFxProfile === 'off' || isPanicActive) return;
        try {
            const ctx = getAudioContext();
            if (!ctx) return;
            const now = ctx.currentTime;

            if (audioFxProfile === 'thock') {
                // Low-frequency damped sine resonance + filtered transient
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                const baseFreq = keyType === 'space' ? 110 : (keyType === 'enter' ? 125 : 145 + (Math.random() * 20 - 10));
                osc.type = 'sine';
                osc.frequency.setValueAtTime(baseFreq, now);
                osc.frequency.exponentialRampToValueAtTime(40, now + 0.045);
                gain.gain.setValueAtTime(0.35, now);
                gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now);
                osc.stop(now + 0.05);

                if (!cachedThockNoiseBuffer || cachedThockNoiseBuffer.sampleRate !== ctx.sampleRate) {
                    const bufferSize = Math.max(1, Math.floor(ctx.sampleRate * 0.02));
                    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
                    const data = buffer.getChannelData(0);
                    for (let i = 0; i < bufferSize; i++) {
                        const env = 1 - (i / bufferSize);
                        data[i] = (Math.random() * 2 - 1) * 0.15 * env;
                    }
                    cachedThockNoiseBuffer = buffer;
                }
                const noise = ctx.createBufferSource();
                noise.buffer = cachedThockNoiseBuffer;
                const filter = ctx.createBiquadFilter();
                filter.type = 'lowpass';
                filter.frequency.setValueAtTime(600, now);
                noise.connect(filter);
                filter.connect(ctx.destination);
                noise.start(now);
            } else if (audioFxProfile === 'click') {
                // High crisp snap + metallic clack
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                const freq = keyType === 'space' ? 2200 : (keyType === 'enter' ? 2600 : 2800 + (Math.random() * 200 - 100));
                osc.type = 'triangle';
                osc.frequency.setValueAtTime(freq, now);
                gain.gain.setValueAtTime(0.2, now);
                gain.gain.exponentialRampToValueAtTime(0.001, now + 0.02);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now);
                osc.stop(now + 0.025);
            } else if (audioFxProfile === 'modelm') {
                // Retro IBM Model M spring impulse
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'square';
                osc.frequency.setValueAtTime(keyType === 'space' ? 480 : 720, now);
                osc.frequency.exponentialRampToValueAtTime(180, now + 0.035);
                gain.gain.setValueAtTime(0.18, now);
                gain.gain.exponentialRampToValueAtTime(0.001, now + 0.035);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now);
                osc.stop(now + 0.04);
            } else if (audioFxProfile === 'cyber') {
                // Sci-fi tactile blip
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(keyType === 'backspace' ? 440 : 880, now);
                gain.gain.setValueAtTime(0.12, now);
                gain.gain.exponentialRampToValueAtTime(0.001, now + 0.03);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now);
                osc.stop(now + 0.035);
            }
        } catch(e) {}
    }

    soundFxBtns.forEach(btn => {
        const sound = btn.getAttribute('data-sound');
        if (sound === audioFxProfile) btn.classList.add('active');
        else btn.classList.remove('active');

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            audioFxProfile = sound;
            safeStorageSet('quickpad_audio_fx', audioFxProfile);
            soundFxBtns.forEach(b => b.classList.toggle('active', b === btn));
            playMechanicalSound('key');
            showToast(`Audio FX: ${sound.toUpperCase()}`, 'info');
        });
    });

    if (glitchToggle) {
        glitchToggle.checked = isGlitchDecryptEnabled;
        glitchToggle.addEventListener('change', (e) => {
            isGlitchDecryptEnabled = e.target.checked;
            safeStorageSet('quickpad_glitch_decrypt', String(isGlitchDecryptEnabled));
            showToast(`Cipher Decryption: ${isGlitchDecryptEnabled ? 'Enabled' : 'Disabled'}`, 'info');
        });
    }

    // 2. --- Cipher Decryption Glitch Animation ---
    let glitchInterval = null;
    let currentGlitchOriginal = '';
    let glitchIntervalPane2 = null;
    let currentGlitchOriginalPane2 = '';

    // Assigning textarea.value collapses an existing selection to the end.
    // Preserve the user's range when an edit interrupts the animation.
    function finishCipherFrame(field, text) {
        const { selectionStart, selectionEnd, selectionDirection } = field;
        field.classList.remove('cipher-decrypting');
        field.value = text;
        field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    }

    function stopCipherGlitchAnimation() {
        if (glitchInterval) {
            clearInterval(glitchInterval);
            glitchInterval = null;
            if (editor) {
                finishCipherFrame(editor, currentGlitchOriginal);
            }
        }
    }

    function stopCipherGlitchAnimationPane2() {
        if (glitchIntervalPane2) {
            clearInterval(glitchIntervalPane2);
            glitchIntervalPane2 = null;
            if (multiPane2Editor) {
                finishCipherFrame(multiPane2Editor, currentGlitchOriginalPane2);
            }
        }
    }

    function buildScrambledFrame(original, len, progress, glyphs) {
        let scrambled = '';
        for (let i = 0; i < len; i++) {
            const char = original[i];
            if (char === '\n' || char === '\r' || char === ' ' || char === '\t') {
                scrambled += char;
            } else {
                // Reveal threshold sweeps from 0.14 (start of note) to 0.88 (end of visible note)
                const revealThreshold = 0.14 + (len > 1 ? (i / (len - 1)) : 0) * 0.74;
                if (progress >= revealThreshold) {
                    // Character has locked into its true decrypted plaintext
                    scrambled += char;
                } else if (progress >= revealThreshold - 0.22) {
                    // Active decryption wavefront: rapid flicker between cyber glyph and true char
                    if (Math.random() < 0.32) {
                        scrambled += char;
                    } else {
                        scrambled += glyphs[Math.floor(Math.random() * glyphs.length)];
                    }
                } else {
                    // Encrypted ciphertext ahead of the wavefront
                    scrambled += glyphs[Math.floor(Math.random() * glyphs.length)];
                }
            }
        }
        return scrambled + original.substring(len);
    }

    function triggerCipherGlitchAnimation(targetText) {
        if (!editor || !isGlitchDecryptEnabled || !targetText || reduceMotionEnabled) return;
        stopCipherGlitchAnimation();

        currentGlitchOriginal = targetText;
        const glyphs = '01λ§0x#*¢∆µØ9876543210ABCDEF';
        const original = targetText;
        // Scramble up to 1500 characters without splitting a UTF-16 surrogate pair
        let len = Math.min(original.length, 1500);
        if (len > 0 && len < original.length) {
            const code = original.charCodeAt(len - 1);
            if (code >= 0xD800 && code <= 0xDBFF) len--;
        }
        let iteration = 0;
        // 20 frames @ 38ms ≈ 0.76 seconds for a crisp, unmistakable decryption wave
        const maxIter = 20;

        editor.classList.add('cipher-decrypting');
        // Render frame 0 synchronously so switching tabs starts encrypted immediately
        editor.value = buildScrambledFrame(original, len, 0, glyphs);
        iteration = 1;

        glitchInterval = setInterval(() => {
            if (!editor) {
                stopCipherGlitchAnimation();
                return;
            }
            if (iteration >= maxIter) {
                clearInterval(glitchInterval);
                glitchInterval = null;
                editor.classList.remove('cipher-decrypting');
                editor.value = original;
                return;
            }
            const progress = iteration / maxIter;
            editor.value = buildScrambledFrame(original, len, progress, glyphs);
            iteration++;
        }, 38);
    }

    function triggerCipherGlitchAnimationPane2(targetText) {
        if (!multiPane2Editor || !isGlitchDecryptEnabled || !targetText || reduceMotionEnabled) return;
        stopCipherGlitchAnimationPane2();

        currentGlitchOriginalPane2 = targetText;
        const glyphs = '01λ§0x#*¢∆µØ9876543210ABCDEF';
        const original = targetText;
        let len = Math.min(original.length, 1500);
        if (len > 0 && len < original.length) {
            const code = original.charCodeAt(len - 1);
            if (code >= 0xD800 && code <= 0xDBFF) len--;
        }
        let iteration = 0;
        const maxIter = 20;

        multiPane2Editor.classList.add('cipher-decrypting');
        multiPane2Editor.value = buildScrambledFrame(original, len, 0, glyphs);
        iteration = 1;

        glitchIntervalPane2 = setInterval(() => {
            if (!multiPane2Editor) {
                stopCipherGlitchAnimationPane2();
                return;
            }
            if (iteration >= maxIter) {
                clearInterval(glitchIntervalPane2);
                glitchIntervalPane2 = null;
                multiPane2Editor.classList.remove('cipher-decrypting');
                multiPane2Editor.value = original;
                return;
            }
            const progress = iteration / maxIter;
            multiPane2Editor.value = buildScrambledFrame(original, len, progress, glyphs);
            iteration++;
        }, 38);
    }

    // 3. --- Real-Time WPM & Momentum Gauge ---
    function recordKeystrokeForWpm() {
        const now = Date.now();
        keystrokeHistory.push(now);
        keystrokeHistory = keystrokeHistory.filter(t => now - t <= 5000);
        const wpm = Math.round(keystrokeHistory.length * 2.4);
        currentWpm = wpm;
        if (hudWpm) hudWpm.innerText = wpm;
        if (hudWpmContainer) {
            if (wpm > 0) hudWpmContainer.classList.remove('hidden');
            else hudWpmContainer.classList.add('hidden');
        }
        if (editor) {
            if (wpm >= 60) editor.classList.add('wpm-blazing');
            else editor.classList.remove('wpm-blazing');
        }
    }

    setInterval(() => {
        if (keystrokeHistory.length === 0 && currentWpm === 0) return;
        const now = Date.now();
        keystrokeHistory = keystrokeHistory.filter(t => now - t <= 5000);
        const wpm = Math.round(keystrokeHistory.length * 2.4);
        currentWpm = wpm;
        if (hudWpm) hudWpm.innerText = wpm;
        if (hudWpmContainer) {
            if (wpm > 0) hudWpmContainer.classList.remove('hidden');
            else hudWpmContainer.classList.add('hidden');
        }
        if (editor && wpm < 60) editor.classList.remove('wpm-blazing');
    }, 1000);

    // 4. --- Interactive Markdown Task Progress Meter ---
    function updateTaskProgress(targetEditor = null) {
        const activeEd = targetEditor || (multiNoteMode === 2 && lastFocusedPane === 2 && multiPane2Editor ? multiPane2Editor : editor);
        if (!activeEd || !hudTasks || !hudTasksContainer) return;
        const text = (activeEd === editor && glitchInterval)
            ? currentGlitchOriginal
            : (activeEd === multiPane2Editor && glitchIntervalPane2 ? currentGlitchOriginalPane2 : activeEd.value) || '';
        const lines = text.split('\n');
        let total = 0;
        let done = 0;
        let fenceMarker = null;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
            if (fenceMatch) {
                const markerChar = fenceMatch[1][0];
                const markerLen = fenceMatch[1].length;
                // Ignore single-line inline triple-backtick spans (e.g. ```code```)
                const rest = line.slice(fenceMatch[0].length);
                if (!fenceMarker && markerChar === '`' && rest.includes(fenceMatch[1])) {
                    continue;
                }
                if (!fenceMarker) {
                    fenceMarker = { char: markerChar, len: markerLen };
                } else if (fenceMarker.char === markerChar && markerLen >= fenceMarker.len && /^\s*$/.test(rest)) {
                    fenceMarker = null;
                }
                continue;
            }
            if (fenceMarker) continue;
            const m = line.match(/^\s*(?:>\s*)*(?:[-*+]|\d+\.)\s+\[([ xX])\](?:\s|$)/);
            if (m) {
                total++;
                if (m[1].toLowerCase() === 'x') done++;
            }
        }
        if (total === 0) {
            hudTasksContainer.classList.add('hidden');
            return;
        }
        const pct = Math.round((done / total) * 100);
        hudTasks.innerText = `☑️ ${done}/${total} (${pct}%)`;
        hudTasksContainer.classList.remove('hidden');
    }

    // 5. --- Stealth Panic Camouflage Mode ---
    function togglePanicMode(force) {
        if (!panicOverlay) return;
        const shouldShow = force !== undefined ? force : panicOverlay.classList.contains('hidden');
        if (shouldShow) {
            if (studio.open) studio.close();
            if (explorer.open) explorer.close();
            isPanicActive = true;
            if (document.activeElement && typeof document.activeElement.blur === 'function') {
                document.activeElement.blur();
            }
            originalDocumentTitle = document.title;
            document.title = 'Project Status & Client Sync - Q3 Review';
            panicOverlay.classList.remove('hidden');
        } else {
            isPanicActive = false;
            document.title = originalDocumentTitle || 'QuickPad — Zero-Knowledge Real-Time Scratchpad';
            panicOverlay.classList.add('hidden');
            if (editor && editor.style.display !== 'none' && !editor.readOnly) editor.focus();
        }
    }

    if (panicBtn) panicBtn.addEventListener('click', () => togglePanicMode(true));
    if (panicExitBtn) panicExitBtn.addEventListener('click', () => togglePanicMode(false));

    // 6. --- Duress PIN / Decoy Vault ---
    if (duressBtn) {
        duressBtn.addEventListener('click', () => {
            if (duressPinInput) {
                duressPinInput.value = '';
                duressPinInput.placeholder = duressPinHash ? 'Duress PIN active (enter new PIN to change)' : 'e.g. 9999 or decoypass';
            }
            if (duressContentInput) duressContentInput.value = duressContent;
            if (duressModal) duressModal.classList.remove('hidden');
        });
    }

    if (closeDuress) closeDuress.addEventListener('click', () => duressModal && duressModal.classList.add('hidden'));

    if (duressSaveBtn) {
        duressSaveBtn.addEventListener('click', () => {
            const enteredPin = duressPinInput ? duressPinInput.value.trim() : '';
            if (enteredPin) {
                duressPinHash = hashDuressPinValue(enteredPin);
                safeStorageSet('quickpad_duress_pin_hash', duressPinHash);
                safeStorageRemove('quickpad_duress_pin');
            }
            duressContent = duressContentInput ? duressContentInput.value : '';
            safeStorageSet('quickpad_duress_content', duressContent);
            if (duressPinInput) duressPinInput.value = '';
            if (duressModal) duressModal.classList.add('hidden');
            showToast(duressPinHash ? "🛡️ Duress PIN Active" : "Duress PIN not set (enter a PIN)", duressPinHash ? 'success' : 'info');
        });
    }

    if (duressClearBtn) {
        duressClearBtn.addEventListener('click', () => {
            duressPinHash = '';
            duressContent = '';
            safeStorageRemove('quickpad_duress_pin_hash');
            safeStorageRemove('quickpad_duress_pin');
            safeStorageRemove('quickpad_duress_content');
            if (duressPinInput) duressPinInput.value = '';
            if (duressContentInput) duressContentInput.value = '';
            if (duressModal) duressModal.classList.add('hidden');
            showToast("Duress PIN removed", 'info');
        });
    }

    // 7. --- Zero-Knowledge Encrypted Image Attachments ---
    async function handleImageFile(file, targetPaneEditor = null) {
        const imageToken = currentToken;
        const destEditor = targetPaneEditor || editor;
        const targetTid = (destEditor === multiPane2Editor && multiNoteMode === 2) ? multiPaneTabs.pane2 : activeTabId;
        if (!file || !file.type.startsWith('image/') || !destEditor || !targetTid || !tabsData[targetTid]) return;
        if (isReadOnly || isBurnMode || isDuressUnlocked || destEditor.readOnly) return;
        if (tabsData[targetTid].is_secret && !tabsData[targetTid].secret_pass) return;
        if (tabsData[targetTid].name && tabsData[targetTid].name.endsWith('.draw')) {
            showToast("Switch to a text/markdown tab to embed an image.", 'info');
            return;
        }
        const url = URL.createObjectURL(file);
        try {
            const img = new Image();
            img.src = url;
            await img.decode();
            if (imageToken !== currentToken) return;
            // Re-verify target tab & guards after async image decode
            const currentExpectedTid = (destEditor === multiPane2Editor && multiNoteMode === 2) ? multiPaneTabs.pane2 : activeTabId;
            if (isReadOnly || isBurnMode || isDuressUnlocked || destEditor.readOnly || currentExpectedTid !== targetTid || !tabsData[targetTid]) return;
            if (tabsData[targetTid].is_secret && !tabsData[targetTid].secret_pass) return;
            if (tabsData[targetTid].name && tabsData[targetTid].name.endsWith('.draw')) return;

            if (destEditor === editor && glitchInterval) stopCipherGlitchAnimation();
            if (destEditor === multiPane2Editor && glitchIntervalPane2) stopCipherGlitchAnimationPane2();

            // Adaptively downscale/compress so embedded images stay safe for Firestore's 1 MiB document limit
            let maxDim = 1024;
            let quality = 0.78;
            let compressedUrl = '';
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            for (let attempt = 0; attempt < 4; attempt++) {
                let w = img.width;
                let h = img.height;
                if (w > maxDim || h > maxDim) {
                    if (w > h) { h = Math.max(1, Math.round((h * maxDim) / w)); w = maxDim; }
                    else { w = Math.max(1, Math.round((w * maxDim) / h)); h = maxDim; }
                }
                canvas.width = w;
                canvas.height = h;
                ctx.fillStyle = '#0b0f19';
                ctx.fillRect(0, 0, w, h);
                ctx.drawImage(img, 0, 0, w, h);
                compressedUrl = canvas.toDataURL('image/jpeg', quality);
                if (compressedUrl.length <= 160000) break;
                maxDim = Math.round(maxDim * 0.72);
                quality = Math.max(0.45, quality - 0.12);
            }

            // Guard against exceeding Firestore's ~1 MiB workspace document cap
            let approxTotalSize = compressedUrl.length;
            for (const k in tabsData) {
                if (tabsData[k] && typeof tabsData[k].content === 'string') approxTotalSize += new Blob([tabsData[k].content]).size;
            }
            if (approxTotalSize > 720000) {
                showToast("Workspace is near cloud sync limit (~720 KB). Use P2P Wormhole for large images.", 'error');
                return;
            }

            const start = destEditor.selectionStart || 0;
            const end = destEditor.selectionEnd || 0;
            const tag = `\n![Image ${new Date().toLocaleTimeString()}](${compressedUrl})\n\n`;
            insertTextPreservingUndo(destEditor, start, end, tag);

            tabsData[targetTid].content = destEditor.value;
            tabsContentDirty = true;
            dirtyTabIds.add(targetTid);

            if (destEditor === editor && multiNoteMode === 2 && multiPaneTabs.pane2 === targetTid && multiPane2Editor) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                if (multiPane2Editor.value !== destEditor.value) {
                    multiPane2Editor.value = destEditor.value;
                    if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                }
            } else if (destEditor === multiPane2Editor && activeTabId === targetTid && editor) {
                if (glitchInterval) stopCipherGlitchAnimation();
                if (editor.value !== destEditor.value) editor.value = destEditor.value;
            }

            broadcastLocalSync({
                type: 'tab_content',
                tid: targetTid,
                content: destEditor.value,
                senderId: myDeviceId
            });
            if (destEditor === multiPane2Editor && multiPanePreviews.pane2) updateMultiPanePreview(2);
            updatePreview();
            updateHUD(destEditor);
            saveWorkspace();
            showToast("Image encrypted & attached!", 'success');
        } catch (error) {
            showToast("Could not attach this image.", 'error');
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    // 8. --- Real-Time Cursor Emoji Flares ---
    function triggerEmojiFlare(emoji) {
        if (isBurnMode || isDuressUnlocked) return;
        const targetEd = (multiNoteMode === 2 && lastFocusedPane === 2 && multiPane2Editor) ? multiPane2Editor : editor;
        latestFlare = { emoji: emoji, timestamp: Date.now() };
        spawnFlareParticle(targetEd ? targetEd.selectionStart || 0 : 0, emoji, true, null, targetEd);
        syncMyCursor(true);
    }

    function spawnFlareParticle(pos, emoji, isLocal = false, remoteCoords = null, targetEd = null) {
        if (reduceMotionEnabled) return;
        const ta = targetEd || editor;
        const coords = remoteCoords || (ta && ta.offsetParent !== null ? getCaretCoordinates(pos, ta) : { top: 60, left: 60 });
        const particle = document.createElement('div');
        particle.className = 'cursor-flare-particle';
        particle.innerText = emoji;
        particle.style.left = `${coords.left}px`;
        particle.style.top = `${coords.top}px`;
        const workspaceMain = document.getElementById('workspace-main');
        if (workspaceMain) workspaceMain.appendChild(particle);
        setTimeout(() => {
            if (particle.parentNode) particle.remove();
        }, 1500);
    }

    flareBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const emoji = btn.getAttribute('data-emoji');
            triggerEmojiFlare(emoji);
        });
    });

    window.addEventListener('keydown', (e) => {
        if (isPanicActive || isBurnMode || isReadOnly || isDuressUnlocked) return;
        const activeEl = document.activeElement;
        const inModal = activeEl && (activeEl.closest('.modal:not(.hidden)') || activeEl.closest('#dm-window:not(.hidden)'));
        if (inModal) return;
        if (e.ctrlKey && !e.altKey && !e.metaKey) {
            const keyToEmoji = { '1': '🔥', '2': '💡', '3': '🚀', '4': '🔒', '5': '👏' };
            if (keyToEmoji[e.key]) {
                e.preventDefault();
                triggerEmojiFlare(keyToEmoji[e.key]);
            }
        }
    });

    // 9. --- Encrypted Neon Whiteboard Tab (.draw) ---
    function initWhiteboard() {
        if (!whiteboardCanvas) return;
        wbCtx = whiteboardCanvas.getContext('2d');

        function resizeWbCanvas() {
            if (!canvasContainer || canvasContainer.classList.contains('hidden')) return;
            const rect = canvasContainer.getBoundingClientRect();
            const toolbarEl = canvasContainer.querySelector('.whiteboard-toolbar');
            const tbH = toolbarEl ? toolbarEl.offsetHeight : 42;
            const newW = Math.floor(rect.width);
            const newH = Math.floor(rect.height - tbH);
            if (newW < 50 || newH < 50) return;
            if (whiteboardCanvas.width === newW && whiteboardCanvas.height === newH) return;
            const hasDims = whiteboardCanvas.width > 0 && whiteboardCanvas.height > 0;
            const temp = hasDims ? wbCtx.getImageData(0, 0, whiteboardCanvas.width, whiteboardCanvas.height) : null;
            whiteboardCanvas.width = newW;
            whiteboardCanvas.height = newH;
            if (temp) wbCtx.putImageData(temp, 0, 0);
        }
        window.addEventListener('resize', resizeWbCanvas);

        function getWbPoint(e) {
            const rect = whiteboardCanvas.getBoundingClientRect();
            const clientX = e.clientX !== undefined ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
            const clientY = e.clientY !== undefined ? e.clientY : (e.touches && e.touches[0] ? e.touches[0].clientY : 0);
            const scaleX = rect.width > 0 ? (whiteboardCanvas.width / rect.width) : 1;
            const scaleY = rect.height > 0 ? (whiteboardCanvas.height / rect.height) : 1;
            return {
                x: (clientX - rect.left) * scaleX,
                y: (clientY - rect.top) * scaleY
            };
        }

        function startDraw(e) {
            if (isReadOnly || isBurnMode || isDuressUnlocked || wbIsLoading) return;
            if (activeTabId && tabsData[activeTabId] && tabsData[activeTabId].is_secret && !tabsData[activeTabId].secret_pass) return;
            const pt = getWbPoint(e);
            wbIsDrawing = true;
            wbLastX = pt.x;
            wbLastY = pt.y;
            saveWbHistory();
            wbStrokeMeta = { tabId: activeTabId, color: wbColor, size: wbSize, eraser: wbTool === 'eraser' };
            strokeBatch = [{
                x: whiteboardCanvas.width > 0 ? +(pt.x / whiteboardCanvas.width).toFixed(4) : 0,
                y: whiteboardCanvas.height > 0 ? +(pt.y / whiteboardCanvas.height).toFixed(4) : 0
            }];

            // Draw initial dot immediately so single taps/clicks render visibly
            wbCtx.save();
            wbCtx.globalCompositeOperation = wbTool === 'eraser' ? 'destination-out' : 'source-over';
            wbCtx.fillStyle = wbTool === 'eraser' ? 'rgba(0,0,0,1)' : wbColor;
            if (wbTool !== 'eraser') { wbCtx.shadowColor = wbColor; wbCtx.shadowBlur = 6; }
            wbCtx.beginPath();
            wbCtx.arc(pt.x, pt.y, Math.max(1, wbSize / 2), 0, Math.PI * 2);
            wbCtx.fill();
            wbCtx.restore();
        }

        function stopDraw() {
            if (!wbIsDrawing) return;
            wbIsDrawing = false;
            if (strokeBatchTimeout) {
                clearTimeout(strokeBatchTimeout);
                strokeBatchTimeout = null;
            }
            broadcastStrokes(false);
            saveWhiteboardToTab();
        }

        function draw(e) {
            if (!wbIsDrawing || isReadOnly || isBurnMode || isDuressUnlocked) return;
            const pt = getWbPoint(e);

            wbCtx.save();
            wbCtx.lineWidth = wbSize;
            wbCtx.lineCap = 'round';
            wbCtx.lineJoin = 'round';

            if (wbTool === 'eraser') {
                wbCtx.globalCompositeOperation = 'destination-out';
                wbCtx.strokeStyle = 'rgba(0,0,0,1)';
                wbCtx.shadowBlur = 0;
            } else {
                wbCtx.globalCompositeOperation = 'source-over';
                wbCtx.strokeStyle = wbColor;
                wbCtx.shadowColor = wbColor;
                wbCtx.shadowBlur = 6;
            }

            wbCtx.beginPath();
            wbCtx.moveTo(wbLastX, wbLastY);
            wbCtx.lineTo(pt.x, pt.y);
            wbCtx.stroke();
            wbCtx.restore();

            wbLastX = pt.x;
            wbLastY = pt.y;

            strokeBatch.push({
                x: whiteboardCanvas.width > 0 ? +(pt.x / whiteboardCanvas.width).toFixed(4) : 0,
                y: whiteboardCanvas.height > 0 ? +(pt.y / whiteboardCanvas.height).toFixed(4) : 0
            });
            if (!strokeBatchTimeout) {
                strokeBatchTimeout = setTimeout(() => {
                    strokeBatchTimeout = null;
                    broadcastStrokes(true);
                }, 250);
            }
        }

        whiteboardCanvas.addEventListener('mousedown', startDraw);
        whiteboardCanvas.addEventListener('mouseup', stopDraw);
        whiteboardCanvas.addEventListener('mousemove', draw);
        whiteboardCanvas.addEventListener('mouseleave', stopDraw);

        whiteboardCanvas.addEventListener('touchstart', (e) => { e.preventDefault(); startDraw(e); }, { passive: false });
        whiteboardCanvas.addEventListener('touchend', (e) => { e.preventDefault(); stopDraw(); }, { passive: false });
        whiteboardCanvas.addEventListener('touchcancel', () => stopDraw());
        whiteboardCanvas.addEventListener('touchmove', (e) => { e.preventDefault(); draw(e); }, { passive: false });

        if (wbPenBtn) {
            wbPenBtn.addEventListener('click', () => {
                if (strokeBatch.length) broadcastStrokes(false);
                wbTool = 'pen';
                wbPenBtn.classList.add('active');
                if (wbEraserBtn) wbEraserBtn.classList.remove('active');
            });
        }

        if (wbEraserBtn) {
            wbEraserBtn.addEventListener('click', () => {
                if (strokeBatch.length) broadcastStrokes(false);
                wbTool = 'eraser';
                wbEraserBtn.classList.add('active');
                if (wbPenBtn) wbPenBtn.classList.remove('active');
            });
        }

        wbColorBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                if (strokeBatch.length) broadcastStrokes(false);
                wbColor = btn.getAttribute('data-color');
                wbColorBtns.forEach(b => b.classList.toggle('active', b === btn));
                if (wbTool === 'eraser' && wbPenBtn) wbPenBtn.click();
            });
        });

        if (wbSizeSlider) {
            wbSizeSlider.addEventListener('input', (e) => {
                wbSize = parseInt(e.target.value, 10) || 4;
            });
        }

        if (wbUndoBtn) {
            wbUndoBtn.addEventListener('click', () => {
                if (isReadOnly || isBurnMode || isDuressUnlocked) return;
                if (wbHistory.length > 0) {
                    const prev = wbHistory.pop();
                    wbCtx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
                    wbCtx.putImageData(prev, 0, 0);
                    saveWhiteboardToTab(true);
                }
            });
        }

        if (wbClearBtn) {
            wbClearBtn.addEventListener('click', () => {
                if (isReadOnly || isBurnMode || isDuressUnlocked) return;
                saveWbHistory();
                wbCtx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
                saveWhiteboardToTab(true);
                showToast("Whiteboard cleared", 'info');
            });
        }
    }

    let wbIsLoading = false;
    let wbLoadSeq = 0;

    function saveWbHistory() {
        if (!whiteboardCanvas || !wbCtx) return;
        if (whiteboardCanvas.width > 0 && whiteboardCanvas.height > 0) {
            wbHistory.push(wbCtx.getImageData(0, 0, whiteboardCanvas.width, whiteboardCanvas.height));
            if (wbHistory.length > 20) wbHistory.shift();
        }
    }

    function saveWhiteboardToTab(immediate = false) {
        if (!whiteboardCanvas || !activeTabId || !tabsData[activeTabId] || wbIsLoading || isReadOnly || isBurnMode || isDuressUnlocked) return;
        const tab = tabsData[activeTabId];
        if (tab.is_secret && !tab.secret_pass) return;
        const isDraw = tab.name && tab.name.endsWith('.draw');
        if (!isDraw) return;
        if (whiteboardCanvas.width <= 0 || whiteboardCanvas.height <= 0) return;

        const targetTid = activeTabId;
        const doSave = () => {
            if (!tabsData[targetTid] || targetTid !== activeTabId || wbIsLoading || isReadOnly || isBurnMode || isDuressUnlocked) return;
            // Use WebP when supported for compact size (stays well inside Firestore 1 MiB limit), fallback to PNG
            let dataUrl = whiteboardCanvas.toDataURL('image/webp', 0.85);
            if (!dataUrl || !dataUrl.startsWith('data:image/webp') || dataUrl.length > 500000) {
                dataUrl = whiteboardCanvas.toDataURL('image/png');
            }
            tabsData[targetTid].content = dataUrl;
            updateVisibleNoteSizes();
            tabsContentDirty = true;
            dirtyTabIds.add(targetTid);
            broadcastLocalSync({
                type: 'tab_content',
                tid: targetTid,
                content: dataUrl,
                senderId: myDeviceId
            });
            saveWorkspace();
        };

        if (wbSaveDebounceTimer) {
            clearTimeout(wbSaveDebounceTimer);
            wbSaveDebounceTimer = null;
        }
        if (immediate) {
            doSave();
        } else {
            wbSaveDebounceTimer = setTimeout(() => {
                wbSaveDebounceTimer = null;
                doSave();
            }, 350);
        }
    }

    function loadWhiteboardFromTab(dataUrl) {
        if (!whiteboardCanvas || !wbCtx) return;
        const mySeq = ++wbLoadSeq;
        const rect = canvasContainer ? canvasContainer.getBoundingClientRect() : null;
        const toolbarEl = canvasContainer ? canvasContainer.querySelector('.whiteboard-toolbar') : null;
        const tbH = toolbarEl ? toolbarEl.offsetHeight : 42;
        const targetW = (rect && rect.width > 50) ? Math.floor(rect.width) : (window.innerWidth || 800);
        const targetH = (rect && rect.height > 90) ? Math.floor(rect.height - tbH) : Math.max(300, window.innerHeight - 100);

        whiteboardCanvas.width = targetW;
        whiteboardCanvas.height = targetH;
        wbCtx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
        wbHistory = [];

        if (dataUrl && dataUrl.startsWith('data:image/')) {
            wbIsLoading = true;
            const img = new Image();
            img.onload = () => {
                if (mySeq !== wbLoadSeq) return;
                wbCtx.drawImage(img, 0, 0);
                saveWbHistory();
                wbIsLoading = false;
            };
            img.onerror = () => {
                if (mySeq !== wbLoadSeq) return;
                wbIsLoading = false;
            };
            img.src = dataUrl;
        } else {
            wbIsLoading = false;
            saveWbHistory();
        }
    }

    initWhiteboard();

    // 10. --- Biometric Anonymous Voice Changer & Walkie-Talkie ---
    const VOICE_PRESETS = {
        deep: { name: "Deep Anonymous", icon: "🤖", tag: "🤖 Deep", desc: "Sub-harmonic pitch shift + chest resonance. Witness protection filter." },
        robot: { name: "Cyborg (Robotic)", icon: "👾", tag: "👾 Cyborg", desc: "Metallic ring modulation + comb resonance. Pure synthetic tone." },
        high: { name: "Helium / Alien", icon: "🛸", tag: "🛸 Helium", desc: "High pitch shift (+7 semitones) + high-frequency formant shift." },
        radio: { name: "Tactical Walkie-Talkie", icon: "📻", tag: "📻 Tactical", desc: "Military radio bandpass (450Hz-2.8kHz) + analog clipping overdrive." },
        ghost: { name: "Ghost Entity", icon: "👻", tag: "👻 Ghost", desc: "Pitch drop + tremolo modulation & cavernous hollow delay." },
        normal: { name: "Natural (Unmasked)", icon: "🎙️", tag: "🎙️ Natural", desc: "Clean original voice with standard echo cancellation." }
    };

    let activeVoiceMask = safeStorageGet('quickpad_voice_mask', 'deep');
    if (!VOICE_PRESETS[activeVoiceMask]) activeVoiceMask = 'deep';

    // Headphone sidetone monitor: hear your disguised voice in your headphones while broadcasting
    let hearMyVoice = safeStorageGet('quickpad_voice_hear_self', 'true') !== 'false'; // default TRUE
    let isPushToTalkActive = false;

    // Global remote voice audio context for multi-tab streaming playback (per-sender jitter buffer)
    let remoteVoiceAudioCtx = null;
    const remoteVoiceNextTimes = {};

    function playRemoteVoiceChunk(chunkData) {
        if (!chunkData || !chunkData.samples || !chunkData.samples.length || chunkData.senderId === myDeviceId || isPanicActive) return;
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;
            if (!remoteVoiceAudioCtx) {
                remoteVoiceAudioCtx = new AudioCtx();
            }
            if (remoteVoiceAudioCtx.state !== 'running') {
                remoteVoiceAudioCtx.resume().catch(() => {});
                return; // Drop audio while AudioContext is suspended to prevent burst backlog on later gesture
            }
            const samples = chunkData.samples;
            const sampleRate = chunkData.sampleRate || remoteVoiceAudioCtx.sampleRate || 44100;
            const buffer = remoteVoiceAudioCtx.createBuffer(1, samples.length, sampleRate);
            const channelData = buffer.getChannelData(0);
            for (let i = 0; i < samples.length; i++) {
                channelData[i] = samples[i] / 32768.0;
            }
            const src = remoteVoiceAudioCtx.createBufferSource();
            src.buffer = buffer;
            src.connect(remoteVoiceAudioCtx.destination);

            const now = remoteVoiceAudioCtx.currentTime;
            let nextT = remoteVoiceNextTimes[chunkData.senderId] || 0;
            if (nextT < now || nextT > now + 0.35) {
                nextT = now + 0.02; // 20ms jitter buffer with upper drift clamp
            }
            src.start(nextT);
            remoteVoiceNextTimes[chunkData.senderId] = nextT + buffer.duration;

            // Illuminate remote speaker avatar
            const remoteBubble = document.querySelector(`.peer-avatar-wrapper[data-cid="${cssEscapeAttr(chunkData.senderId)}"] .peer-avatar-bubble`);
            if (remoteBubble) {
                remoteBubble.classList.add('speaking');
                clearTimeout(remoteBubble.__speakTimeout);
                remoteBubble.__speakTimeout = setTimeout(() => remoteBubble.classList.remove('speaking'), 350);
            }
        } catch(e) {
            console.warn("Remote voice playback error:", e);
        }
    }

    function handleRemoteVoiceStop(data) {
        if (!data || data.senderId === myDeviceId) return;
        const remoteBubble = document.querySelector(`.peer-avatar-wrapper[data-cid="${cssEscapeAttr(data.senderId)}"] .peer-avatar-bubble`);
        if (remoteBubble) remoteBubble.classList.remove('speaking');
    }

    const VoiceMaskEngine = {
        audioCtx: null,
        micStream: null,
        _startMicPromise: null,
        micSource: null,
        currentDsp: null,
        masterCompressor: null,
        masterGain: null,
        processedDest: null,
        analyser: null,
        monitorGain: null,
        txGain: null,
        processorNode: null,
        isTransmitting: false,
        visualizerRunning: false,
        visualizerAnimId: null,

        async initContext() {
            if (!this.audioCtx) {
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                this.audioCtx = new AudioCtx();
            }
            if (this.audioCtx.state === 'suspended') {
                await this.audioCtx.resume();
            }
            return this.audioCtx;
        },

        createPitchShifter(ctx, pitchRatio) {
            if (Math.abs(pitchRatio - 1.0) < 0.02) {
                const gain = ctx.createGain();
                return { input: gain, output: gain, cleanup: () => {} };
            }
            const duration = 0.08;
            const length = Math.floor(duration * ctx.sampleRate);
            const modBuffer = ctx.createBuffer(4, length, ctx.sampleRate);
            const d1 = modBuffer.getChannelData(0);
            const d2 = modBuffer.getChannelData(1);
            const g1 = modBuffer.getChannelData(2);
            const g2 = modBuffer.getChannelData(3);
            const maxDelay = 0.05;

            for (let i = 0; i < length; i++) {
                const p1 = i / length;
                const p2 = (p1 + 0.5) % 1.0;
                if (pitchRatio >= 1.0) {
                    d1[i] = (1.0 - p1) * maxDelay * (pitchRatio - 1.0) / pitchRatio;
                    d2[i] = (1.0 - p2) * maxDelay * (pitchRatio - 1.0) / pitchRatio;
                } else {
                    d1[i] = p1 * maxDelay * (1.0 - pitchRatio);
                    d2[i] = p2 * maxDelay * (1.0 - pitchRatio);
                }
                g1[i] = 0.5 * (1 - Math.cos(2 * Math.PI * p1));
                g2[i] = 0.5 * (1 - Math.cos(2 * Math.PI * p2));
            }

            const input = ctx.createGain();
            const output = ctx.createGain();
            const delay1 = ctx.createDelay(1.0);
            const delay2 = ctx.createDelay(1.0);
            delay1.delayTime.value = 0;
            delay2.delayTime.value = 0;

            const fade1 = ctx.createGain();
            const fade2 = ctx.createGain();
            fade1.gain.value = 0;
            fade2.gain.value = 0;

            const modSource = ctx.createBufferSource();
            modSource.buffer = modBuffer;
            modSource.loop = true;

            const splitter = ctx.createChannelSplitter(4);
            modSource.connect(splitter);

            splitter.connect(delay1.delayTime, 0);
            splitter.connect(delay2.delayTime, 1);
            splitter.connect(fade1.gain, 2);
            splitter.connect(fade2.gain, 3);

            input.connect(delay1);
            input.connect(delay2);
            delay1.connect(fade1);
            delay2.connect(fade2);
            fade1.connect(output);
            fade2.connect(output);

            modSource.start();

            return {
                input,
                output,
                cleanup: () => {
                    try { modSource.stop(); } catch(e) {}
                    try { modSource.disconnect(); } catch(e) {}
                    try { splitter.disconnect(); } catch(e) {}
                    try { input.disconnect(); } catch(e) {}
                    try { delay1.disconnect(); } catch(e) {}
                    try { delay2.disconnect(); } catch(e) {}
                    try { fade1.disconnect(); } catch(e) {}
                    try { fade2.disconnect(); } catch(e) {}
                }
            };
        },

        createRingModulator(ctx, freq = 68) {
            const input = ctx.createGain();
            const output = ctx.createGain();
            const ringGain = ctx.createGain();
            ringGain.gain.value = 0;

            const osc = ctx.createOscillator();
            osc.frequency.value = freq;
            osc.type = 'sine';
            osc.connect(ringGain.gain);
            osc.start();

            input.connect(ringGain);
            ringGain.connect(output);

            return {
                input,
                output,
                cleanup: () => {
                    try { osc.stop(); } catch(e) {}
                    try { osc.disconnect(); } catch(e) {}
                    try { input.disconnect(); } catch(e) {}
                    try { ringGain.disconnect(); } catch(e) {}
                }
            };
        },

        createDistortion(ctx, amount = 20) {
            const waveShaper = ctx.createWaveShaper();
            const n_samples = 44100;
            const curve = new Float32Array(n_samples);
            const deg = Math.PI / 180;
            const k = typeof amount === 'number' ? amount : 20;
            for (let i = 0; i < n_samples; ++i) {
                const x = (i * 2) / n_samples - 1;
                curve[i] = ((3 + k) * x * 20 * deg) / (Math.PI + k * Math.abs(x));
            }
            waveShaper.curve = curve;
            waveShaper.oversample = '4x';
            return waveShaper;
        },

        buildDsp(ctx, mode) {
            const cleanups = [];
            const input = ctx.createGain();
            const output = ctx.createGain();

            if (mode === 'deep') {
                const ps = this.createPitchShifter(ctx, 0.74);
                cleanups.push(ps.cleanup);

                const makeup = ctx.createGain();
                makeup.gain.value = 1.35;

                const lowShelf = ctx.createBiquadFilter();
                lowShelf.type = 'lowshelf';
                lowShelf.frequency.value = 160;
                lowShelf.gain.value = 6;

                const midPeak = ctx.createBiquadFilter();
                midPeak.type = 'peaking';
                midPeak.frequency.value = 900;
                midPeak.gain.value = 3;

                const lowPass = ctx.createBiquadFilter();
                lowPass.type = 'lowpass';
                lowPass.frequency.value = 3200;

                const dist = this.createDistortion(ctx, 10);

                input.connect(ps.input);
                ps.output.connect(makeup);
                makeup.connect(lowShelf);
                lowShelf.connect(midPeak);
                midPeak.connect(lowPass);
                lowPass.connect(dist);
                dist.connect(output);

            } else if (mode === 'robot') {
                const ps = this.createPitchShifter(ctx, 0.88);
                cleanups.push(ps.cleanup);

                const rm = this.createRingModulator(ctx, 68);
                cleanups.push(rm.cleanup);

                // Compensate for carrier modulation amplitude loss
                const makeup = ctx.createGain();
                makeup.gain.value = 2.2;

                const bp = ctx.createBiquadFilter();
                bp.type = 'bandpass';
                bp.frequency.value = 1800;
                bp.Q.value = 0.8;

                const peak = ctx.createBiquadFilter();
                peak.type = 'peaking';
                peak.frequency.value = 1600;
                peak.gain.value = 5;

                input.connect(ps.input);
                ps.output.connect(rm.input);
                rm.output.connect(makeup);
                makeup.connect(bp);
                bp.connect(peak);
                peak.connect(output);

            } else if (mode === 'high') {
                const ps = this.createPitchShifter(ctx, 1.45);
                cleanups.push(ps.cleanup);

                const makeup = ctx.createGain();
                makeup.gain.value = 1.3;

                const hp = ctx.createBiquadFilter();
                hp.type = 'highpass';
                hp.frequency.value = 340;

                const highShelf = ctx.createBiquadFilter();
                highShelf.type = 'highshelf';
                highShelf.frequency.value = 2200;
                highShelf.gain.value = 5;

                const lp = ctx.createBiquadFilter();
                lp.type = 'lowpass';
                lp.frequency.value = 6500;

                input.connect(ps.input);
                ps.output.connect(makeup);
                makeup.connect(hp);
                hp.connect(highShelf);
                highShelf.connect(lp);
                lp.connect(output);

            } else if (mode === 'radio') {
                const makeup = ctx.createGain();
                makeup.gain.value = 1.5;

                const hp = ctx.createBiquadFilter();
                hp.type = 'highpass';
                hp.frequency.value = 420;
                hp.Q.value = 1.2;

                const lp = ctx.createBiquadFilter();
                lp.type = 'lowpass';
                lp.frequency.value = 2700;
                lp.Q.value = 1.4;

                const peak = ctx.createBiquadFilter();
                peak.type = 'peaking';
                peak.frequency.value = 1400;
                peak.gain.value = 6;

                const dist = this.createDistortion(ctx, 24);

                input.connect(makeup);
                makeup.connect(hp);
                hp.connect(lp);
                lp.connect(peak);
                peak.connect(dist);
                dist.connect(output);

            } else if (mode === 'ghost') {
                const ps = this.createPitchShifter(ctx, 0.82);
                cleanups.push(ps.cleanup);

                const makeup = ctx.createGain();
                makeup.gain.value = 1.3;

                const tremoloGain = ctx.createGain();
                tremoloGain.gain.value = 0.65;
                const tremoloLfo = ctx.createOscillator();
                tremoloLfo.frequency.value = 4.0;
                const lfoDepth = ctx.createGain();
                lfoDepth.gain.value = 0.35;
                tremoloLfo.connect(lfoDepth);
                lfoDepth.connect(tremoloGain.gain);
                tremoloLfo.start();
                cleanups.push(() => {
                    try { tremoloLfo.stop(); tremoloLfo.disconnect(); } catch(e) {}
                    try { lfoDepth.disconnect(); } catch(e) {}
                    try { tremoloGain.disconnect(); } catch(e) {}
                });

                const delay = ctx.createDelay(1.0);
                delay.delayTime.value = 0.16;
                const feedback = ctx.createGain();
                feedback.gain.value = 0.40;
                const damp = ctx.createBiquadFilter();
                damp.type = 'lowpass';
                damp.frequency.value = 1800;

                delay.connect(damp);
                damp.connect(feedback);
                feedback.connect(delay);
                cleanups.push(() => {
                    try { feedback.disconnect(); } catch(e) {}
                    try { damp.disconnect(); } catch(e) {}
                    try { delay.disconnect(); } catch(e) {}
                });

                input.connect(ps.input);
                ps.output.connect(makeup);
                makeup.connect(tremoloGain);
                tremoloGain.connect(output);
                tremoloGain.connect(delay);
                damp.connect(output);

            } else {
                // Normal
                const hp = ctx.createBiquadFilter();
                hp.type = 'highpass';
                hp.frequency.value = 80;

                input.connect(hp);
                hp.connect(output);
            }

            return {
                input,
                output,
                cleanup: () => {
                    cleanups.forEach(fn => { try { fn(); } catch(e) {} });
                    try { input.disconnect(); } catch(e) {}
                    try { output.disconnect(); } catch(e) {}
                }
            };
        },

        teardownMic() {
            if (this.currentDsp) {
                try { if (this.micSource) this.micSource.disconnect(this.currentDsp.input); } catch(e) {}
                try { this.currentDsp.output.disconnect(); } catch(e) {}
                try { if (this.currentDsp.cleanup) this.currentDsp.cleanup(); } catch(e) {}
                this.currentDsp = null;
            }
            if (this.processorNode) {
                try { this.processorNode.onaudioprocess = null; this.processorNode.disconnect(); } catch(e) {}
                this.processorNode = null;
            }
            ['micSource', 'masterCompressor', 'masterGain', 'txGain', 'monitorGain', 'analyser', 'processedDest'].forEach(k => {
                if (this[k]) {
                    try { this[k].disconnect(); } catch(e) {}
                    this[k] = null;
                }
            });
            if (this.micStream) {
                try { this.micStream.getTracks().forEach(t => t.stop()); } catch(e) {}
                this.micStream = null;
                localAudioStream = null;
            }
        },

        async startMic() {
            if (this._startMicPromise) return this._startMicPromise;
            this._startMicPromise = (async () => {
                // If mic stream is already warm and alive in memory, re-use it
                if (this.micStream && this.micStream.active && this.micStream.getAudioTracks().some(t => t.readyState === 'live')) {
                    this.micStream.getAudioTracks().forEach(t => t.enabled = true);
                    if (this.audioCtx && this.audioCtx.state === 'suspended') {
                        await this.audioCtx.resume().catch(() => {});
                    }
                    if (voiceMaskModal && !voiceMaskModal.classList.contains('hidden')) {
                        this.startVisualizer();
                    }
                    return true;
                }

                // Clean up any stale/ended audio graph before creating a new one
                this.teardownMic();

                if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                    showToast("Microphone access requires HTTPS or localhost.", 'error');
                    return false;
                }

                try {
                    const stream = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            echoCancellation: true,
                            noiseSuppression: true,
                            autoGainControl: false
                        }
                    });
                    this.micStream = stream;
                    localAudioStream = stream;

                    const ctx = await this.initContext();
                    this.micSource = ctx.createMediaStreamSource(stream);

                    // Master Dynamics Compressor for studio-level speech presence
                    this.masterCompressor = ctx.createDynamicsCompressor();
                    this.masterCompressor.threshold.value = -20;
                    this.masterCompressor.knee.value = 10;
                    this.masterCompressor.ratio.value = 5;
                    this.masterCompressor.attack.value = 0.003;
                    this.masterCompressor.release.value = 0.15;

                    // Master Makeup Gain
                    this.masterGain = ctx.createGain();
                    this.masterGain.gain.value = 1.4;
                    this.masterCompressor.connect(this.masterGain);

                    // Transmission Gain Node (0 when muted, 1.0 when transmitting)
                    this.txGain = ctx.createGain();
                    this.txGain.gain.value = 0;
                    this.masterGain.connect(this.txGain);

                    // Destination stream for outgoing audio tracks
                    this.processedDest = ctx.createMediaStreamDestination();
                    this.txGain.connect(this.processedDest);

                    // ScriptProcessor for multi-tab BroadcastChannel audio streaming
                    if (ctx.createScriptProcessor) {
                        this.processorNode = ctx.createScriptProcessor(2048, 1, 1);
                        this.processorNode.onaudioprocess = (e) => {
                            if (!this.isTransmitting) return;
                            const inputData = e.inputBuffer.getChannelData(0);
                            let sumSquares = 0;
                            const int16 = new Int16Array(inputData.length);
                            for (let i = 0; i < inputData.length; i++) {
                                const s = Math.max(-1, Math.min(1, inputData[i]));
                                int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                                sumSquares += s * s;
                            }
                            const rms = Math.sqrt(sumSquares / inputData.length);
                            if (rms > 0.003) {
                                broadcastLocalSync({
                                    type: 'voice_audio_chunk',
                                    senderId: myDeviceId,
                                    senderName: myUsername,
                                    avatar: myAvatarUrl,
                                    sampleRate: ctx.sampleRate,
                                    samples: Array.from(int16)
                                });
                            }
                        };
                        this.txGain.connect(this.processorNode);
                        this.processorNode.connect(ctx.destination);
                    }

                    // AnalyserNode for Visualizer Oscilloscope and Signal LED
                    this.analyser = ctx.createAnalyser();
                    this.analyser.fftSize = 256;
                    this.analyser.smoothingTimeConstant = 0.75;
                    this.masterGain.connect(this.analyser);

                    // Monitor Gain for Headphone Sidetone (hear your disguised voice)
                    this.monitorGain = ctx.createGain();
                    this.monitorGain.gain.value = 0;
                    this.monitorGain.connect(ctx.destination);
                    this.masterGain.connect(this.monitorGain);

                    // Build initial DSP graph
                    this.currentDsp = this.buildDsp(ctx, activeVoiceMask);
                    this.micSource.connect(this.currentDsp.input);
                    this.currentDsp.output.connect(this.masterCompressor);

                    if (voiceMaskModal && !voiceMaskModal.classList.contains('hidden')) {
                        this.startVisualizer();
                    }
                    return true;
                } catch(err) {
                    console.error("Mic access error:", err);
                    showToast("Microphone permission denied. Check browser site permissions.", 'error');
                    return false;
                }
            })();
            try {
                return await this._startMicPromise;
            } finally {
                this._startMicPromise = null;
            }
        },

        setTransmitting(transmitting) {
            this.isTransmitting = transmitting;
            isVoiceTransmitting = transmitting;

            if (this.audioCtx) {
                const t = this.audioCtx.currentTime;
                // Broadcast gain
                if (this.txGain) {
                    this.txGain.gain.setTargetAtTime(transmitting ? 1.0 : 0.0, t, 0.015);
                }
                // Headphone sidetone monitor: hear your disguised voice in your headphones
                if (this.monitorGain) {
                    const shouldHear = transmitting && hearMyVoice;
                    this.monitorGain.gain.setTargetAtTime(shouldHear ? 1.0 : 0.0, t, 0.015);
                }
            }

            // Mute or unmute hardware tracks WITHOUT stopping them (keeps stream persistent in RAM)
            if (this.micStream) {
                this.micStream.getAudioTracks().forEach(track => {
                    track.enabled = transmitting;
                });
            }

            if (!transmitting) {
                broadcastLocalSync({
                    type: 'voice_audio_stop',
                    senderId: myDeviceId
                });
            }

            if (audioSignalDot) {
                audioSignalDot.classList.toggle('transmitting', transmitting);
            }

            const myBubble = document.querySelector('#profile-avatar-display');
            if (myBubble) myBubble.classList.toggle('speaking', transmitting);

            if (typeof updatePresenceUI === 'function') updatePresenceUI();
            if (typeof syncMyCursor === 'function') syncMyCursor(true);
        },

        setMask(newMode) {
            if (!VOICE_PRESETS[newMode]) return;
            activeVoiceMask = newMode;
            safeStorageSet('quickpad_voice_mask', newMode);
            this.updateUiPresetCards();

            if (hudVoiceMaskTag) {
                hudVoiceMaskTag.textContent = VOICE_PRESETS[newMode].tag;
            }

            if (!this.audioCtx || !this.micSource) return;

            try {
                if (this.currentDsp) {
                    try { this.micSource.disconnect(this.currentDsp.input); } catch(e) {}
                    try { this.currentDsp.output.disconnect(); } catch(e) {}
                    if (this.currentDsp.cleanup) this.currentDsp.cleanup();
                }

                this.currentDsp = this.buildDsp(this.audioCtx, newMode);
                this.micSource.connect(this.currentDsp.input);
                if (this.masterCompressor) {
                    this.currentDsp.output.connect(this.masterCompressor);
                }
            } catch(err) {
                console.warn("Error switching voice mask DSP:", err);
            }
        },

        updateUiPresetCards() {
            if (voicePresetCards) {
                voicePresetCards.forEach(card => {
                    const m = card.getAttribute('data-mask');
                    card.classList.toggle('active', m === activeVoiceMask);
                });
            }
        },

        toggleHearMyVoice() {
            hearMyVoice = !hearMyVoice;
            safeStorageSet('quickpad_voice_hear_self', hearMyVoice ? 'true' : 'false');
            this.updateSidetoneUi();

            // Immediately apply to audio graph if actively broadcasting or testing
            if (this.monitorGain && this.audioCtx) {
                const shouldHear = this.isTransmitting && hearMyVoice;
                this.monitorGain.gain.setTargetAtTime(shouldHear ? 1.0 : 0.0, this.audioCtx.currentTime, 0.015);
            }

            if (hearMyVoice) {
                showToast("🎧 Headphone monitor ON: You will hear your masked voice as you speak", 'success');
            } else {
                showToast("🔇 Headphone monitor OFF (Silent sidetone)", 'info');
            }
        },

        updateSidetoneUi() {
            if (voiceTestIcon) {
                voiceTestIcon.textContent = hearMyVoice ? '🔊' : '🔇';
            }
            if (voiceTestText) {
                voiceTestText.textContent = hearMyVoice ? 'Hear My Voice: ON' : 'Hear My Voice: OFF';
            }
            if (voiceTestMonitorBtn) {
                voiceTestMonitorBtn.classList.toggle('testing', hearMyVoice);
            }
            if (voiceMonitorLabel) {
                if (isVoiceActive) {
                    voiceMonitorLabel.textContent = hearMyVoice ? '🎧 Broadcasting (Hear Mask ON)' : '🎙️ Broadcasting (Silent Sidetone)';
                    voiceMonitorLabel.style.color = '#00ff66';
                } else {
                    voiceMonitorLabel.textContent = 'Mic Standby (Muted)';
                    voiceMonitorLabel.style.color = '';
                }
            }
        },

        startVisualizer() {
            if (this.visualizerRunning || !voiceVisualizerCanvas) return;
            this.visualizerRunning = true;
            const canvas = voiceVisualizerCanvas;
            const ctx = canvas.getContext('2d');
            const dataArray = new Uint8Array(this.analyser ? this.analyser.frequencyBinCount : 128);

            const render = () => {
                if (!this.visualizerRunning || !voiceMaskModal || voiceMaskModal.classList.contains('hidden')) {
                    this.stopVisualizer();
                    return;
                }
                this.visualizerAnimId = requestAnimationFrame(render);

                const targetW = (canvas.parentElement && canvas.parentElement.clientWidth) ? canvas.parentElement.clientWidth : 300;
                if (canvas.width !== targetW) canvas.width = targetW;
                if (canvas.height !== 50) canvas.height = 50;
                const width = canvas.width;
                const height = canvas.height;

                ctx.fillStyle = 'rgba(5, 8, 16, 0.4)';
                ctx.fillRect(0, 0, width, height);

                if (this.analyser && this.micStream && this.isTransmitting) {
                    this.analyser.getByteTimeDomainData(dataArray);

                    let sum = 0;
                    for (let i = 0; i < dataArray.length; i++) {
                        const val = (dataArray[i] - 128) / 128;
                        sum += val * val;
                    }
                    const rms = Math.sqrt(sum / dataArray.length);

                    if (audioSignalDot) {
                        audioSignalDot.classList.toggle('active', rms > 0.025);
                    }

                    ctx.lineWidth = 2;
                    ctx.strokeStyle = hearMyVoice ? '#00ff66' : '#00fff9';
                    ctx.shadowColor = ctx.strokeStyle;
                    ctx.shadowBlur = 8;
                    ctx.beginPath();

                    const sliceWidth = width / dataArray.length;
                    let x = 0;

                    for (let i = 0; i < dataArray.length; i++) {
                        const v = dataArray[i] / 128.0;
                        const y = (v * height) / 2;
                        if (i === 0) ctx.moveTo(x, y);
                        else ctx.lineTo(x, y);
                        x += sliceWidth;
                    }
                    ctx.stroke();
                    ctx.shadowBlur = 0;
                } else {
                    // Resting scanline
                    ctx.lineWidth = 1.5;
                    ctx.strokeStyle = 'rgba(0, 255, 249, 0.25)';
                    ctx.beginPath();
                    ctx.moveTo(0, height / 2);
                    ctx.lineTo(width, height / 2);
                    ctx.stroke();
                    if (audioSignalDot) audioSignalDot.classList.remove('active');
                }
            };
            render();
        },

        stopVisualizer() {
            this.visualizerRunning = false;
            if (this.visualizerAnimId) {
                cancelAnimationFrame(this.visualizerAnimId);
                this.visualizerAnimId = null;
            }
        }
    };

    async function toggleVoice() {
        if (isVoiceActive) {
            stopVoice();
        } else {
            await startVoice();
        }
    }

    async function startVoice() {
        if (isPrivateWorkspace()) { showToast('Voice broadcast is off in private workspaces.', 'info'); return; }
        if (isReadOnly || isBurnMode || isDuressUnlocked) {
            showToast("Voice broadcast is disabled in Read-Only mode.", 'info');
            return;
        }
        if (isDictating && typeof stopDictation === 'function') {
            stopDictation();
        }
        await VoiceMaskEngine.initContext();
        const ok = await VoiceMaskEngine.startMic();
        if (!ok) return;

        isVoiceActive = true;
        VoiceMaskEngine.setTransmitting(true);

        if (hudVoiceBtn) {
            hudVoiceBtn.classList.add('active', 'transmitting');
            if (hudVoiceStatus) hudVoiceStatus.innerText = "Live (Masked)";
        }
        if (voiceModalToggleBtn) {
            voiceModalToggleBtn.classList.add('active');
            if (voiceModalToggleIcon) voiceModalToggleIcon.textContent = '🔴';
            if (voiceModalToggleText) voiceModalToggleText.textContent = 'Stop Voice Broadcast';
        }
        VoiceMaskEngine.updateSidetoneUi();

        showToast(`🎙️ Voice Live (${VOICE_PRESETS[activeVoiceMask].name})! Speak into your mic.`, 'success');
    }

    function stopVoice() {
        isVoiceActive = false;
        VoiceMaskEngine.setTransmitting(false);
        VoiceMaskEngine.stopVisualizer();
        VoiceMaskEngine.teardownMic();

        if (hudVoiceBtn) {
            hudVoiceBtn.classList.remove('active', 'transmitting');
            if (hudVoiceStatus) hudVoiceStatus.innerText = "Voice";
        }
        if (voiceModalToggleBtn) {
            voiceModalToggleBtn.classList.remove('active');
            if (voiceModalToggleIcon) voiceModalToggleIcon.textContent = '🎙️';
            if (voiceModalToggleText) voiceModalToggleText.textContent = 'Start Live Voice Broadcast';
        }
        VoiceMaskEngine.updateSidetoneUi();

        const myBubble = document.querySelector('#profile-avatar-display');
        if (myBubble) myBubble.classList.remove('speaking');
        showToast("Voice broadcast stopped (Mic released)", 'info');
    }

    function openVoiceMaskModal() {
        if (!voiceMaskModal) return;
        closeAllDropdowns();
        voiceMaskModal.classList.remove('hidden');
        VoiceMaskEngine.updateUiPresetCards();
        VoiceMaskEngine.updateSidetoneUi();
        if (!VoiceMaskEngine.visualizerRunning) {
            VoiceMaskEngine.startVisualizer();
        }
    }

    function closeVoiceMaskModal() {
        if (!voiceMaskModal) return;
        voiceMaskModal.classList.add('hidden');
        VoiceMaskEngine.stopVisualizer();
    }

    // Single unified click handler for HUD voice button
    if (hudVoiceBtn) {
        hudVoiceBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleVoice();
        });
        hudVoiceBtn.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            openVoiceMaskModal();
        });
    }

    if (hudVoiceMaskBtn) {
        hudVoiceMaskBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openVoiceMaskModal();
        });
    }

    if (hudVoiceMaskToolBtn) {
        hudVoiceMaskToolBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openVoiceMaskModal();
        });
    }

    if (voiceTestMonitorBtn) {
        voiceTestMonitorBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            VoiceMaskEngine.toggleHearMyVoice();
        });
    }

    if (voiceModalToggleBtn) {
        voiceModalToggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleVoice();
        });
    }

    if (voicePresetCards) {
        voicePresetCards.forEach(card => {
            card.addEventListener('click', () => {
                const mask = card.getAttribute('data-mask');
                if (mask) {
                    VoiceMaskEngine.setMask(mask);
                    showToast(`🎭 Voice disguise changed to: ${VOICE_PRESETS[mask].name}`, 'info');
                }
            });
        });
    }

    // Push-to-Talk via Spacebar (strictly gated to Voice Mask modal so normal page/Markdown/modal scrolling is NEVER hijacked)
    let isSpacebarDown = false;
    function releasePushToTalk() {
        isSpacebarDown = false;
        if (isPushToTalkActive) {
            isPushToTalkActive = false;
            VoiceMaskEngine.setTransmitting(false);
            if (!isVoiceActive) VoiceMaskEngine.teardownMic();
            if (hudVoiceBtn) {
                hudVoiceBtn.classList.remove('active', 'transmitting');
                if (hudVoiceStatus) hudVoiceStatus.innerText = "Voice";
            }
        }
    }

    window.addEventListener('keydown', async (e) => {
        if (e.code !== 'Space' || e.repeat || isVoiceActive || isPushToTalkActive) return;
        if (isReadOnly || isBurnMode || isDuressUnlocked || isPanicActive || isPrivateWorkspace()) return;
        // Only engage Push-to-Talk while Voice Mask modal is explicitly open (never hijack Markdown/page scrolling)
        if (!voiceMaskModal || voiceMaskModal.classList.contains('hidden')) return;
        const tag = document.activeElement ? document.activeElement.tagName : '';
        const isInteractiveField = ['INPUT', 'TEXTAREA', 'BUTTON', 'SELECT'].includes(tag) || (document.activeElement && document.activeElement.isContentEditable);
        if (isInteractiveField) return;

        e.preventDefault();
        isSpacebarDown = true;
        await VoiceMaskEngine.initContext();
        if (!isSpacebarDown) return;
        const ok = await VoiceMaskEngine.startMic();
        if (!ok) return;
        if (!isSpacebarDown || isVoiceActive) {
            VoiceMaskEngine.setTransmitting(false);
            if (!isVoiceActive) VoiceMaskEngine.teardownMic();
            return;
        }
        isPushToTalkActive = true;
        VoiceMaskEngine.setTransmitting(true);
        if (hudVoiceBtn) {
            hudVoiceBtn.classList.add('active', 'transmitting');
            if (hudVoiceStatus) hudVoiceStatus.innerText = "Transmitting...";
        }
    });

    window.addEventListener('keyup', (e) => {
        if (e.code === 'Space') {
            releasePushToTalk();
        }
    });

    window.addEventListener('blur', releasePushToTalk);

    // Resume AudioContexts on any pointer click anywhere on the page
    document.addEventListener('pointerdown', () => {
        if (VoiceMaskEngine.audioCtx && VoiceMaskEngine.audioCtx.state === 'suspended') {
            VoiceMaskEngine.audioCtx.resume().catch(() => {});
        }
        if (remoteVoiceAudioCtx && remoteVoiceAudioCtx.state === 'suspended') {
            remoteVoiceAudioCtx.resume().catch(() => {});
        }
    }, { passive: true });

    if (hudVoiceMaskTag && VOICE_PRESETS[activeVoiceMask]) {
        hudVoiceMaskTag.textContent = VOICE_PRESETS[activeVoiceMask].tag;
    }
    VoiceMaskEngine.updateSidetoneUi();

    // 10.5 --- Browser Web Speech Dictation ---
    let hasShownDictationToast = false;
    function stopDictation() {
        isDictating = false;
        hasShownDictationToast = false;
        if (recognition) {
            try { recognition.stop(); } catch(e) {}
        }
        if (hudDictateBtn) hudDictateBtn.classList.remove('active');
        if (hudDictateStatus) hudDictateStatus.innerText = "Dictate";
    }

    if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        recognition = new SpeechRecognition();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = 'en-US';

        recognition.onstart = () => {
            isDictating = true;
            if (hudDictateBtn) hudDictateBtn.classList.add('active');
            if (hudDictateStatus) hudDictateStatus.innerText = "Listening...";
            if (!hasShownDictationToast) {
                hasShownDictationToast = true;
                showToast("🗣️ Speech Dictation Active", 'success');
            }
        };

        recognition.onresult = (event) => {
            if (!editor || isReadOnly || isBurnMode || isDuressUnlocked || editor.readOnly) return;
            const activeT = tabsData[activeTabId];
            if (activeT && ((activeT.name && activeT.name.endsWith('.draw')) || (activeT.is_secret && !activeT.secret_pass))) return;
            if (glitchInterval) stopCipherGlitchAnimation();
            
            let interimTranscript = '';
            for (let i = event.resultIndex; i < event.results.length; ++i) {
                if (event.results[i].isFinal) {
                    const text = event.results[i][0].transcript;
                    const cursor = editor.selectionStart || 0;
                    const end = editor.selectionEnd || cursor;
                    insertTextPreservingUndo(editor, cursor, end, text + ' ');
                    if (tabsData[activeTabId]) tabsData[activeTabId].content = editor.value;
                    tabsContentDirty = true;
                    dirtyTabIds.add(activeTabId);
                    if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor) {
                        if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                        if (multiPane2Editor.value !== editor.value) {
                            multiPane2Editor.value = editor.value;
                            if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                        }
                    }
                    broadcastLocalSync({
                        type: 'tab_content',
                        tid: activeTabId,
                        content: editor.value,
                        senderId: myDeviceId
                    });
                    updateHUD();
                    if (isMarkdown || isSplitMode) updatePreview();
                    scheduleWorkspaceSave();
                } else {
                    interimTranscript += event.results[i][0].transcript;
                }
            }
            if (hudDictateStatus && interimTranscript) {
                hudDictateStatus.innerText = interimTranscript.substring(0, 15) + '...';
            } else if (hudDictateStatus) {
                hudDictateStatus.innerText = "Listening...";
            }
        };

        recognition.onerror = (event) => {
            if (event.error === 'no-speech') return; // Keep listening across pauses
            if (event.error === 'aborted') {
                stopDictation();
                return;
            }
            console.error('Speech recognition error', event.error);
            showToast("Dictation error: " + event.error, 'error');
            stopDictation();
        };

        recognition.onend = () => {
            if (isDictating && !isReadOnly && !isBurnMode && !isDuressUnlocked) {
                try {
                    recognition.start();
                } catch(e) {
                    stopDictation();
                }
            } else {
                stopDictation();
            }
        };

        if (hudDictateBtn) {
            hudDictateBtn.addEventListener('click', () => {
            if (isPrivateWorkspace()) { showToast('Online dictation is disabled in private workspaces.', 'info'); return; }
                if (isReadOnly || isBurnMode || isDuressUnlocked) {
                    showToast("Dictation disabled in Read-Only mode.", 'error');
                    return;
                }
                if (isDictating) {
                    stopDictation();
                    showToast("Speech Dictation Stopped", 'info');
                } else {
                    if (isVoiceActive) stopVoice();
                    hasShownDictationToast = false;
                    try {
                        recognition.start();
                    } catch(e) {
                        stopDictation();
                        showToast("Could not start dictation. Ensure mic permissions are granted.", 'error');
                    }
                }
            });
        }
    } else {
        if (hudDictateBtn) {
            hudDictateBtn.addEventListener('click', () => {
            if (isPrivateWorkspace()) { showToast('Online dictation is disabled in private workspaces.', 'info'); return; }
                showToast("Speech Recognition not supported in this browser.", 'error');
            });
        }
    }

    // 11. --- Standalone Encrypted Self-Decrypting HTML Exporter ---
    async function exportStandaloneEncryptedHtml() {
        if (glitchInterval) stopCipherGlitchAnimation();
        if (!window.crypto || !window.crypto.subtle) {
            showToast("Encrypted HTML export requires a secure context (HTTPS or localhost).", 'error');
            return;
        }
        const passphrase = await showCustomPrompt("Export Encrypted HTML", "Enter a passphrase to protect this standalone vault:", "", { password: true });
        if (!passphrase || !passphrase.trim()) return;

        try {
            showLoader();
            const salt = window.crypto.getRandomValues(new Uint8Array(16));
            const iv = window.crypto.getRandomValues(new Uint8Array(12));
            const enc = new TextEncoder();
            
            const keyMaterial = await window.crypto.subtle.importKey(
                "raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]
            );
            const key = await window.crypto.subtle.deriveKey(
                { name: "PBKDF2", salt: salt, iterations: 600000, hash: "SHA-256" },
                keyMaterial,
                { name: "AES-GCM", length: 256 },
                false,
                ["encrypt"]
            );

            const safeExportTabs = {};
            for (let tid in tabsData) {
                const t = tabsData[tid];
                if (!t) continue;
                safeExportTabs[tid] = {
                    name: t.name,
                    content: (t.is_secret && !t.secret_pass) ? '[🔒 Protected Secret Tab — Unlock before exporting]' : (t.content || ''),
                    is_secret: !!t.is_secret
                };
            }
            const payload = JSON.stringify({ tabs: safeExportTabs, tab_order: [...tabOrder], title: "QuickPad Vault Export", exportedAt: new Date().toISOString() });
            const ciphertext = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, enc.encode(payload));

            const saltB64 = arrayBufferToBase64(salt);
            const ivB64 = arrayBufferToBase64(iv);
            const cipherB64 = arrayBufferToBase64(ciphertext);

            const htmlTemplate = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QuickPad Vault (Encrypted)</title>
<style>
body{margin:0;padding:0;background:#0b0f19;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,monospace;display:flex;align-items:center;justify-content:center;min-height:100vh}
.card{background:#111827;border:1px solid #00fff9;border-radius:14px;padding:32px;width:90%;max-width:540px;box-shadow:0 0 24px rgba(0,255,249,0.25);text-align:center}
h1{color:#00fff9;font-size:1.4rem;letter-spacing:1px;margin-bottom:12px}
input{width:100%;box-sizing:border-box;padding:12px;background:#1e293b;border:1px solid #334155;border-radius:8px;color:#fff;font-size:1rem;margin:16px 0;outline:none}
input:focus{border-color:#00fff9;box-shadow:0 0 10px rgba(0,255,249,0.3)}
button{width:100%;padding:12px;background:rgba(0,255,249,0.2);border:1px solid #00fff9;border-radius:8px;color:#00fff9;font-weight:700;cursor:pointer;font-size:1rem}
button:hover{background:#00fff9;color:#000}
.vault-content{display:none;width:90%;max-width:900px;background:#111827;border:1px solid #334155;border-radius:12px;padding:24px;margin:auto;max-height:85vh;overflow-y:auto}
.tab-btn{background:#1e293b;border:1px solid #334155;color:#94a3b8;padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0;width:auto}
.tab-btn.active{border-color:#00fff9;color:#00fff9;font-weight:700}
pre{background:#0b0f19;padding:16px;border-radius:8px;white-space:pre-wrap;word-break:break-word;font-size:0.9rem;border:1px solid #1e293b}
</style>
</head>
<body>
<div id="unlock-card" class="card">
<h1>🔒 QUICKPAD ZERO-KNOWLEDGE VAULT</h1>
<p style="color:#94a3b8;font-size:0.85rem;">This file is standalone and AES-256-GCM encrypted. Enter your passphrase to decrypt:</p>
<input type="password" id="pass" placeholder="Enter vault passphrase..." autofocus>
<button id="btn">Unlock &amp; Decrypt</button>
<p id="err" style="color:#ff0055;display:none;margin-top:12px;font-size:0.85rem;">❌ Incorrect passphrase</p>
</div>
<div id="vault" class="vault-content">
<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;border-bottom:1px solid #334155;padding-bottom:12px;">
<h2 style="color:#00fff9;margin:0;font-size:1.1rem;">⚡ QuickPad Decrypted Vault</h2>
<span style="font-size:0.75rem;color:#00ff66;">🔒 Decrypted Locally</span>
</div>
<div id="tabs-bar" style="margin-bottom:12px;"></div>
<pre id="display"></pre>
</div>
<script>
const S="${saltB64}",I="${ivB64}",C="${cipherB64}";
function b2b(b){const s=atob(b),l=s.length,a=new Uint8Array(l);for(let i=0;i<l;i++)a[i]=s.charCodeAt(i);return a.buffer;}
async function unlock(){
const errEl=document.getElementById("err");errEl.style.display="none";
if(!window.crypto||!window.crypto.subtle){errEl.textContent="⚠️ Your browser blocked Web Crypto on file://. Open in Chrome/Firefox or via localhost/HTTPS.";errEl.style.display="block";return;}
const p=document.getElementById("pass").value;if(!p)return;
try{
const e=new TextEncoder(),km=await crypto.subtle.importKey("raw",e.encode(p),"PBKDF2",false,["deriveKey"]);
const k=await crypto.subtle.deriveKey({name:"PBKDF2",salt:b2b(S),iterations:600000,hash:"SHA-256"},km,{name:"AES-GCM",length:256},false,["decrypt"]);
const d=await crypto.subtle.decrypt({name:"AES-GCM",iv:b2b(I)},k,b2b(C));
const payload=JSON.parse(new TextDecoder().decode(d));
document.getElementById("unlock-card").style.display="none";
document.getElementById("vault").style.display="block";
renderTabs(payload.tabs,payload.tab_order);
}catch(err){errEl.textContent="❌ Incorrect passphrase";errEl.style.display="block";}
}
function showTabContent(disp,tab){
const c=(tab&&tab.content)||"";
if(tab&&tab.name&&tab.name.endsWith(".draw")&&c.startsWith("data:image/")){
disp.innerHTML="";const img=document.createElement("img");img.src=c;img.style.maxWidth="100%";disp.appendChild(img);
}else{disp.textContent=c;}
}
function renderTabs(tabs,order){
const tb=document.getElementById("tabs-bar"),disp=document.getElementById("display");tb.innerHTML="";
const allKeys=Object.keys(tabs);
const keys=(Array.isArray(order)?order.filter(k=>tabs[k]):[]).concat(allKeys.filter(k=>!Array.isArray(order)||!order.includes(k)));
keys.forEach((k,idx)=>{
const b=document.createElement("button");b.className="tab-btn"+(idx===0?" active":"");b.innerText=tabs[k].name||"note.txt";
b.onclick=()=>{document.querySelectorAll(".tab-btn").forEach(x=>x.classList.remove("active"));b.classList.add("active");showTabContent(disp,tabs[k]);};
tb.appendChild(b);
});
if(keys.length>0)showTabContent(disp,tabs[keys[0]]);
}
document.getElementById("btn").onclick=unlock;
document.getElementById("pass").onkeydown=(e)=>{if(e.key==="Enter")unlock();};
<\/script>
</body>
</html>`;

            const blob = new Blob([htmlTemplate], { type: 'text/html;charset=utf-8' });
            const objUrl = URL.createObjectURL(blob);
            const dl = document.createElement('a');
            dl.href = objUrl;
            dl.download = `quickpad-vault-${new Date().toISOString().slice(0,10)}.html`;
            document.body.appendChild(dl);
            dl.click();
            dl.remove();
            setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
            hideLoader();
            showToast("🔐 Encrypted standalone HTML exported!", 'success');
        } catch(e) {
            hideLoader();
            showToast("Export failed: " + e.message, 'error');
        }
    }

    if (exportHtmlBtn) exportHtmlBtn.addEventListener('click', exportStandaloneEncryptedHtml);

    // --- Body-Attached Dropdown System (Fixes clipping in scrolling / mobile headers) ---
    function initDropdownMenus() {
        const dropdownGroups = document.querySelectorAll('.dropdown-group');
        let activeMenu = null;
        let activeGroup = null;
        let activeTrigger = null;
        const close = (restoreFocus = false) => {
            if (activeMenu) activeMenu.classList.remove('show');
            if (activeGroup) activeGroup.classList.remove('active');
            if (activeTrigger) {
                activeTrigger.setAttribute('aria-expanded', 'false');
                if (restoreFocus) activeTrigger.focus({ preventScroll: true });
            }
            activeMenu = null;
            activeGroup = null;
            activeTrigger = null;
        };
        closeAllDropdowns = () => close();

        dropdownGroups.forEach((group, index) => {
            const menu = group.querySelector('.dropdown-menu');
            if (!menu) return;
            const trigger = group.querySelector(':scope > button') || group;
            if (trigger === group) {
                trigger.setAttribute('role', 'button');
                trigger.tabIndex = 0;
            }
            if (!trigger.hasAttribute('aria-label')) {
                trigger.setAttribute('aria-label', group.querySelector('.btn-text')?.textContent.trim() || trigger.title || group.title);
            }
            menu.id ||= 'quickpad-dropdown-' + index;
            trigger.setAttribute('aria-controls', menu.id);
            trigger.setAttribute('aria-expanded', 'false');

            // Teleport dropdown menu to document.body so it is never clipped by #app-header or overflow
            document.body.appendChild(menu);

            function updateMenuPosition() {
                if (!menu.classList.contains('show')) return;
                const rect = group.getBoundingClientRect();

                // If button is completely off-screen, close menu
                if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
                    closeAllDropdowns();
                    return;
                }

                menu.style.position = 'fixed';
                menu.style.zIndex = '500';
                menu.style.maxHeight = '';

                const menuWidth = menu.offsetWidth || 230;
                const menuHeight = menu.offsetHeight || 240;

                // Vertical positioning:
                let top = rect.bottom + 6;
                // If button is in bottom half of viewport (like bottom HUD) or overflowing bottom
                if (rect.top > window.innerHeight / 2 || top + menuHeight > window.innerHeight - 8) {
                    if (rect.top - menuHeight - 6 > 8) {
                        top = rect.top - menuHeight - 6;
                    } else if (rect.top > window.innerHeight / 2) {
                        top = 8;
                        menu.style.maxHeight = `${Math.max(120, rect.top - 14)}px`;
                    } else {
                        menu.style.maxHeight = `${Math.max(120, window.innerHeight - top - 12)}px`;
                    }
                }
                top = Math.max(8, Math.min(top, window.innerHeight - 80));

                // Horizontal positioning: align left for left-side buttons, right for right-side buttons
                let left;
                if (rect.left + menuWidth <= window.innerWidth - 10) {
                    left = rect.left;
                } else {
                    left = rect.right - menuWidth;
                }
                if (left + menuWidth > window.innerWidth - 10) {
                    left = window.innerWidth - menuWidth - 10;
                }
                if (left < 10) {
                    left = 10;
                }

                menu.style.top = `${Math.round(top)}px`;
                menu.style.left = `${Math.round(left)}px`;
                menu.style.right = 'auto';
                menu.style.bottom = 'auto';
            }

            function openThisDropdown(focusFirst = false) {
                close();
                menu.classList.remove('hidden');
                activeMenu = menu;
                activeGroup = group;
                activeTrigger = trigger;
                group.classList.add('active');
                trigger.setAttribute('aria-expanded', 'true');
                menu.classList.add('show');
                if (menu.contains(document.getElementById('qp-edit-undo'))) qpRefreshHistoryButtons();
                updateMenuPosition();
                if (focusFirst) {
                    menu.querySelector('button:not(:disabled), a[href], input:not(:disabled), [tabindex="0"]')?.focus({ preventScroll: true });
                }
            }

            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                if (activeMenu === menu) close();
                else openThisDropdown(e.detail === 0);
            });
            trigger.addEventListener('keydown', (e) => {
                if (e.target !== trigger) return;
                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    openThisDropdown(true);
                } else if (trigger === group && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    if (activeMenu === menu) close();
                    else openThisDropdown(true);
                }
            });

            // Handle clicks inside dropdown menu
            menu.addEventListener('click', (e) => {
                e.stopPropagation();
                // Immediately close menu if an action item was clicked, but NOT on inputs, sliders, or font adjustments
                const actionBtn = e.target.closest('.menu-action-btn, .sound-fx-btn, .theme-btn');
                if (actionBtn && !e.target.closest('input, .ss-btn, .font-size-btn, .font-btn')) {
                    close();
                }
            });
        });

        // Global dismiss handlers
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.dropdown-group, .dropdown-menu')) {
                closeAllDropdowns();
            }
        });

        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && activeMenu) close(true);
        });

        window.addEventListener('resize', closeAllDropdowns);

        const appHeader = document.getElementById('app-header');
        if (appHeader) {
            appHeader.addEventListener('scroll', () => {
                if (activeMenu) {
                    closeAllDropdowns();
                }
            }, { passive: true });
        }
    }

    initDropdownMenus();

    // --- Theme Picker Handling ---
    themeBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const theme = btn.getAttribute('data-theme') || '';
            applyThemeClass(theme);
            safeStorageSet('quickpad_theme', theme);
            showToast("Theme updated", 'info');
            closeAllDropdowns();
        });
    });

    const reduceMotionToggle = document.getElementById('reduce-motion-toggle');
    if (reduceMotionToggle) {
        reduceMotionToggle.addEventListener('change', () => {
            applyReduceMotion(reduceMotionToggle.checked, true);
            showToast(reduceMotionEnabled ? 'Reduce Motion is on.' : 'Reduce Motion is off.', 'info');
        });
    }

    if (bgColorPicker) {
        if (customBgColor) bgColorPicker.value = customBgColor;
        bgColorPicker.addEventListener('input', (e) => {
            applyCustomBgColor(e.target.value);
            safeStorageSet('quickpad_bg', e.target.value);
        });
    }
    const bgColorResetBtn = document.getElementById('bg-color-reset-btn');
    if (bgColorResetBtn) {
        bgColorResetBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            safeStorageRemove('quickpad_bg');
            if (bgColorPicker) bgColorPicker.value = '#0b0f19';
            applyCustomBgColor('');
            showToast("Background reset to default", 'info');
        });
    }

    // --- Typography Engine ---
    function applyTypography(family, size) {
        currentFontFamily = family;
        currentFontSize = size;
        let fontCSS = 'var(--font-mono)';
        if (family === 'sans') fontCSS = 'var(--font-sans)';
        if (family === 'serif') fontCSS = 'var(--font-serif)';

        document.documentElement.style.setProperty('--editor-font', fontCSS);
        document.documentElement.style.setProperty('--editor-font-size', `${size}px`);

        if (fontSizeLabel) fontSizeLabel.innerText = `${size}px`;
        if (fontDecBtn) fontDecBtn.disabled = size <= 12;
        if (fontIncBtn) fontIncBtn.disabled = size >= 32;
        if (fontMonoBtn) fontMonoBtn.classList.toggle('active', family === 'mono');
        if (fontSansBtn) fontSansBtn.classList.toggle('active', family === 'sans');
        if (fontSerifBtn) fontSerifBtn.classList.toggle('active', family === 'serif');

        safeStorageSet('quickpad_font_family', family);
        safeStorageSet('quickpad_font_size', String(size));

        if (typeof updateAllVisiblePeerCursors === 'function') {
            updateAllVisiblePeerCursors();
        }
        if (typeof scheduleFocusDimmingUpdate === 'function') {
            scheduleFocusDimmingUpdate();
        }
        if (typeof isTypewriterMode !== 'undefined' && isTypewriterMode && typeof centerCurrentEditorLine === 'function') {
            centerCurrentEditorLine();
        }
    }

    applyTypography(currentFontFamily, currentFontSize);

    if (fontMonoBtn) fontMonoBtn.addEventListener('click', () => { applyTypography('mono', currentFontSize); closeAllDropdowns(); });
    if (fontSansBtn) fontSansBtn.addEventListener('click', () => { applyTypography('sans', currentFontSize); closeAllDropdowns(); });
    if (fontSerifBtn) fontSerifBtn.addEventListener('click', () => { applyTypography('serif', currentFontSize); closeAllDropdowns(); });
    if (fontIncBtn) fontIncBtn.addEventListener('click', () => { if (currentFontSize < 32) applyTypography(currentFontFamily, currentFontSize + 2); });
    if (fontDecBtn) fontDecBtn.addEventListener('click', () => { if (currentFontSize > 12) applyTypography(currentFontFamily, currentFontSize - 2); });

    // --- Markdown Setup, Strict DOMPurify CSS Hook & Mermaid Security Init ---
    if (typeof marked !== 'undefined') {
        marked.setOptions({ breaks: true, gfm: true });
    }

    let mermaidInitialized = false;
    let mermaidRenderSeq = 0;
    let mermaidLoading = null;

    // Heavy, rarely used libraries stay off the critical path and are fetched on demand.
    const lazyScripts = Object.create(null);
    function loadScriptOnce(src) {
        if (lazyScripts[src]) return lazyScripts[src];
        lazyScripts[src] = new Promise((resolve, reject) => {
            const el = document.createElement('script');
            el.src = src;
            el.async = true;
            // Pin the same hashes as boot-vendor.js (empty map on file://, where Chromium cannot verify).
            const sri = window.QP_VENDOR_SRI && window.QP_VENDOR_SRI[src];
            if (sri) el.integrity = sri;
            el.onload = () => resolve(true);
            el.onerror = () => { delete lazyScripts[src]; reject(new Error('Failed to load ' + src)); };
            document.head.appendChild(el);
        });
        return lazyScripts[src];
    }
    function ensureMermaidInitialized() {
        if (!mermaidInitialized && typeof mermaid !== 'undefined') {
            try {
                mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict', suppressErrorRendering: true });
                mermaidInitialized = true;
            } catch (e) {}
        }
    }

    // Restrict inline `style` attributes in Markdown preview strictly to safe highlight & poll bar properties
    if (typeof DOMPurify !== 'undefined' && typeof DOMPurify.addHook === 'function') {
        DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
            if (data.attrName !== 'style') return;
            const rawStyle = data.attrValue || '';
            const safeDecls = [];
            rawStyle.split(';').forEach((decl) => {
                const idx = decl.indexOf(':');
                if (idx === -1) return;
                const prop = decl.slice(0, idx).trim().toLowerCase();
                const val = decl.slice(idx + 1).trim();
                if (!val || /url\s*\(|expression|javascript|import|@|behavior/i.test(val)) return;
                if ((prop === 'background-color' || prop === 'color') && /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(?:\s*,\s*[\d.]+)?\s*\))$/.test(val)) {
                    safeDecls.push(`${prop}: ${val}`);
                } else if ((prop === 'padding' || prop === 'border-radius') && /^[\d.\spxrem%]+$/i.test(val)) {
                    safeDecls.push(`${prop}: ${val}`);
                } else if (prop === 'width' && /^\d{1,3}(?:\.\d+)?%$/.test(val) && node.classList && node.classList.contains('poll-bar-fill')) {
                    safeDecls.push(`width: ${val}`);
                }
            });
            if (safeDecls.length > 0) {
                data.attrValue = safeDecls.join('; ');
            } else {
                data.keepAttr = false;
            }
        });
    }

    // Remote images reveal the reader's IP address to the image host. Keep
    // data/blob/same-origin images, but replace http(s) images with a link.
    function blockRemoteMarkdownImages(html) {
        try {
            const template = document.createElement('template');
            template.innerHTML = html;
            template.content.querySelectorAll('img').forEach((img) => {
                const src = img.getAttribute('src') || '';
                if (!/^https?:\/\//i.test(src)) return;
                const link = document.createElement('a');
                link.href = src;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.className = 'remote-image-blocked';
                link.textContent = '[Remote image blocked: ' + src + ']';
                img.replaceWith(link);
            });
            return template.innerHTML;
        } catch (e) {
            return html;
        }
    }

    function sanitizeRenderedMarkdown(parsedHtml, rawFallbackText) {
        if (typeof DOMPurify === 'undefined') {
            // Fail closed: never inject unsanitized HTML when DOMPurify is unavailable
            return `<div style="white-space: pre-wrap; font-family: var(--editor-font); color: var(--text-color);">${escapeHtml(rawFallbackText || '')}</div>`;
        }
        const clean = DOMPurify.sanitize(parsedHtml, {
            ADD_TAGS: ['mark', 'input'],
            ADD_ATTR: ['style', 'class', 'type', 'checked', 'disabled', 'data-poll-id', 'data-opt-idx']
        });
        return blockRemoteMarkdownImages(clean);
    }

    function renderMermaidAndKatex(targetContainer) {
        if (!targetContainer) return;
        const myRenderSeq = ++mermaidRenderSeq;
        targetContainer.dataset.mermaidRenderSeq = String(myRenderSeq);

        // Mermaid is ~3 MB; load it only when a diagram is actually present.
        if (typeof mermaid === 'undefined' && targetContainer.querySelector('pre code.language-mermaid') && !mermaidLoading) {
            mermaidLoading = loadScriptOnce('vendor/mermaid.min.js')
                .then(() => { ensureMermaidInitialized(); mermaidLoading = null; renderMermaidAndKatex(targetContainer); })
                .catch(() => { mermaidLoading = null; });
        }

        if (typeof hljs !== 'undefined') {
            try {
                targetContainer.querySelectorAll('pre code').forEach((block) => {
                    if (!block.classList.contains('language-mermaid')) {
                        try { hljs.highlightElement(block); } catch (e) {}
                    }
                });
            } catch (e) {}
        }

        if (typeof mermaid !== 'undefined') {
            ensureMermaidInitialized();
            try {
                targetContainer.querySelectorAll('pre code.language-mermaid').forEach((block, idx) => {
                    const pre = block.parentElement;
                    const code = block.textContent;
                    const container = document.createElement('div');
                    container.className = 'mermaid';
                    const renderSvgId = `mermaid-svg-${myRenderSeq}-${idx}`;
                    try {
                        mermaid.render(renderSvgId, code).then(res => {
                            if (targetContainer.dataset.mermaidRenderSeq !== String(myRenderSeq) || !container.isConnected) return;
                            const cleanSvg = (typeof DOMPurify !== 'undefined')
                                ? DOMPurify.sanitize(res.svg, { USE_PROFILES: { svg: true, svgFilters: true } })
                                : '';
                            if (cleanSvg) {
                                container.innerHTML = cleanSvg;
                            } else {
                                container.textContent = code;
                            }
                        }).catch(err => {
                            if (container.isConnected) {
                                container.innerHTML = `<span style="color:#ff0055;font-size:0.8rem;font-family:monospace;">[Mermaid Diagram Error: ${escapeHtml(err.message || 'Syntax Error')}]</span>`;
                            }
                            const errEl = document.getElementById('d' + renderSvgId);
                            if (errEl) errEl.remove();
                        });
                    } catch(err) {
                        container.innerText = code;
                        const errEl = document.getElementById('d' + renderSvgId);
                        if (errEl) errEl.remove();
                    }
                    if (pre && pre.parentNode) pre.parentNode.replaceChild(container, pre);
                });
            } catch(e) {}
        }

        if (typeof renderMathInElement !== 'undefined') {
            try {
                renderMathInElement(targetContainer, {
                    delimiters: [
                        { left: '$$', right: '$$', display: true },
                        { left: '$', right: '$', display: false },
                        { left: '\\(', right: '\\)', display: false },
                        { left: '\\[', right: '\\]', display: true }
                    ],
                    throwOnError: false
                });
            } catch(e) {}
        }
    }

    // --- Interactive Markdown Polls Engine ---
    function generatePollId(question, tabId = '') {
        let hash = 0;
        const scope = tabId ? `${tabId}::` : '';
        const str = scope + question.trim().toLowerCase();
        for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) - hash) + str.charCodeAt(i);
            hash |= 0;
        }
        return 'poll_' + Math.abs(hash).toString(36);
    }

    function replaceOutsideCodeBlocks(text, replacerFn) {
        if (!text) return '';
        if (typeof replacerFn !== 'function') return text;
        const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
        for (let i = 0; i < parts.length; i += 2) {
            parts[i] = replacerFn(parts[i]);
        }
        return parts.join('');
    }

    function processPollMarkup(text, tabId = activeTabId) {
        if (!text) return '';
        return replaceOutsideCodeBlocks(text, (segment) => {
            return segment.replace(/\[poll:\s*([^\|\]]+)((?:\|[^\|\]]+)+)\]/g, (match, q, rawOptions) => {
                const question = q.trim();
                const pollId = generatePollId(question, tabId || '');
                // Also fall back to legacy unscoped poll ID if votes already exist there
                const legacyId = generatePollId(question, '');
                const resolvedId = workspacePolls[pollId] ? pollId : (workspacePolls[legacyId] ? legacyId : pollId);
                const options = rawOptions.split('|').map(o => o.trim()).filter(Boolean);
                if (options.length === 0) return match;

                const pollData = workspacePolls[resolvedId] || { options: {} };
                let totalVotes = 0;
                const optionCounts = options.map((opt, idx) => {
                    const voters = (pollData.options && pollData.options[idx]) ? pollData.options[idx] : [];
                    totalVotes += voters.length;
                    return voters.length;
                });

                let optionsHtml = '';
                options.forEach((opt, idx) => {
                    const count = optionCounts[idx];
                    const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
                    const voters = (pollData.options && pollData.options[idx]) ? pollData.options[idx] : [];
                    const hasVoted = voters.includes(myDeviceId);

                    optionsHtml += `<div class="poll-option-row ${hasVoted ? 'voted' : ''}" data-poll-id="${resolvedId}" data-opt-idx="${idx}"><div class="poll-bar-fill" style="width: ${pct}%"></div><div class="poll-option-content"><span class="poll-option-text"><span class="poll-check-icon">✓</span><span>${escapeHtml(opt)}</span></span><span class="poll-stats">${count} (${pct}%)</span></div></div>`;
                });

                return `\n\n<div class="cyber-poll-card" data-poll-id="${resolvedId}"><div class="cyber-poll-header"><span class="cyber-poll-title">📊 ${escapeHtml(question)}</span><span class="cyber-poll-badge">LIVE POLL</span></div><div class="cyber-poll-options">${optionsHtml}</div><div class="cyber-poll-footer"><span>Total: ${totalVotes} ${totalVotes === 1 ? 'vote' : 'votes'}</span><span>Click option to vote / unvote</span></div></div>\n\n`;
            });
        });
    }

    function wirePollListeners(targetContainer = preview) {
        if (!targetContainer) return;
        targetContainer.querySelectorAll('.poll-option-row').forEach(row => {
            row.addEventListener('click', (e) => {
                e.stopPropagation();
                if (isReadOnly || isBurnMode || isDuressUnlocked) {
                    showToast("Read-only mode: voting disabled", 'info');
                    return;
                }
                const pollId = row.getAttribute('data-poll-id');
                const optIdx = parseInt(row.getAttribute('data-opt-idx'), 10);
                if (!pollId || isNaN(optIdx)) return;

                if (!workspacePolls[pollId]) workspacePolls[pollId] = { options: {} };
                if (!workspacePolls[pollId].options) workspacePolls[pollId].options = {};

                const currentVoters = workspacePolls[pollId].options[optIdx] || [];
                const alreadyVotedThis = currentVoters.includes(myDeviceId);

                for (let o in workspacePolls[pollId].options) {
                    workspacePolls[pollId].options[o] = (workspacePolls[pollId].options[o] || []).filter(id => id !== myDeviceId);
                }

                if (!alreadyVotedThis) {
                    if (!workspacePolls[pollId].options[optIdx]) workspacePolls[pollId].options[optIdx] = [];
                    workspacePolls[pollId].options[optIdx].push(myDeviceId);
                    showToast("Vote recorded!", 'success');
                } else {
                    showToast("Vote retracted", 'info');
                }

                isPollsDirty = true;
                broadcastLocalSync({
                    type: 'polls_update',
                    polls: workspacePolls,
                    senderId: myDeviceId
                });
                updatePreview();
                if (multiNoteMode === 2 && multiPanePreviews.pane2) {
                    updateMultiPanePreview(2);
                }
                saveWorkspace();
            });
        });
    }

    function updateViewVisibility() {
        if (!editor || !preview) return;
        const activeTab = activeTabId ? tabsData[activeTabId] : null;
        const isLockedSecret = !!(activeTab && activeTab.is_secret && !activeTab.secret_pass);
        const isDrawTab = !!(activeTab && activeTab.name && activeTab.name.endsWith('.draw'));

        if (isLockedSecret) {
            editor.classList.add('hidden');
            editor.style.display = 'none';
            preview.classList.add('hidden');
            preview.style.display = 'none';
            if (canvasContainer) canvasContainer.classList.add('hidden');
            if (editorMirror) editorMirror.style.display = 'none';
            if (typeof scheduleFocusDimmingUpdate === 'function') scheduleFocusDimmingUpdate();
            return;
        }

        if (canvasContainer) {
            canvasContainer.classList.toggle('hidden', !isDrawTab);
        }

        if (isDrawTab) {
            editor.classList.add('hidden');
            editor.style.display = 'none';
            preview.classList.add('hidden');
            preview.style.display = 'none';
            if (editorMirror) editorMirror.style.display = 'none';
            if (typeof scheduleFocusDimmingUpdate === 'function') scheduleFocusDimmingUpdate();
            return;
        }

        if (isSplitMode) {
            document.body.classList.add('split-mode');
            editor.classList.remove('hidden');
            editor.style.display = '';
            preview.classList.remove('hidden');
            preview.style.display = 'block';
            if (editorMirror) editorMirror.style.display = '';
            updatePreview();
        } else if (isMarkdown) {
            document.body.classList.remove('split-mode');
            editor.classList.add('hidden');
            editor.style.display = 'none';
            preview.classList.remove('hidden');
            preview.style.display = 'block';
            if (editorMirror) editorMirror.style.display = 'none';
            updatePreview();
        } else {
            document.body.classList.remove('split-mode');
            editor.classList.remove('hidden');
            editor.style.display = '';
            preview.classList.add('hidden');
            preview.style.display = 'none';
            if (editorMirror) editorMirror.style.display = '';
        }
        if (typeof scheduleFocusDimmingUpdate === 'function') scheduleFocusDimmingUpdate();
    }

    function updatePreview() {
        if (!isMarkdown && !isSplitMode) return;
        if (!preview || !editor) return;
        const activeTab = activeTabId ? tabsData[activeTabId] : null;
        if (activeTab && activeTab.is_secret && !activeTab.secret_pass) return;
        
        const rawContent = (glitchInterval ? currentGlitchOriginal : editor.value) || '';

        if (typeof marked === 'undefined') {
            preview.innerHTML = `<div style="white-space: pre-wrap; font-family: var(--editor-font); color: var(--text-color);">${escapeHtml(rawContent)}</div>`;
            return;
        }

        try {
            // 1. Apply ==highlight== BEFORE poll HTML injection so `==` inside poll options never corrupts poll DOM
            let processedContent = replaceOutsideCodeBlocks(rawContent, (segment) => {
                return segment.replace(/==(\S(?:[^=\n\r]*?\S)?)==/g, '<mark class="hl-yellow">$1</mark>');
            });
            processedContent = typeof processPollMarkup === 'function' ? processPollMarkup(processedContent, activeTabId) : processedContent;

            // 2. Render Markdown & sanitize strictly (fail closed if DOMPurify unavailable)
            let parsed = '';
            if (typeof marked.parse === 'function') {
                parsed = marked.parse(processedContent);
            } else if (typeof marked === 'function') {
                parsed = marked(processedContent);
            }

            const html = sanitizeRenderedMarkdown(parsed, rawContent);
            preview.innerHTML = html || '<p style="color: var(--text-muted); font-style: italic;">(Empty note)</p>';
        } catch (err) {
            console.error("Markdown rendering error:", err);
            preview.innerHTML = `<div style="white-space: pre-wrap; font-family: var(--editor-font); color: var(--text-color);">${escapeHtml(rawContent)}</div>`;
        }
        
        // 3, 4, 5. Apply Highlight.js, Mermaid (strict + sanitized), and KaTeX
        renderMermaidAndKatex(preview);
        wireWikiLinks(preview);

        // 6. Wire interactive task list checkboxes (scoped strictly to list item checkboxes rendered by GFM)
        try {
            preview.querySelectorAll('li input[type="checkbox"]').forEach((checkbox, idx) => {
                if (!isReadOnly && !isBurnMode && !isDuressUnlocked) {
                    checkbox.removeAttribute('disabled');
                    checkbox.addEventListener('change', (e) => {
                        toggleTaskInEditor(idx, e.target.checked);
                    });
                }
            });
        } catch (e) {}

        // 7. Wire interactive poll click listeners
        if (typeof wirePollListeners === 'function') {
            try { wirePollListeners(preview); } catch (e) {}
        }
    }

    function toggleTaskInEditor(taskIndex, isChecked) {
        if (!editor || isReadOnly || isBurnMode || isDuressUnlocked || editor.readOnly) return;
        if (glitchInterval) stopCipherGlitchAnimation();
        const lines = editor.value.split('\n');
        let currentTask = 0;
        let fenceMarker = null;
        const taskRegex = /^(\s*(?:>\s*)*(?:[-*+]|\d+\.)\s+\[)[ xX](\](?:\s|$))/;
        for (let i = 0; i < lines.length; i++) {
            const fenceMatch = lines[i].match(/^\s*(`{3,}|~{3,})/);
            if (fenceMatch) {
                const markerChar = fenceMatch[1][0];
                const markerLen = fenceMatch[1].length;
                const rest = lines[i].slice(fenceMatch[0].length);
                if (!fenceMarker && markerChar === '`' && rest.includes(fenceMatch[1])) continue;
                if (!fenceMarker) fenceMarker = { char: markerChar, len: markerLen };
                else if (fenceMarker.char === markerChar && markerLen >= fenceMarker.len && /^\s*$/.test(rest)) fenceMarker = null;
                continue;
            }
            if (fenceMarker) continue;
            if (taskRegex.test(lines[i])) {
                if (currentTask === taskIndex) {
                    lines[i] = lines[i].replace(taskRegex, `$1${isChecked ? 'x' : ' '}$2`);
                    break;
                }
                currentTask++;
            }
        }
        editor.value = lines.join('\n');
        if (tabsData[activeTabId]) tabsData[activeTabId].content = editor.value;
        tabsContentDirty = true;
        dirtyTabIds.add(activeTabId);
        if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor) {
            if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
            if (multiPane2Editor.value !== editor.value) {
                multiPane2Editor.value = editor.value;
                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
            }
        }
        broadcastLocalSync({
            type: 'tab_content',
            tid: activeTabId,
            content: editor.value,
            senderId: myDeviceId
        });
        updateHUD();
        updatePreview();
        saveWorkspace();
    }

    // --- Profile & Presence Header Helpers ---
    let pendingAvatarUrl = myAvatarUrl;

    function isSafeImageAvatar(val) {
        if (!val || typeof val !== 'string') return false;
        if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(val) && val.length <= 68000) return true;
        if (/^blob:/i.test(val) && val.length <= 512) return true;
        // Remote avatar URLs are intentionally blocked. Loading one would send
        // this device's IP address to a third-party host on every render.
        return false;
    }

    function renderAvatarIntoElement(el, avatarVal) {
        if (!el) return;
        el.textContent = '';
        if (isSafeImageAvatar(avatarVal)) {
            const img = document.createElement('img');
            img.src = avatarVal;
            img.alt = 'Avatar';
            img.referrerPolicy = 'no-referrer';
            img.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:50%;display:block;';
            img.addEventListener('error', () => {
                if (img.parentNode) img.parentNode.textContent = '👤';
            });
            el.appendChild(img);
        } else if (avatarVal && typeof avatarVal === 'string' && avatarVal.length <= 8 && !/^javascript:/i.test(avatarVal)) {
            el.textContent = avatarVal;
        } else {
            el.textContent = '👤';
        }
    }

    function updateProfileUI(previewOnly = false) {
        if (!previewOnly) {
            if (profileNameDisplay) profileNameDisplay.innerText = `${myUsername} (You)`;
            renderAvatarIntoElement(profileAvatarDisplay, myAvatarUrl);
        }
        const previewAvatar = previewOnly ? pendingAvatarUrl : myAvatarUrl;
        const previewName = previewOnly && profileNameInput ? (profileNameInput.value.trim() || myUsername) : myUsername;
        if (profilePreviewName) profilePreviewName.innerText = previewName;
        renderAvatarIntoElement(profilePreviewAvatar, previewAvatar);
    }

    // --- Avatar Photo Upload & Processing ---
    function processAvatarImageFile(file) {
        if (!file || !file.type.startsWith('image/')) {
            showToast("Please select a valid image file", 'error');
            return;
        }
        const reader = new FileReader();
        reader.onerror = () => showToast("Failed to read image file", 'error');
        reader.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                // Resize and crop to 160x160 square (object-fit: cover)
                const canvas = document.createElement('canvas');
                const size = 160;
                canvas.width = size;
                canvas.height = size;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#0b0f19';
                ctx.fillRect(0, 0, size, size);
                
                const minDim = Math.min(img.width, img.height);
                const sx = (img.width - minDim) / 2;
                const sy = (img.height - minDim) / 2;
                ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
                
                pendingAvatarUrl = canvas.toDataURL('image/jpeg', 0.85);
                if (profileAvatarInput) profileAvatarInput.value = '';
                updateProfileUI(true);
                if (profileAvatarClearBtn) profileAvatarClearBtn.classList.remove('hidden');
                showToast("Photo selected! Click 'Save Profile' to apply.", 'success');
            };
            img.onerror = () => {
                showToast("Failed to load image file", 'error');
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(file);
    }

    if (profileAvatarFileInput) {
        profileAvatarFileInput.addEventListener('change', (e) => {
            if (e.target.files && e.target.files.length > 0) {
                processAvatarImageFile(e.target.files[0]);
                e.target.value = '';
            }
        });
    }

    if (profilePreviewAvatar) {
        profilePreviewAvatar.addEventListener('click', () => {
            if (profileAvatarFileInput) profileAvatarFileInput.click();
        });
    }

    if (profileAvatarClearBtn) {
        profileAvatarClearBtn.addEventListener('click', () => {
            pendingAvatarUrl = '';
            if (profileAvatarInput) profileAvatarInput.value = '';
            if (profileAvatarFileInput) profileAvatarFileInput.value = '';
            updateProfileUI(true);
            profileAvatarClearBtn.classList.add('hidden');
            showToast("Avatar cleared — click 'Save Profile' to apply.", 'info');
        });
    }

    // Allow drag-and-drop avatar onto profile modal or avatar preview
    if (profileModal) {
        profileModal.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        profileModal.addEventListener('drop', (e) => {
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                const file = e.dataTransfer.files[0];
                if (file.type && file.type.startsWith('image/')) {
                    e.preventDefault();
                    e.stopPropagation();
                    processAvatarImageFile(file);
                }
            }
        });
    }

    // Document Insert Image Button (File menu)
    if (insertImageBtn && noteImageFileInput) {
        insertImageBtn.addEventListener('click', () => noteImageFileInput.click());
        noteImageFileInput.addEventListener('change', (e) => {
            if (e.target.files && e.target.files.length > 0) {
                handleImageFile(e.target.files[0]);
                noteImageFileInput.value = '';
            }
        });
    }

    avatarPresetBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const emoji = btn.getAttribute('data-avatar');
            if (profileAvatarInput) profileAvatarInput.value = '';
            pendingAvatarUrl = emoji;
            updateProfileUI(true);
            if (profileAvatarClearBtn) profileAvatarClearBtn.classList.remove('hidden');
        });
    });

    if (profilePillBtn) {
        profilePillBtn.addEventListener('click', () => {
            pendingAvatarUrl = myAvatarUrl;
            if (profileNameInput) profileNameInput.value = myUsername !== 'Anon' ? myUsername : '';
            if (profileAvatarInput) {
                profileAvatarInput.value = (myAvatarUrl && /^https?:\/\//i.test(myAvatarUrl)) ? myAvatarUrl : '';
            }
            updateProfileUI(true);
            if (profileAvatarClearBtn) {
                profileAvatarClearBtn.classList.toggle('hidden', !pendingAvatarUrl);
            }
            if (profileModal) profileModal.classList.remove('hidden');
            if (profileNameInput) profileNameInput.focus();
        });
    }

    if (nameBtn) {
        nameBtn.addEventListener('click', () => {
            if (profilePillBtn) profilePillBtn.click();
        });
    }

    if (saveProfileBtn) {
        saveProfileBtn.addEventListener('click', async () => {
            const newName = profileNameInput ? profileNameInput.value.trim() || 'Anon' : 'Anon';
            myUsername = newName.substring(0, 15);
            
            const inputVal = profileAvatarInput ? profileAvatarInput.value.trim() : '';
            if (inputVal) {
                if (!/^https:\/\//i.test(inputVal)) {
                    showToast("Avatar link must start with https://", 'error');
                    return;
                }
                myAvatarUrl = inputVal;
            } else {
                myAvatarUrl = pendingAvatarUrl || '';
            }
            pendingAvatarUrl = myAvatarUrl;
            
            safeStorageSet('quickpad_username', myUsername);
            safeStorageSet('quickpad_avatar', myAvatarUrl);
            
            updateProfileUI(false);
            if (profileModal) profileModal.classList.add('hidden');
            if (!myPrivateKey) await initCrypto();
            if (typeof syncMyCursor === 'function') syncMyCursor(true);
            if (typeof updatePresenceUI === 'function') updatePresenceUI();
            showToast("Profile updated successfully", 'success');
        });
    }

    // Firestore learns a one-way document id, never the edit key that decrypts
    // the payloads. The key stays in the URL fragment on the client.
    // Scope these write-only credentials separately from every content key.
    function writeCredential(scope, prefix, secret, extra = '') {
        if (!secret || !prefix || typeof CryptoJS === 'undefined') throw new Error('Missing write credential');
        return CryptoJS.SHA256(JSON.stringify(['quickpad-write-v2',scope,prefix,secret,extra])).toString();
    }
    function commitment(secret) {
        return CryptoJS.SHA256(secret).toString();
    }
    function deriveLiveDocId(prefix, key) {
        if (!prefix || !key || typeof CryptoJS === 'undefined') return '';
        if (/^QP2[A-Za-z0-9]{12}$/.test(prefix)) {
            return prefix + '_' + commitment(writeCredential('live',prefix,key));
        }
        return prefix + '_' + CryptoJS.SHA256('qp_live_doc|' + prefix + '|' + key).toString().substring(0,40);
    }
    function deriveViewDocId(prefix, key) {
        if (!prefix || !key || !urlKey || typeof CryptoJS === 'undefined') return '';
        return prefix + '_view_' + commitment(writeCredential('snapshot',prefix,urlKey,key));
    }
    function addReceipt(writer, id, secret) {
        if (!id || !secret) throw new Error('Write authorization unavailable');
        writer.set(db.collection('qp_receipts').doc(id), {witness:secret + ':' + generateCryptoRandom(24)});
    }
    function authorizeEdit(writer, prefix = currentToken, key = urlKey) {
        if (isReadOnly || isDuressUnlocked || isBurnMode || !key || prefix.startsWith('local.')) throw new Error('Not an editable cloud workspace');
        addReceipt(writer,deriveLiveDocId(prefix,key),writeCredential('live',prefix,key));
    }
    function snapshotDeadline(expiry, workspaceExpiry) {
        if (!workspaceExpiry) return expiry || null;
        return Math.min(expiry || Infinity, Number(workspaceExpiry));
    }
    function writeView(writer, ref, key, view) {
        const id = deriveViewDocId(currentToken,key);
        if (!id || ref.id !== id || isReadOnly || isDuressUnlocked) throw new Error('Snapshot identity changed');
        addReceipt(writer,id,writeCredential('snapshot',currentToken,urlKey,key));
        writer.set(ref,{view});
    }
    async function eraseView(key) {
        const batch = db.batch();
        const ref = db.collection('workspaces').doc(deriveViewDocId(currentToken,key));
        writeView(batch,ref,key,null);
        await batch.commit();
    }
    function liveWriter() {
        async function commit(method,args) {
            const batch = db.batch();
            authorizeEdit(batch);
            batch[method](liveWorkspaceRef(),...args);
            return batch.commit();
        }
        return {set:(...args)=>commit('set',args),update:(...args)=>commit('update',args)};
    }

    function liveWorkspaceRef() {
        if (!db || !liveDocId) return null;
        return db.collection('workspaces').doc(liveDocId);
    }

    function viewSnapshotRef() {
        if (!db || !currentToken || !viewKey) return null;
        const id = deriveViewDocId(currentToken, viewKey);
        if (!id) return null;
        return db.collection('workspaces').doc(id);
    }

    function buildViewPayload() {
        const tabs = {};
        for (const tid of tabOrder) {
            const tab = tabsData[tid];
            if (!tab) continue;
            if (tab.is_secret) {
                let blob = tab.encrypted_blob || '';
                if (!blob && isSecretEnvelope(tab.content)) blob = tab.content;
                tabs[tid] = {
                    name: tab.name,
                    content: '',
                    encrypted_blob: blob,
                    is_encrypted: !!tab.is_encrypted,
                    is_secret: true,
                    lock_epoch: Number(tab.lock_epoch) || 0,
                    pinned: !!tab.pinned,
                    color: tab.color || ''
                };
            } else {
                tabs[tid] = {
                    name: tab.name,
                    content: tab.content || '',
                    is_encrypted: !!tab.is_encrypted,
                    is_secret: false,
                    pinned: !!tab.pinned,
                    color: tab.color || ''
                };
            }
        }
        return { tabs, tab_order: [...tabOrder], updated_at: Date.now() };
    }

    // Check the live sharing record and write the snapshot in one transaction.
    // A disconnected editor must not republish a rotated key or stale expiry.
    async function publishViewSnapshot() {
        if (isReadOnly || isBurnMode || isDuressUnlocked || !viewKey || !QP || viewLinkRotating) return false;
        const ref = viewSnapshotRef(), live = liveWorkspaceRef();
        if (!ref || !live) return false;
        const key = viewKey, generation = viewLinkGeneration;
        const expiry = viewExpiresAt || null, changeExpiry = viewExpiryLocalPending;
        const current = () => !isBurnMode && !isDuressUnlocked && !viewLinkRotating &&
            generation === viewLinkGeneration && key === viewKey && expiry === (viewExpiresAt || null);
        try {
            captureActiveEditorState();
            const snapshot = buildViewPayload();
            const payload = QP.sealFast(JSON.stringify(snapshot), key, 'view');
            if (!payload) return false;
            const saved = await awaitCloudWrite(db.runTransaction(async tx => {
                const snap = await tx.get(live);
                const data = snap.exists && snap.data();
                if (!current() || !data || data.burned || !data.view_key ||
                    openWorkspaceContent(data.view_key) !== key) return false;
                if (snapshot.tab_order.some(tid => !snapshot.tabs[tid]?.is_secret && (
                    tabsData[tid]?.is_secret || !tabsData[tid] || data.tabs?.[tid]?.is_secret ||
                    Object.hasOwn(data.locked_tabs || {}, tid)))) return false;
                if (changeExpiry) { authorizeEdit(tx); tx.update(live, {view_expires_at: expiry}); }
                else if ((Number(data.view_expires_at) || null) !== expiry) return false;
                const deadline = snapshotDeadline(expiry,data.expires_at);
                const view = deadline && deadline <= Date.now() ? null :
                    {payload, updated_at: Date.now(), expires_at: deadline};
                writeView(tx,ref,key,view);
                return true;
            }), CLOUD_WRITE_TIMEOUT_MS);
            if (!saved || !current()) return false;
            viewExpiryLocalPending = false;
            return true;
        } catch { return false; }
    }

    async function ensureViewKey() {
        if (isReadOnly) return null;
        if (viewKey) return viewKey;
        const liveRef = liveWorkspaceRef();
        if (!liveRef || !QP) return null;
        // Concurrent share dialogs must agree on one key. Never overwrite a
        // stored key after a failed read or an unsuccessful decryption.
        const workspace = liveDocId;
        try {
            const key = await db.runTransaction(async tx => {
                const snap = await tx.get(liveRef);
                if (workspace !== liveDocId) return null;
                const stored = snap.exists && snap.data()?.view_key;
                if (stored) return typeof stored === 'string' ? openWorkspaceContent(stored) : null;
                const candidate = generateCryptoRandom(32);
                const sealed = sealWorkspaceContent(candidate);
                if (!sealed) return null;
                authorizeEdit(tx);
                tx.set(liveRef, { view_key: sealed }, { merge: true });
                return candidate;
            });
            if (!key || workspace !== liveDocId) return null;
            viewKey = key;
            return key;
        } catch (e) {
            return null;
        }
    }

    // --- View link expiry, single-note view links and per-note burn timers ---
    function expirySelectValueFor(expiresAt) {
        const at = Number(expiresAt) || 0;
        if (!at || at <= Date.now()) return '0';
        const remainingSec = Math.max(1, Math.round((at - Date.now()) / 1000));
        const presets = [3600, 86400, 604800, 2592000];
        let best = '0';
        let bestDiff = Infinity;
        for (const p of presets) {
            const diff = Math.abs(Math.log(remainingSec / p));
            if (diff < bestDiff) { bestDiff = diff; best = String(p); }
        }
        return bestDiff < Math.log(1.5) ? best : '0';
    }

    function expiryMsFromSelect(value) {
        const secs = parseInt(value, 10) || 0;
        if (secs <= 0) return null;
        return Date.now() + secs * 1000;
    }

    function setExpirySelectValue(select, expiresAt) {
        if (!select) return;
        const hasExpiry = !!(expiresAt && Number(expiresAt) > 0);
        const value = expirySelectValueFor(expiresAt);
        // An expiry that does not match a preset must not look like "Never".
        const needsCustom = hasExpiry && value === '0';
        let custom = select.querySelector('option[value="custom"]');
        if (needsCustom && !custom) {
            custom = document.createElement('option');
            custom.value = 'custom';
            select.appendChild(custom);
        }
        if (custom) {
            if (needsCustom) {
                const at = Number(expiresAt);
                custom.textContent = at > Date.now()
                    ? 'Keep current expiry (' + new Date(at).toLocaleString() + ')'
                    : 'Expired — pick a new expiry';
            } else {
                custom.remove();
            }
        }
        select.value = needsCustom ? 'custom' : value;
    }

    function syncShareExpirySelectFromState() {
        setExpirySelectValue(shareViewExpiry, viewExpiresAt);
        if (shareRevokeBtn) shareRevokeBtn.disabled = isReadOnly || isBurnMode || isDuressUnlocked || viewLinkRotating;
        if (shareExpiryHint) {
            if (viewExpiresAt && viewExpiresAt > Date.now()) {
                shareExpiryHint.textContent = 'This view link expires ' + new Date(viewExpiresAt).toLocaleString() + '. Revoke to clear the old link and create a new key.';
            } else if (viewExpiresAt) {
                shareExpiryHint.textContent = 'The view link expiry has passed. Choose a new expiry or revoke and create a new link.';
            } else {
                shareExpiryHint.textContent = 'Set an expiry to limit how long this view link works. Revoking clears the current snapshot for everyone and makes a fresh link.';
            }
        }
    }

    async function revokeWorkspaceViewLink() {
        if (isReadOnly || isBurnMode || isDuressUnlocked || viewLinkRotating) return false;
        const oldKey = viewKey;
        // Stop any publish that started with the old key from landing later,
        // including a background save during the key rotation.
        viewLinkGeneration += 1;
        viewLinkRotating = true;
        try {
            const liveRef = liveWorkspaceRef();
            const oldRef = viewSnapshotRef();
            if (!liveRef || !QP || !oldKey || !oldRef) return false;
            const newKey = generateCryptoRandom(32);
            const sealed = sealWorkspaceContent(newKey);
            if (!sealed) return false;
            try {
                const rotated = await awaitCloudWrite(db.runTransaction(async tx => {
                    const snap = await tx.get(liveRef);
                    const data = snap.exists && snap.data();
                    if (!data || data.burned || !data.view_key || openWorkspaceContent(data.view_key) !== oldKey ||
                        isDuressUnlocked || isBurnMode || viewKey !== oldKey) return false;
                    authorizeEdit(tx);
                    writeView(tx,oldRef,oldKey,null);
                    tx.update(liveRef, {view_key:sealed, view_expires_at:null});
                    return true;
                }), CLOUD_WRITE_TIMEOUT_MS);
                if (!rotated) return false;
            } catch (e) {
                return false;
            }
            viewKey = newKey;
            viewExpiresAt = null;
            viewExpiryLocalPending = false;
            showToast('Old view link revoked. Creating a new view link…', 'success');
            return true;
        } finally {
            viewLinkRotating = false;
            syncShareExpirySelectFromState();
        }
    }

    function noteViewLinkUrl(tid) {
        const info = noteViews[tid];
        if (!info || !info.key || !currentToken) return '';
        const docId = deriveViewDocId(currentToken, info.key);
        if (!docId) return '';
        return `${getAppBaseUrl()}?view=${encodeURIComponent(docId)}#${encodeURIComponent(info.key)}`;
    }

    function changeNoteLink(map, id, expected, replacement) {
        // A transaction can retry against a newer edit from another browser.
        if (Object.hasOwn(map,id)) {
            if (!expected) return false;
            try {
                if (JSON.parse(openWorkspaceContent(map[id]))?.key !== expected) return false;
            } catch { return false; }
        } else if (expected && replacement) return false;
        if (replacement) map[id] = replacement;
        else delete map[id];
        return true;
    }

    async function commitNoteView(tid, info, operation, expectedKey) {
        const live = liveWorkspaceRef();
        if (!live || !info?.key || !QP || isReadOnly || isBurnMode || isDuressUnlocked) return false;
        const id = deriveViewDocId(currentToken, info.key);
        if (!id) return false;
        const ref = db.collection('workspaces').doc(id);
        const generation = noteViewGenerations[tid] || 0;
        const revoke = operation === 'revoke', configure = operation === 'configure';
        if (!revoke && noteViewCleanupInFlight.has(tid)) return false;
        if (configure || revoke) noteViewsPending++;
        try {
            const expiry = info.expiresAt || null;
            const sealed = configure ? sealWorkspaceContent(JSON.stringify({key:info.key, expires_at:expiry})) : null;
            if (configure && !sealed) return false;
            if (!revoke && tid === activeTabId) captureActiveEditorState();
            return await awaitCloudWrite(db.runTransaction(async tx => {
                const snap = await tx.get(live);
                const data = snap.exists ? snap.data() : null;
                if (!data || data.burned || isReadOnly || isBurnMode || isDuressUnlocked ||
                    generation !== (noteViewGenerations[tid] || 0)) return false;
                const links = {...data.note_views};
                if (configure || revoke) {
                    if (!changeNoteLink(links,tid,expectedKey,sealed)) return false;
                } else {
                    if (!links[tid]) return false;
                    const stored = JSON.parse(openWorkspaceContent(links[tid]));
                    if (stored?.key !== info.key || (Number(stored.expires_at) || null) !== expiry) return false;
                }
                let view = null;
                const deadline = snapshotDeadline(expiry,data.expires_at);
                if (!revoke && (!deadline || deadline > Date.now())) {
                    const tab = tabsData[tid];
                    if (!tab || tab.is_secret || data.tabs?.[tid]?.is_secret || Object.hasOwn(data.locked_tabs || {}, tid)) return false;
                    const record = {name:tab.name || 'note.txt', content:tab.content || '',
                        is_encrypted:!!tab.is_encrypted, is_secret:false, pinned:!!tab.pinned, color:tab.color || ''};
                    const body = {tabs:{[tid]:record},tab_order:[tid],updated_at:Date.now()};
                    const payload = QP.sealFast(JSON.stringify(body),info.key,'view');
                    if (!payload) return false;
                    view = {payload,updated_at:Date.now(),expires_at:deadline};
                }
                if (configure || revoke) { authorizeEdit(tx); tx.update(live,{note_views:links}); }
                writeView(tx,ref,info.key,view);
                return true;
            }), CLOUD_WRITE_TIMEOUT_MS);
        } catch { return false; }
        finally { if (configure || revoke) noteViewsPending--; }
    }

    async function publishNoteViewSnapshots() {
        for (const tid of Object.keys(noteViews)) {
            const info = noteViews[tid];
            if (!info || !tabsData[tid]) continue;
            await commitNoteView(tid, info, 'refresh');
        }
    }

    async function createOrUpdateNoteViewLink(tid) {
        if (isReadOnly || isBurnMode || isDuressUnlocked || !QP) return null;
        const tab = tabsData[tid];
        if (!tab) return null;
        if (tab.is_secret) {
            showToast('Locked or secret notes cannot be shared as a view link.', 'warning');
            return null;
        }
        if (noteViewExpiresAt && noteViewExpiresAt <= Date.now()) {
            showToast('This link has expired. Choose a new expiry first.', 'warning');
            return null;
        }
        const existing = noteViews[tid];
        const key = existing ? existing.key : generateCryptoRandom(32);
        // Keep a past expiry as past: an update never revives an expired link.
        const expiresAt = noteViewExpiresAt || null;
        const saved = await commitNoteView(tid, {key, expiresAt}, 'configure', existing?.key);
        if (!saved) {
            showToast('Could not confirm publication. Check your connection and reopen sharing.', 'error');
            return null;
        }
        noteViewGenerations[tid] = (noteViewGenerations[tid] || 0) + 1;
        noteViews[tid] = {key, expiresAt};
        if (noteShareModalTid === tid) renderNoteShareModal();
        scheduleNotesHomeRender();
        if (noteMetaPopoverTabId === tid) renderNoteMetaPopover();
        showToast(existing ? 'Note view link updated.' : 'Note view link created.', 'success');
        return noteViews[tid];
    }

    async function removeNoteViewLink(tid, options = {}) {
        const info = noteViews[tid];
        if (!info) return true;
        if (noteViewCleanupInFlight.has(tid)) return false;
        noteViewCleanupInFlight.add(tid);
        noteViewGenerations[tid] = (noteViewGenerations[tid] || 0) + 1;
        try {
            if (!await commitNoteView(tid, info, 'revoke', info.key)) {
                if (!options.silent) showToast('Could not confirm link removal. Reconnect and retry.', 'warning');
                return false;
            }
            if (noteViews[tid] && noteViews[tid].key === info.key) delete noteViews[tid];
            if (noteShareModalTid === tid) renderNoteShareModal();
            if (noteMetaPopoverTabId === tid) renderNoteMetaPopover();
            scheduleNotesHomeRender();
            if (!options.silent) showToast('Note view link revoked. The old link no longer shows this note.', 'info');
            return true;
        } finally {
            noteViewCleanupInFlight.delete(tid);
        }
    }

    function openNoteShareModal(tid) {
        if (isPrivateWorkspace()) {
            showPrivateSyncOptions(tid);
            return;
        }
        if (!noteShareModal || !tabsData[tid]) return;
        noteShareModalTid = tid;
        const existing = noteViews[tid];
        noteViewExpiresAt = existing && existing.expiresAt ? existing.expiresAt : null;
        renderNoteShareModal();
        noteShareModal.classList.remove('hidden');
    }

    function closeNoteShareModal() {
        if (noteShareModal) noteShareModal.classList.add('hidden');
        noteShareModalTid = null;
    }

    function renderNoteShareModal() {
        if (!noteShareModal || !noteShareModalTid) return;
        const tid = noteShareModalTid;
        const tab = tabsData[tid];
        if (!tab) { closeNoteShareModal(); return; }
        const title = noteDisplayTitle(tab);
        if (noteShareTitle) noteShareTitle.textContent = 'Share "' + title + '"';
        const info = noteViews[tid];
        const url = info ? noteViewLinkUrl(tid) : '';
        if (shareNoteLink) {
            shareNoteLink.value = url;
            shareNoteLink.placeholder = info ? 'Preparing link…' : 'No link yet. Create one below.';
        }
        if (copyNoteLink) copyNoteLink.disabled = !url;
        const canMutate = !isReadOnly && !isBurnMode && !isDuressUnlocked;
        if (shareNoteCreate) {
            shareNoteCreate.disabled = !canMutate || !!tab.is_secret;
            shareNoteCreate.textContent = info ? '🔗 Update link' : '🔗 Create link';
        }
        if (shareNoteRevoke) shareNoteRevoke.disabled = !info || !canMutate;
        if (shareNoteStatus) {
            if (tab.is_secret) {
                shareNoteStatus.textContent = 'Locked or secret notes cannot be shared as a view link.';
            } else if (info) {
                const expired = info.expiresAt && Date.now() > info.expiresAt;
                if (expired) shareNoteStatus.textContent = 'This link has expired. Pick an expiry and update, or revoke it.';
                else if (info.expiresAt) shareNoteStatus.textContent = 'Link expires ' + new Date(info.expiresAt).toLocaleString() + ' (' + QPSync.formatTimeLeft(info.expiresAt - Date.now()) + ' left).';
                else shareNoteStatus.textContent = 'Link is active. It shows only this note.';
            } else {
                shareNoteStatus.textContent = 'No active link for this note.';
            }
        }
        if (shareNoteExpiry) {
            const target = info && info.expiresAt ? info.expiresAt : noteViewExpiresAt;
            setExpirySelectValue(shareNoteExpiry, target);
        }
    }

    function startNoteBurnTicker() {
        if (noteBurnTicker) return;
        noteBurnTicker = setInterval(() => {
            if (isReadOnly || isBurnMode || isDuressUnlocked) return;
            const now = Date.now();
            const dueTids = Object.keys(noteBurnAt).filter(tid => Number(noteBurnAt[tid]) > 0 && now >= Number(noteBurnAt[tid]) && tabsData[tid]);
            for (const tid of dueTids) {
                autoBurnNoteTab(tid).catch(() => {});
            }
            for (const vtid of Object.keys(noteViews)) {
                const info = noteViews[vtid];
                if (info && info.expiresAt && now >= Number(info.expiresAt)) {
                    removeNoteViewLink(vtid, { clearDoc: true, silent: true }).catch(() => {});
                }
            }
            refreshNotesHomeBurnChips();
            if (noteMetaPopoverTabId && nmpBurnText) {
                const at = Number(noteBurnAt[noteMetaPopoverTabId]) || 0;
                nmpBurnText.textContent = !at ? 'Set burn timer'
                    : (at <= Date.now() ? 'Burn timer expired' : 'Burns in ' + QPSync.formatTimeLeft(at - Date.now()));
            }
        }, 1000);
    }

    async function autoBurnNoteTab(tid) {
        qpEditorHistory.delete(tid);
        if (isReadOnly || isBurnMode || isDuressUnlocked) return;
        const tab = tabsData[tid];
        if (!tab) return;
        if (explorer.open) explorer.close();
        renderDesk([],false);
        const name = noteDisplayTitle(tab);
        const wasNotesHomeOpen = notesHomeOpen;
        clearTabRemoteActivity(tid);
        deletedTabIds.add(tid);
        delete tabsData[tid];
        dirtyTabIds.add(tid);
        metadataDirtyTabIds.delete(tid);
        if (noteBurnAt[tid] !== undefined) {
            delete noteBurnAt[tid];
            noteBurnDirty = true;
        }
        if (noteViews[tid]) removeNoteViewLink(tid, { clearDoc: true, silent: true }).catch(() => {});
        isTabOrderDirty = true;
        tabOrder = tabOrder.filter(id => id !== tid);
        ensureTabOrder();
        tabsContentDirty = true;
        if (tid === activeTabId) {
            activeTabId = tabOrder[0] || null;
            if (!activeTabId) {
                activeTabId = generateToken();
                tabsData[activeTabId] = { name: 'main.txt', content: '', is_encrypted: false };
                tabOrder = [activeTabId];
                dirtyTabIds.add(activeTabId);
            }
            switchTab(activeTabId, true);
        }
        updateMultiPaneSelectors();
        broadcastLocalSync({
            type: 'tabs_structure',
            tabs: tabsData,
            tab_order: tabOrder,
            senderId: myDeviceId
        });
        saveWorkspace();
        showToast(`🔥 Note "${name}" burned on its timer.`, 'info', 5000);
        if (wasNotesHomeOpen) setNotesHome(true);
        else scheduleNotesHomeRender();
    }

    async function promptNoteBurnTimer(tid) {
        if (isReadOnly || isBurnMode || isDuressUnlocked) return;
        if (isPrivateWorkspace()) {
            showToast('Timed burn is available for synced notes only.', 'info');
            return;
        }
        const tab = tabsData[tid];
        if (!tab) return;
        const current = Number(noteBurnAt[tid]) || 0;
        const currentMinutes = current > Date.now() ? Math.max(1, Math.round((current - Date.now()) / 60000)) : 0;
        const answer = await showCustomPrompt(
            'Note Burn Timer',
            `"${noteDisplayTitle(tab)}" will be removed when a connected Quick-Pad tab next checks its timer. Enter minutes (1–43200), or 0 to turn it off. Copies and backups may remain.`,
            currentMinutes ? String(currentMinutes) : '60'
        );
        if (answer === null) return;
        const trimmed = String(answer).trim();
        if (!/^\d+$/.test(trimmed)) {
            showToast('Enter a whole number of minutes (0 removes the timer).', 'error');
            return;
        }
        const mins = parseInt(trimmed, 10);
        if (mins > 43200) {
            showToast('Maximum burn timer is 43,200 minutes (30 days).', 'warning');
            return;
        }
        if (mins === 0) {
            if (noteBurnAt[tid] !== undefined) {
                delete noteBurnAt[tid];
                noteBurnDirty = true;
                scheduleWorkspaceSave();
            }
            showToast('Burn timer removed.', 'info');
        } else {
            noteBurnAt[tid] = Date.now() + mins * 60000;
            noteBurnDirty = true;
            startNoteBurnTicker();
            scheduleWorkspaceSave();
            showToast(`🔥 Note "${noteDisplayTitle(tab)}" will burn in ${QPSync.formatTimeLeft(mins * 60000)}.`, 'info', 4000);
        }
        scheduleNotesHomeRender();
        if (noteMetaPopoverTabId === tid) renderNoteMetaPopover();
    }

    function applyCloudNoteBurnMap(data) {
        const cloudBurn = (data && data.note_burn && typeof data.note_burn === 'object' && !Array.isArray(data.note_burn)) ? data.note_burn : {};
        const next = {};
        for (const tid of Object.keys(cloudBurn)) {
            const at = Number(cloudBurn[tid]) || 0;
            if (at > 0 && tabsData[tid]) next[tid] = at;
        }
        const changed = JSON.stringify(next) !== JSON.stringify(noteBurnAt);
        if (changed) {
            noteBurnAt = next;
            if (notesHomeOpen) scheduleNotesHomeRender();
            if (noteMetaPopoverTabId) renderNoteMetaPopover();
        }
        lastSentBurnManifest = { ...next };
        if (Object.keys(next).length) startNoteBurnTicker();
    }

    function renderOutline() {
        if (!outlinePanel || !outlineList || !outlinePanelOpen) return;
        const tab = activeTabId ? tabsData[activeTabId] : null;
        let text = '';
        if (tab && !(tab.is_secret && !tab.secret_pass) && !(tab.name && tab.name.endsWith('.draw'))) {
            text = (editor && document.activeElement === editor) ? (editor.value || '') : (tab.content || '');
        }
        const headings = QPSync.parseMarkdownHeadings(text);
        outlineList.innerHTML = '';
        if (!headings.length) {
            const empty = document.createElement('div');
            empty.className = 'outline-empty';
            empty.textContent = 'No Markdown headings in this note. Start a line with # for a heading.';
            outlineList.appendChild(empty);
            return;
        }
        headings.forEach(h => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'outline-item level-' + h.level;
            btn.textContent = h.text;
            btn.title = h.text;
            btn.addEventListener('click', () => {
                const targetEd = (multiNoteMode === 2 && lastFocusedPane === 2 && multiPane2Editor) ? multiPane2Editor : editor;
                if (!targetEd) return;
                const rawLines = (targetEd.value || '').split('\n');
                const targetLine = Math.max(0, Math.min(h.line, Math.max(0, rawLines.length - 1)));
                let pos = 0;
                for (let i = 0; i < targetLine; i++) pos += (rawLines[i] || '').length + 1;
                pos = Math.min(pos, targetEd.value.length);
                targetEd.focus();
                targetEd.setSelectionRange(pos, pos);
                const lineHeight = parseFloat(getComputedStyle(targetEd).lineHeight) || 24;
                targetEd.scrollTop = Math.max(0, targetLine * lineHeight - targetEd.clientHeight / 3);
            });
            outlineList.appendChild(btn);
        });
    }

    function scheduleOutlineRender() {
        if (!outlinePanelOpen) return;
        if (outlineRenderTimer) clearTimeout(outlineRenderTimer);
        outlineRenderTimer = setTimeout(() => {
            outlineRenderTimer = null;
            renderOutline();
        }, 150);
    }

    function setOutlinePanel(open) {
        outlinePanelOpen = !!open;
        if (outlinePanel) outlinePanel.classList.toggle('hidden', !outlinePanelOpen);
        if (outlineToggleBtn) {
            outlineToggleBtn.classList.toggle('active', outlinePanelOpen);
            outlineToggleBtn.setAttribute('aria-expanded', outlinePanelOpen ? 'true' : 'false');
        }
        if (outlinePanelOpen) renderOutline();
    }

    function toggleOutlinePanel() {
        setOutlinePanel(!outlinePanelOpen);
    }

    function openShortcutsModal() {
        if (!shortcutsModal) return;
        if (typeof closeAllDropdowns === 'function') {
            try { closeAllDropdowns(); } catch (e) {}
        }
        shortcutsModal.classList.remove('hidden');
    }

    function showReadOnlyViewError(message) {
        if (editor) {
            editor.value = message;
            editor.readOnly = true;
        }
        if (liveHud) liveHud.classList.remove('hidden');
        setSaveStatus('readonly');
    }

    function applyViewPayload(data) {
        if (!data || !data.tabs || typeof data.tabs !== 'object') return false;
        const nextTabs = Object.create(null);
        for (const tid of Object.keys(data.tabs)) {
            const tab = data.tabs[tid];
            if (!tid || Object.hasOwn(Object.prototype, tid) || !tab || typeof tab !== 'object' ||
                (tab.name != null && typeof tab.name !== 'string') ||
                (tab.content != null && typeof tab.content !== 'string')) return false;
            nextTabs[tid] = {
                name: tab.name || 'note.txt',
                content: tab.is_secret ? '' : (tab.content || ''),
                encrypted_blob: tab.encrypted_blob || '',
                is_encrypted: !!tab.is_encrypted,
                is_secret: !!tab.is_secret,
                lock_epoch: Number(tab.lock_epoch) || 0,
                pinned: !!tab.pinned,
                color: tab.color || '',
                labels: [],
                label_revs: {}
            };
        }
        if (Object.keys(nextTabs).length === 0) return false;
        tabsData = nextTabs;
        tabOrder = Array.isArray(data.tab_order)
            ? [...new Set(data.tab_order.filter(tid => typeof tid === 'string' && Object.hasOwn(nextTabs,tid)))]
            : Object.keys(nextTabs);
        for (const tid of Object.keys(nextTabs)) {
            if (!tabOrder.includes(tid)) tabOrder.push(tid);
        }
        if (!nextTabs[activeTabId]) activeTabId = tabOrder[0] || Object.keys(nextTabs)[0] || 'main';
        ensureTabOrder();
        switchTab(activeTabId, true);
        if (typeof notesHomeOpen !== 'undefined' && notesHomeOpen) setNotesHome(false);
        updatePreview();
        updateHUD();
        return true;
    }

    async function initReadOnlyView() {
        if (!db || !currentToken || !urlKey || !QP) {
            showReadOnlyViewError('This read-only link is missing its key. Ask the sender for a new link.');
            return;
        }
        // An edit token in the fragment is not a read-only key.
        if (urlKey.startsWith(currentToken + '_')) {
            showReadOnlyViewError('This is an old view link. Ask the sender for a new read-only link.');
            return;
        }
        if (!/^[A-Za-z0-9]{6,}_view_[a-f0-9]{64}$/.test(currentToken)) {
            showReadOnlyViewError('This older sharing link has been retired. Ask the sender for a new link.');
            return;
        }
        const ref = db.collection('workspaces').doc(currentToken);
        let viewCleared = false;
        let viewExpiryTimer = null;
        const clearView = (message) => {
            // The sender cleared the snapshot, revoked the link or the link
            // expired. Drop the decrypted copy from the page, not only the editor.
            lastViewPayload = '';
            viewCleared = true;
            stopCipherGlitchAnimation();
            stopCipherGlitchAnimationPane2();
            if (explorer.open) explorer.close();
            if (studio.open) studio.close();
            renderDesk([],false);
            taskResults.replaceChildren();
            notesHomeGroups.replaceChildren();
            notesHomeLabels.replaceChildren();
            if (multiPane2Editor) multiPane2Editor.value = '';
            if (multiPane2Preview) multiPane2Preview.replaceChildren();
            if (multiNoteMode > 1) setMultiNoteLayout(1);
            if (preview) preview.replaceChildren();
            if (whiteboardCanvas) whiteboardCanvas.width = whiteboardCanvas.width;
            qpEditorHistory.clear();
            if (viewExpiryTimer) { clearTimeout(viewExpiryTimer); viewExpiryTimer = null; }
            tabsData = { main: { name: 'notes.txt', content: message, is_encrypted: false } };
            tabOrder = ['main'];
            activeTabId = 'main';
            if (editor) editor.value = message;
            if (typeof notesHomeOpen !== 'undefined' && notesHomeOpen) setNotesHome(false);
            switchTab('main',true);
            showReadOnlyViewError(message);
            updatePreview();
            updateHUD();
        };
        const apply = (snap) => {
            if (!snap || viewCleared) return;
            if (!snap.exists) {
                if (lastViewPayload) clearView('This shared snapshot is no longer available.');
                return;
            }
            const view = (snap.data() || {}).view;
            if (view === null) {
                clearView('This shared snapshot is no longer available. Ask the sender for a new link.');
                return;
            }
            if (!view || typeof view !== 'object' || typeof view.payload !== 'string' || !view.payload ||
                (view.expires_at != null && (!Number.isSafeInteger(view.expires_at) || view.expires_at <= 0))) {
                clearView('This shared snapshot is invalid. Ask the sender for a new link.');
                return;
            }
            if (QPSync.isViewLinkExpired(view, Date.now())) {
                clearView('This shared link has expired. Ask the sender for a new link.');
                return;
            }
            const expiresAt = Number(view.expires_at) || 0;
            if (viewExpiryTimer) { clearTimeout(viewExpiryTimer); viewExpiryTimer = null; }
            const scheduleExpiryCheck = (at) => {
                if (!(at > 0)) return;
                const waitMs = Math.max(0, at - Date.now()) + 100;
                // Long expiries can exceed the maximum timer delay (~24.8 days).
                // Check the clock again when the timer wakes up.
                viewExpiryTimer = setTimeout(() => {
                    viewExpiryTimer = null;
                    if (viewCleared) return;
                    if (Date.now() < at) { scheduleExpiryCheck(at); return; }
                    clearView('This shared link has expired. Ask the sender for a new link.');
                }, Math.min(waitMs, 2147483000));
            };
            scheduleExpiryCheck(expiresAt);
            if (view.payload === lastViewPayload) return;
            try {
                const opened = QP.openFast(view.payload, urlKey, 'view');
                if (opened && applyViewPayload(JSON.parse(opened))) {
                    lastViewPayload = view.payload;
                    return;
                }
            } catch {}
            clearView('Could not read this shared snapshot. Ask the sender for a new link.');
        };
        const snap = await ref.get().catch(() => null);
        apply(snap);
        if (!lastViewPayload) {
            if (!viewCleared) showReadOnlyViewError('This read-only link is old or invalid. Ask the sender for a new link.');
            return;
        }
        unsubscribeWorkspace = ref.onSnapshot(apply, () => {
            if (!viewCleared) clearView('This shared snapshot is no longer available. Ask the sender for a new link.');
        });
    }

    function applyReadOnlyUI() {
        if (editor) {
            editor.readOnly = true;
            editor.placeholder = "This document is in Read-Only mode.";
        }
        if (multiPane2Editor) multiPane2Editor.readOnly = true;
        if (newBtn) newBtn.style.display = 'none';
        if (timerBtn) timerBtn.style.display = 'none';
        if (burnBtn) burnBtn.style.display = 'none';
        if (instantBurnBtn) instantBurnBtn.style.display = 'none';
        if (deleteTabMenuBtn) deleteTabMenuBtn.style.display = 'none';
        if (typeof setSaveStatus === 'function') setSaveStatus('readonly');
    }

    function enterDuressMode() {
        if (studio.open) studio.close();
        renderDesk([],false);
        if (explorer.open) explorer.close();
        isDuressUnlocked = true;
        cancelPendingStorageWrites();
        libraryView = 'all';
        notesHomeLabelFilter = '';
        notesHomeSearch.value = bookInput.value = nmpLabelInput.value = '';
        taskResults.replaceChildren();
        taskPanel.hidden = true;
        document.getElementById('task-summary').textContent = '';
        document.getElementById('task-progress').value = 0;
        notesHomeGroups.replaceChildren();
        notesHomeLabels.replaceChildren();
        nmpLabels.replaceChildren();
        nmpTitle.textContent = 'Note options';
        renderLibraryNav(new Map());
        notesHomeCount.textContent = '';
        libraryClear.hidden = true;
        isReadOnly = true;
        // Stop any active timers, animations, media, and overlays before scrubbing.
        if (typeof stopCipherGlitchAnimation === 'function') stopCipherGlitchAnimation();
        if (typeof stopCipherGlitchAnimationPane2 === 'function') stopCipherGlitchAnimationPane2();
        currentGlitchOriginal = '';
        currentGlitchOriginalPane2 = '';
        if (typeof stopVoice === 'function') { try { stopVoice(); } catch (e) {} }
        if (typeof stopDictation === 'function') { try { stopDictation(); } catch (e) {} }
        if (typeof stopScreensaver === 'function') { try { stopScreensaver(); } catch (e) {} }
        if (debounceTimeout) { clearTimeout(debounceTimeout); debounceTimeout = null; }
        if (saveMaxWaitTimer) { clearTimeout(saveMaxWaitTimer); saveMaxWaitTimer = null; }
        if (wbSaveDebounceTimer) { clearTimeout(wbSaveDebounceTimer); wbSaveDebounceTimer = null; }
        if (cloudRetryTimer) { clearTimeout(cloudRetryTimer); cloudRetryTimer = null; }
        if (typeof pomodoroInterval !== 'undefined' && pomodoroInterval) {
            clearInterval(pomodoroInterval);
            pomodoroInterval = null;
            pomodoroRunning = false;
            pomodoroEndTime = null;
        }
        if (strokesUnsubscribe) {
            try { strokesUnsubscribe(); } catch (e) {}
            strokesUnsubscribe = null;
        }
        // Scrub real workspace link, cached notes, recents, and keys from browser storage.
        safeSessionRemove('quickpad_active_hash');
        safeStorageRemove('quickpad_last_active_hash');
        safeStorageRemove('quickpad_last_active_hash_enc');
        safeStorageRemove('quickpad_last_active_token');
        safeStorageRemove('quickpad_recents');
        recentWorkspaceCache = [];
        const scrubbedToken = currentToken;
        if (scrubbedToken) {
            safeStorageRemove('quickpad_promotion_' + scrubbedToken);
            safeStorageRemove('quickpad_priv_' + scrubbedToken);
            safeStorageRemove('quickpad_pub_' + scrubbedToken);
            safeStorageRemove('quickpad_cached_tabs_' + scrubbedToken);
            safeStorageRemove('quickpad_active_tab_' + scrubbedToken);
            safeStorageRemove('quickpad_tab_order_' + scrubbedToken);
            safeStorageRemove('quickpad_multi_note_' + scrubbedToken);
            safeStorageRemove('quickpad_backup_' + scrubbedToken);
            vaultDelete('versions_' + scrubbedToken).catch(() => {});
            vaultDelete('dm_' + scrubbedToken).catch(() => {});
        }
        try {
            window.history.replaceState({}, '', getAppBaseUrl());
        } catch (e) {}
        urlKey = null;
        vaultPassword = null;
        viewKey = null;
        liveDocId = '';
        myPrivateKey = null;
        if (typeof decryptedCache !== 'undefined' && decryptedCache) {
            for (const k of Object.keys(decryptedCache)) delete decryptedCache[k];
        }
        for (const k of Object.keys(lastWireCiphertext)) delete lastWireCiphertext[k];
        for (const k of Object.keys(lastSyncedServerTabs)) delete lastSyncedServerTabs[k];
        for (const k of Object.keys(lastRemoteTabs)) delete lastRemoteTabs[k];
        for (const k of Object.keys(editBaseTabs)) delete editBaseTabs[k];
        for (const k of Object.keys(lastSentByMeTabs)) delete lastSentByMeTabs[k];
        for (const k of Object.keys(peerCursorsData)) delete peerCursorsData[k];
        if (currentActiveUsers && typeof currentActiveUsers.clear === 'function') currentActiveUsers.clear();
        if (QP && typeof QP.clearCache === 'function') QP.clearCache();
        if (localSyncChannel) {
            try { localSyncChannel.close(); } catch(e) {}
            localSyncChannel = null;
        }
        if (unsubscribeWorkspace) {
            try { unsubscribeWorkspace(); } catch(e) {}
            unsubscribeWorkspace = null;
        }
        globalDms = {};
        if (dmWindow) dmWindow.classList.add('hidden');
        activeChatId = null;
        if (typeof closeNoteMetaPopover === 'function') closeNoteMetaPopover();
        try {
            const restoreDialog = document.getElementById('restore-backup-dialog');
            if (restoreDialog && restoreDialog.open) restoreDialog.close();
        } catch (e) {}
        if (multiNoteMode > 1 && typeof setMultiNoteLayout === 'function') {
            setMultiNoteLayout(1);
        }
        if (multiPane2Editor) multiPane2Editor.value = '';
        if (multiPane2Preview) multiPane2Preview.innerHTML = '';
        if (lockedTabPassInput) lockedTabPassInput.value = '';
        if (lockedTabOverlay) lockedTabOverlay.classList.add('hidden');
        applyReadOnlyUI();
        if (typeof setSaveStatus === 'function') setSaveStatus('stopped');
        if (liveHud) liveHud.classList.remove('hidden');
        qpEditorHistory.clear();
        tabsData = { 'main': { name: 'notes.txt', content: duressContent || 'Biology 101 Lecture Notes - Cell Mitosis\n\n1. Interphase\n2. Prophase\n3. Metaphase\n4. Anaphase\n5. Telophase', is_encrypted: false } };
        tabOrder = ['main'];
        activeTabId = 'main';
        if (typeof setNotesHome === 'function' && notesHomeOpen) setNotesHome(false);
        if (typeof syncNotesHomeNav === 'function') syncNotesHomeNav();
        if (typeof updateViewVisibility === 'function') updateViewVisibility();
        if (editor) {
            editor.value = tabsData['main'].content;
            editor.readOnly = true;
        }
        updatePreview();
        updateHUD();
        isAppInitialized = true;
        lastKnownHash = window.location.hash;
    }

    // --- App Initialization ---
    function startFreshPrivateWorkspace() {
        // A terminal screen has no workspace picker. Load a fresh document.
        window.history.replaceState({}, '', getAppBaseUrl() + '#local.' + generateToken());
        window.location.reload();
    }

    function showRecoveryError(raw) {
        isReadOnly = true;
        currentToken = '';
        liveDocId = '';
        const panel = document.createElement('main');
        panel.style.cssText = 'max-width:36rem;margin:10vh auto;padding:1rem';
        const title = document.createElement('h1');
        title.textContent = 'QuickPad could not open this local copy';
        const message = document.createElement('p');
        message.textContent = 'The saved data was left untouched. Check the original workspace link and try again. Keep the original link with any recovery file. This raw file is for troubleshooting and cannot be imported as a backup.';
        const save = document.createElement('button');
        save.className = 'btn';
        save.textContent = 'Download raw local copy';
        save.onclick = () => downloadFile('quickpad-recovery.txt', raw);
        const fresh = document.createElement('button');
        fresh.className = 'btn primary-action';
        fresh.textContent = 'Start a new private workspace';
        fresh.onclick = startFreshPrivateWorkspace;
        panel.append(title, message, save, fresh);
        document.body.replaceChildren(panel);
        title.tabIndex = -1;
        title.focus();
    }

    async function init() {
        qpEditorHistory.clear();
        // Dynamic vendor loading can run before the parser reaches the HUD.
        liveHud = document.getElementById('live-hud');
        hudSaveStatus = document.getElementById('hud-save-status');
        hudSaveText = document.getElementById('hud-save-text');
        if (!QPSync || !QP || typeof CryptoJS === 'undefined') {
            isReadOnly = true;
            const message = 'QuickPad could not load its encryption or sync engine. Reload the page.';
            if (editor) {
                editor.readOnly = true;
                editor.value = message;
            }
            if (hudSaveText) hudSaveText.textContent = 'Required scripts missing';
            document.body.textContent = message;
            console.error(message);
            return;
        }
        if (lockConfig) await new Promise(resolve => {
            startAfterUnlock = resolve;
            coverWorkspace();
        });
        updateProfileUI();
        loadRecentWorkspaces().catch(() => {});

        const urlParams = new URLSearchParams(window.location.search);
        const burnToken = urlParams.get('burn');
        
        if (burnToken) {
            connectCloud();
            isBurnMode = true;
            if (mdToggleBtn) mdToggleBtn.style.display = 'none';
            if (splitToggleBtn) splitToggleBtn.style.display = 'none';
            if (multiNote2Btn) multiNote2Btn.style.display = 'none';
            if (burnBtn) burnBtn.style.display = 'none';
            if (instantBurnBtn) instantBurnBtn.style.display = 'none';
            if (shareBtn) shareBtn.style.display = 'none';
            if (notesHomeBtn) notesHomeBtn.style.display = 'none';
            if (liveHud) liveHud.style.display = 'none';
            if (editor) editor.readOnly = true;
            await fetchBurnNote(burnToken);
            adaptMacKeyboardBadges();
            isAppInitialized = true;
            lastKnownHash = window.location.hash;
            return;
        } else {
            let rawToken = '';
            let viewParam = urlParams.get('view');
            let padParam = urlParams.get('pad');
            const hashPart = (window.location.hash && window.location.hash.length > 1)
                ? window.location.hash.substring(1).trim()
                : '';
            const isProtectedReadOnly = !!(viewParam && (urlParams.get('protected') === '1' || urlParams.get('pin') === '1'));

            if (viewParam) {
                isReadOnly = true;
                applyReadOnlyUI();
            } else if (padParam) {
                rawToken = padParam.trim();
                // Strip ?pad=<token_key> from the query string so the secret edit key never stays in URL search/history.
                window.history.replaceState({}, '', `${getAppBaseUrl()}#${rawToken}`);
            } else if (hashPart) {
                try {
                    rawToken = decodeURIComponent(hashPart).trim();
                } catch(e) {
                    rawToken = hashPart;
                }
            } else {
                // Resume the active note from this tab, or from the encrypted
                // device vault. Never resume from a bare token: without the key
                // the cloud ciphertext cannot be decrypted safely.
                const lastSavedHash = await readActiveHash();
                if (lastSavedHash && lastSavedHash.trim().length > 3) {
                    rawToken = lastSavedHash.trim();
                    window.history.replaceState({}, '', `#${rawToken}`);
                } else {
                    if (!window.crypto?.getRandomValues) {
                        if (editor) { editor.readOnly = true; editor.value = 'Quick-Pad needs a secure browser to start a private workspace.'; }
                        return;
                    }
                    rawToken = 'local.' + generateToken();
                    window.history.replaceState({}, '', `#${rawToken}`);
                }
            }

            privateWorkspace = !viewParam && /^local\.[A-Za-z0-9]{12}_[A-Za-z0-9]{28}$/.test(rawToken);
            // Malformed private links must never fall through to a cloud workspace.
            if (!viewParam && rawToken.startsWith('local.') && !privateWorkspace) {
                isReadOnly = true;
                document.body.textContent = 'This private workspace link is incomplete. Open the original link to try again.';
                return;
            }
            if (isPrivateWorkspace()) {
                document.body.classList.add('qp-private-workspace');
                document.getElementById('workspace-private-badge')?.removeAttribute('hidden');
                document.getElementById('sync-current-note')?.removeAttribute('hidden');
                shareBtn?.setAttribute('title', 'Private workspace options');
                shareBtn?.setAttribute('aria-label', 'Private workspace options');
            } else {
                connectCloud();
            }

            if (isProtectedReadOnly) {
                // Always parse token and encrypted key cleanly. A modern v4.9+ view doc id
                // (`<prefix>_view_<64-hex>`) contains `_view_` and never carries the key in `?view=`.
                const trimmedView = viewParam.trim();
                const isModernViewId = /^[A-Za-z0-9]{6,}_view_[a-f0-9]{64}$/.test(trimmedView);
                let encKey = hashPart;
                if (encKey || isModernViewId) {
                    currentToken = trimmedView;
                } else if (trimmedView.includes('_')) {
                    const parts = trimmedView.split('_');
                    currentToken = parts[0];
                    encKey = parts.slice(1).join('_');
                } else {
                    currentToken = trimmedView;
                    encKey = '';
                }

                if (!encKey || typeof CryptoJS === 'undefined') {
                    if (liveHud) liveHud.classList.remove('hidden');
                    if (editor) {
                        editor.value = !encKey
                            ? "🔒 Protected Read-Only Link is missing its decryption fragment (#...). Ask the sender for the complete link."
                            : "⚠️ Encryption library failed to load offline. Reconnect to decrypt this protected note.";
                        editor.readOnly = true;
                    }
                    isAppInitialized = true;
                    lastKnownHash = window.location.hash;
                    adaptMacKeyboardBadges();
                    return;
                }

                let unlocked = false;
                while (!unlocked) {
                    const enteredPass = await showCustomPrompt("🔐 Protected Read-Only Note", "This document is password protected. Enter passcode to decrypt:", "", { password: true });
                    if (!enteredPass) {
                        showToast("Passcode required to view note.", "error");
                        break;
                    }
                    if (verifyDuressPin(enteredPass)) {
                        enterDuressMode();
                        adaptMacKeyboardBadges();
                        return;
                    }
                    try {
                        const rawEncKey = decodeURIComponent(encKey);
                        const dec = (QP && QP.isPassphraseEnvelope(rawEncKey))
                            ? await QP.openPass(rawEncKey, enteredPass.trim())
                            : CryptoJS.AES.decrypt(rawEncKey, enteredPass.trim()).toString(CryptoJS.enc.Utf8);
                        if (dec && dec.length > 0) {
                            urlKey = dec;
                            vaultPassword = dec;
                            unlocked = true;
                            showToast("Decrypted successfully!", "success");
                        } else {
                            showToast("Incorrect passcode. Try again.", "error");
                        }
                    } catch(err) {
                        showToast("Incorrect passcode. Try again.", "error");
                    }
                }
                if (!unlocked) {
                    if (liveHud) liveHud.classList.remove('hidden');
                    if (editor) {
                        editor.value = "🔒 Protected Read-Only Note — Refresh the page to enter the passcode.";
                        editor.readOnly = true;
                    }
                    isAppInitialized = true;
                    lastKnownHash = window.location.hash;
                    adaptMacKeyboardBadges();
                    return;
                }
            } else if (viewParam) {
                const trimmedView = viewParam.trim();
                const isModernViewId = /^[A-Za-z0-9]{6,}_view_[a-f0-9]{64}$/.test(trimmedView);
                if (hashPart) {
                    currentToken = trimmedView;
                    try { urlKey = decodeURIComponent(hashPart); } catch(e) { urlKey = hashPart; }
                    vaultPassword = urlKey;
                } else if (!isModernViewId && trimmedView.includes('_')) {
                    const parts = trimmedView.split('_');
                    currentToken = parts[0];
                    urlKey = parts.slice(1).join('_');
                    vaultPassword = urlKey;
                } else {
                    currentToken = trimmedView;
                    urlKey = null;
                    if (!isModernViewId && typeof CryptoJS !== 'undefined' && currentToken) {
                        vaultPassword = CryptoJS.SHA256('qp_vault_' + currentToken).toString().substring(0, 24);
                    } else {
                        vaultPassword = null;
                    }
                }
            } else if (rawToken.includes('_')) {
                let parts = rawToken.split('_');
                currentToken = parts[0];
                urlKey = parts.slice(1).join('_');
                vaultPassword = urlKey;
            } else {
                currentToken = rawToken;
                urlKey = null;
                if (typeof CryptoJS !== 'undefined' && currentToken) {
                    vaultPassword = CryptoJS.SHA256('qp_vault_' + currentToken).toString().substring(0, 24);
                }
            }

            if (isReadOnly) {
                liveDocId = '';
            } else if (currentToken && urlKey && !isPrivateWorkspace()) {
                // Firestore sees only a one-way derivation, never the edit key.
                liveDocId = deriveLiveDocId(currentToken, urlKey);
            } else {
                liveDocId = '';
            }

            if (!isPrivateWorkspace()) await initCrypto();
            if (liveHud) liveHud.classList.remove('hidden');
            if (isReadOnly) {
                await initReadOnlyView();
            } else if (currentToken) {
                // Never load localStorage cache in Read-Only mode (prevents bypassing Protected Read-Only links on shared devices)
                if (!isReadOnly) {
                    const cachedTabsKey = 'quickpad_cached_tabs_' + currentToken;
                    const cachedTabsRaw = safeStorageGet(cachedTabsKey, null);
                    const parsedTabs = deserializeTabsFromLocalCache(cachedTabsRaw, cachedTabsKey);
                    if (cachedTabsRaw !== null && !validCachedTabs(parsedTabs)) {
                        showRecoveryError(cachedTabsRaw);
                        return;
                    }
                    // Only remember a link after it has opened the existing recovery copy.
                    if (urlKey) persistActiveHash(rawToken);
                    if (parsedTabs && Object.keys(parsedTabs).length > 0) {
                        tabsData = parsedTabs;
                        if (isPrivateWorkspace()) localSaveCheckpoint = { token: currentToken, revision: saveUiRevision, ok: true };
                        // The cached body was saved by this device in an earlier
                        // session. Remember it so a late snapshot of that body
                        // is not merged into newer text after a reload.
                        for (const cachedTid in tabsData) {
                            if (tabsData[cachedTid] && !tabsData[cachedTid].is_secret) {
                                rememberSentBody(cachedTid, tabsData[cachedTid].content || '');
                            }
                        }
                        // A newly staged copy has never been on the relay. Its
                        // recovery text is not a common ancestor for cloud merges.
                        const stagedCopy = safeStorageGet('quickpad_promotion_' + currentToken) === '1';
                        for (const tid in stagedCopy ? {} : tabsData) {
                            if (tabsData[tid] && !tabsData[tid].is_secret) {
                                lastSyncedServerTabs[tid] = { content: tabsData[tid].content || '' };
                            }
                        }
                        const savedActive = safeStorageGet('quickpad_active_tab_' + currentToken, null);
                        if (savedActive && tabsData[savedActive]) {
                            activeTabId = savedActive;
                        }
                        upgradeExistingGuideTabs();
                        if (editor && tabsData[activeTabId] && !(tabsData[activeTabId].name && tabsData[activeTabId].name.endsWith('.draw'))) {
                            editor.value = tabsData[activeTabId].content || '';
                        }
                    }
                    try {
                        const savedOrder = safeStorageGet('quickpad_tab_order_' + currentToken, null);
                        if (savedOrder) {
                            const parsed = JSON.parse(savedOrder);
                            if (Array.isArray(parsed) && parsed.length > 0) {
                                tabOrder = parsed;
                            }
                        }
                    } catch(e){}
                }
                ensureTabOrder();
                if (!tabsData[activeTabId]) {
                    activeTabId = tabOrder[0] || Object.keys(tabsData)[0] || 'main';
                }
                if (tabsData[activeTabId]) {
                    switchTab(activeTabId, true);
                }
                if (!isReadOnly) {
                    const savedMulti = safeStorageGet('quickpad_multi_note_' + currentToken, null);
                    if (savedMulti === '2') {
                        setTimeout(() => setMultiNoteLayout(2, null, true), 100);
                    }
                }
            }
            if (!isReadOnly) {
                initBroadcastSync(currentToken);
                if (!isPrivateWorkspace()) {
                    if (safeStorageGet('quickpad_promotion_' + currentToken) === '1') {
                        for (const tid of Object.keys(tabsData)) dirtyTabIds.add(tid);
                        tabsContentDirty = true;
                        isTabOrderDirty = true;
                        pendingCloudSaveAfterInit = true;
                    }
                    setupRealtimeSync(await chooseWorkspaceRef());
                } else {
                    setSaveStatus('local');
                }
            }
        }

        // Initialize v3.0 Power Suite
        initLaserCanvas();
        initSteganography();
        initWormhole();
        initCodeRunner();
        initTypewriterAndFocus();
        initSlashCommands();
        initHorizontalScrollbars();

        // Initialize v4.0 Pro Enhancements
        initFloatingFormatBar();
        initPomodoroTimer();
        initCardExporter();
        initSharePassProtection();
        initComfortAndShareControls();
        adaptMacKeyboardBadges();
        if (isReadOnly) setSaveStatus('readonly');

        // The card grid is the home screen on every device. The editor opens
        // only after the user picks a note, so no tab strip is needed.
        if (!isReadOnly && !isBurnMode && !isDuressUnlocked) {
            const openAfterSwitch = safeSessionGet('quickpad_open_staged_note', '') === currentToken;
            if (openAfterSwitch) safeSessionRemove('quickpad_open_staged_note');
            setNotesHome(!openAfterSwitch);
            const previous = safeSessionGet('quickpad_previous_workspace', '');
            const back = document.getElementById('workspace-back-btn');
            if (previous && back && previous !== currentToken + '_' + urlKey) {
                back.hidden = false;
                back.addEventListener('click', async () => {
                    if (changingWorkspace) return;
                    changingWorkspace = true;
                    try {
                        if (await flushCurrentNote()) await navigateToWorkspace(previous);
                    } finally { changingWorkspace = false; }
                });
            }
        }

        // Mark initialized synchronously right after history.replaceState settles
        lastKnownHash = window.location.hash;
        isAppInitialized = true;
    }

    function initHorizontalScrollbars() {
        const liveHudEl = document.getElementById('live-hud');
        if (!liveHudEl) return;

        let isDown = false;
        let startX = 0;
        let scrollLeft = 0;

        liveHudEl.addEventListener('mousedown', (e) => {
            if (e.target.closest('button, input, select, a, .flare-btn, .dropdown-group, .peer-avatar-wrapper')) return;
            isDown = true;
            startX = e.pageX - liveHudEl.offsetLeft;
            scrollLeft = liveHudEl.scrollLeft;
            liveHudEl.style.cursor = 'grab';
        });

        window.addEventListener('mouseup', () => {
            if (isDown) {
                isDown = false;
                liveHudEl.style.cursor = '';
            }
        });

        window.addEventListener('mousemove', (e) => {
            if (!isDown) return;
            e.preventDefault();
            const x = e.pageX - liveHudEl.offsetLeft;
            const walk = (x - startX) * 1.5;
            liveHudEl.scrollLeft = scrollLeft - walk;
        });
    }

    function generateToken() { 
        return generateCryptoRandom(12) + '_' + generateCryptoRandom(28);
    }

    // Save the current note before any navigation. Navigation cancels the
    // debounce, so the newest keystrokes would otherwise stay only in RAM.
    async function flushCurrentNote(timeoutMs = 4000) {
        if (!currentToken || isReadOnly || isBurnMode || isDuressUnlocked) return true;
        captureActiveEditorState();
        const token = currentToken;
        const revision = saveUiRevision;
        const saved = persistTabsCacheSync(token);
        const started = Date.now();
        try {
            await saveWorkspace();
            while ((isSavingWorkspace || pendingSaveAfterCurrent || tabsContentDirty || dirtyTabIds.size > 0) &&
                Date.now() - started < timeoutMs) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        } catch (e) {}
        const current = currentToken === token && revision === saveUiRevision;
        const durable = current && (saved || (localSaveCheckpoint?.ok && localSaveCheckpoint.token === token && localSaveCheckpoint.revision === revision)
            || (cloudSaveCheckpoint?.token === token && cloudSaveCheckpoint.revision === revision));
        if (!durable) showToast('Your latest changes are not saved. Download a copy or free storage before switching.', 'error', 8000);
        return durable;
    }

    const newWorkspaceDialog = document.getElementById('workspace-mode-dialog');
    const privateWorkspaceDialog = document.getElementById('workspace-private-dialog');

    async function navigateToWorkspace(hash, rememberPrevious = false) {
        if (rememberPrevious && currentToken && urlKey) safeSessionSet('quickpad_previous_workspace', currentToken + '_' + urlKey);
        else safeSessionRemove('quickpad_previous_workspace');
        safeSessionSet('quickpad_active_hash', hash);
        await persistActiveHash(hash);
        // Prevent the hashchange save path from saving the old workspace again.
        window.history.replaceState({}, '', getAppBaseUrl() + '#' + hash);
        window.location.reload();
    }

    async function createNewWorkspace() {
        if (isDuressUnlocked || isBurnMode) return;
        if (!newWorkspaceDialog?.open) newWorkspaceDialog?.showModal();
    }
    window.createNewWorkspace = createNewWorkspace;

    let changingWorkspace = false;
    async function chooseNewWorkspace(privateMode) {
        if (changingWorkspace || !window.crypto?.getRandomValues) return;
        changingWorkspace = true;
        try {
            if (!await flushCurrentNote()) return;
            await navigateToWorkspace((privateMode ? 'local.' : 'QP2') + generateToken());
        } finally { changingWorkspace = false; }
    }

    document.getElementById('workspace-new-private')?.addEventListener('click', () => chooseNewWorkspace(true));
    document.getElementById('workspace-new-synced')?.addEventListener('click', () => chooseNewWorkspace(false));

    function stageWorkspaceSnapshot(snapshot, privateMode, order, openNote = false) {
        if (!QP || !window.crypto?.getRandomValues) throw new Error('Secure note storage is unavailable.');
        if (!privateMode && estimateWorkspaceStorage(snapshot).total > MAX_WORKSPACE_BYTES) {
            throw new Error('This copy is too large for one synced workspace. Download it or reduce its size first.');
        }
        const hash = (privateMode ? 'local.' : 'QP2') + generateToken();
        const [prefix, key] = hash.split('_');
        const ciphertext = QP.sealFast(JSON.stringify(snapshot), key, 'vault|' + prefix);
        if (!ciphertext || !safeStorageSet('quickpad_cached_tabs_' + prefix, 'QP_LC_ENC1:' + ciphertext)) {
            throw new Error('Not enough browser storage to prepare the note. Your original is unchanged.');
        }
        if (!safeStorageSet('quickpad_tab_order_' + prefix, JSON.stringify(order.filter(tid => Object.hasOwn(snapshot, tid)))) ||
            (!privateMode && !safeStorageSet('quickpad_promotion_' + prefix, '1'))) {
            safeStorageRemove('quickpad_cached_tabs_' + prefix);
            safeStorageRemove('quickpad_tab_order_' + prefix);
            throw new Error('Not enough storage to prepare the workspace. Your original is unchanged.');
        }
        if (openNote) safeSessionSet('quickpad_open_staged_note', prefix);
        return hash;
    }

    let privateSyncNoteId = null;
    function showPrivateSyncOptions(tid = activeTabId) {
        if (!isPrivateWorkspace() || isReadOnly || isDuressUnlocked || isBurnMode || !privateWorkspaceDialog || privateWorkspaceDialog.open) return;
        privateSyncNoteId = tid && tabsData[tid] && !noteBurnAt[tid] ? tid : null;
        const one = document.getElementById('workspace-sync-one-note');
        if (one) one.disabled = !privateSyncNoteId;
        privateWorkspaceDialog.showModal();
    }

    async function copyOneNoteToMode(tid, privateTarget) {
        if (changingWorkspace || !canRestoreBackup(currentToken) || !tabsData[tid] || noteBurnAt[tid] || countdownInterval || timerMinutes) return;
        if (!privateTarget && !navigator.onLine) {
            showToast('Connect to the internet to sync this note. The local copy is still here.', 'warning');
            return;
        }
        changingWorkspace = true;
        try {
            captureActiveEditorState();
            const note = tabsData[tid];
            if (!note || noteBurnAt[tid]) return;
            const revision = saveUiRevision;
            const source = currentToken;
            const saved = await persistTabsCache(source);
            if (saved !== true || revision !== saveUiRevision || currentToken !== source) {
                throw new Error('Save this workspace before making a copy. Nothing was moved.');
            }
            let stale = false;
            const copy = await buildSanitizedTabsSnapshot({ main: note }, () => { stale = true; });
            if (stale || revision !== saveUiRevision || currentToken !== source || tabsData[tid] !== note ||
                noteBurnAt[tid] || countdownInterval || timerMinutes || !canRestoreBackup(source) ||
                (copy.main?.is_secret && !copy.main.encrypted_blob)) {
                throw new Error('The note changed or could not be saved safely. Try again.');
            }
            await navigateToWorkspace(stageWorkspaceSnapshot(copy, privateTarget, ['main'], true), true);
        } catch (error) {
            showToast(error.message || 'Unable to copy this note.', 'error', 8000);
        } finally { changingWorkspace = false; }
    }

    async function createSyncedWorkspaceCopy() {
        if (changingWorkspace || !isPrivateWorkspace() || !QP || isReadOnly || isBurnMode || isDuressUnlocked) return;
        if (!navigator.onLine || !window.crypto?.getRandomValues) {
            showToast('Encrypted sync needs a secure browser and internet connection.', 'warning');
            return;
        }
        changingWorkspace = true;
        const button = document.getElementById('workspace-enable-sync');
        if (button) button.disabled = true;
        try {
            const tokenAtStart = currentToken;
            captureActiveEditorState();
            const revisionAtStart = saveUiRevision;
            if (await persistTabsCache(tokenAtStart) !== true) {
                throw new Error('Save or download your private workspace before making a synced copy. Storage is not available.');
            }
            let stale = false;
            const safe = await buildSanitizedTabsSnapshot(tabsData, () => { stale = true; });
            if (stale || currentToken !== tokenAtStart || revisionAtStart !== saveUiRevision ||
                Object.values(safe).some(t => t.is_secret && !t.encrypted_blob)) {
                throw new Error('The workspace changed or a protected note could not be saved. Try again.');
            }
            // Burn-timed notes must not persist in a second workspace.
            for (const tid of Object.keys(noteBurnAt)) delete safe[tid];
            if (!Object.keys(safe).length) throw new Error('There are no eligible notes to copy.');
            await navigateToWorkspace(stageWorkspaceSnapshot(safe, false, tabOrder), true);
        } catch (error) {
            showToast(error.message || 'Could not create the synced copy.', 'error', 8000);
        } finally {
            changingWorkspace = false;
            if (button) button.disabled = false;
        }
    }

    document.getElementById('workspace-enable-sync')?.addEventListener('click', createSyncedWorkspaceCopy);
    document.getElementById('workspace-sync-one-note')?.addEventListener('click', () => copyOneNoteToMode(privateSyncNoteId, false));
    document.getElementById('sync-current-note')?.addEventListener('click', () => showPrivateSyncOptions());

    // --- Local Multi-Tab Real-Time Sync Engine (BroadcastChannel) ---
    function initBroadcastSync(token) {
        if (!token || typeof BroadcastChannel === 'undefined' || isDuressUnlocked || isBurnMode) return;
        try {
            if (localSyncChannel) {
                try { localSyncChannel.close(); } catch(e) {}
            }
            // Different edit keys with the same prefix must never share a channel.
            const channelId = urlKey ? deriveLiveDocId(token, urlKey) : token;
            if (!channelId) return;
            localSyncChannel = new BroadcastChannel('quickpad_tabsync_' + channelId);
            localSyncChannel.onmessage = async (event) => {
                const data = event.data;
                if (!data || data.senderTabInstance === myTabInstanceId || isDuressUnlocked || isBurnMode) return;

                try {
                    if (data.type === 'private_workspace_burned' && isPrivateWorkspace()) {
                        teardownBurnedWorkspace(token, 'This private workspace was burned in another tab.');
                        return;
                    }
                    if (data.type === 'tab_content') {
                        if (tabsData[data.tid]) {
                            const localTab = tabsData[data.tid];
                            if (localTab.is_secret) {
                                if (!data.sealedContent || !isSecretEnvelope(data.sealedContent)) return;
                                if (!localTab.secret_pass) {
                                    localTab.encrypted_blob = data.sealedContent;
                                    return;
                                }
                                const opened = decryptSecretTabContent(data.sealedContent, localTab.secret_pass);
                                if (!opened.ok) return;
                                data.content = opened.text;
                            } else if (data.sealedContent) return;
                            if (data.senderId !== myDeviceId) triggerTabRemoteActivity(data.tid);
                            const isDraw = !!(tabsData[data.tid].name && tabsData[data.tid].name.endsWith('.draw'));
                            let incomingContent = data.content || '';
                            if (!isDraw && (isTypingInTab(data.tid) || dirtyTabIds.has(data.tid))) {
                                const base = (lastSyncedServerTabs[data.tid] && lastSyncedServerTabs[data.tid].content) || '';
                                const localStr = tabsData[data.tid].content || '';
                                if (localStr !== incomingContent) {
                                    // Another tab of this user can hold an older copy of
                                    // the note. The longer text already holds the shorter
                                    // one, so never merge an old tail back into it.
                                    if (incomingContent.startsWith(localStr)) {
                                        // The incoming text already holds the local copy.
                                    } else if (localStr.startsWith(incomingContent)) {
                                        incomingContent = localStr;
                                    } else {
                                        const mergedRes = mergeConcurrentEdits(base, localStr, incomingContent, editor ? editor.selectionStart : 0);
                                        incomingContent = mergedRes.text;
                                    }
                                }
                            } else {
                                dirtyTabIds.delete(data.tid);
                            }
                            tabsData[data.tid].content = incomingContent;
                            tabsData[data.tid].updated_at = Date.now();
                            lastSavedTabsJSON = JSON.stringify(tabsData);
                            scheduleNotesHomeRender();
                            if (!isTypingInTab(data.tid)) {
                                lastSyncedServerTabs[data.tid] = { content: incomingContent };
                            }
                            if (!isReadOnly) {
                                await persistTabsCache(token);
                            }
                            if (data.tid === activeTabId) {
                                const isFocused = (document.activeElement === editor);
                                if (isDraw) {
                                    if (typeof wbIsDrawing !== 'undefined' && !wbIsDrawing) {
                                        loadWhiteboardFromTab(incomingContent);
                                    }
                                } else if (editor && editor.value !== incomingContent) {
                                    if (glitchInterval) stopCipherGlitchAnimation();
                                    if (isFocused) {
                                        const start = editor.selectionStart;
                                        const end = editor.selectionEnd;
                                        editor.value = incomingContent;
                                        const maxLen = editor.value.length;
                                        editor.setSelectionRange(Math.min(start, maxLen), Math.min(end, maxLen));
                                    } else {
                                        editor.value = incomingContent;
                                    }
                                    updatePreview();
                                    updateHUD();
                                }
                            }

                            // Secondary Editor (Pane 2)
                            if (multiNoteMode === 2 && multiPaneTabs.pane2 === data.tid && multiPane2Editor) {
                                if (isDraw) {
                                    loadMultiPaneContent(2);
                                } else if (multiPane2Editor.value !== incomingContent) {
                                    if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                                    const isP2Focused = (document.activeElement === multiPane2Editor);
                                    if (isP2Focused) {
                                        const start = multiPane2Editor.selectionStart;
                                        const end = multiPane2Editor.selectionEnd;
                                        multiPane2Editor.value = incomingContent;
                                        const maxLen = multiPane2Editor.value.length;
                                        multiPane2Editor.setSelectionRange(Math.min(start, maxLen), Math.min(end, maxLen));
                                    } else {
                                        multiPane2Editor.value = incomingContent;
                                    }
                                    if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                                }
                            }
                        }
                    } else if (data.type === 'tabs_structure') {
                        if (data.tabs) {
                            if (!isTabOrderDirty && data.tab_order && Array.isArray(data.tab_order) && data.tab_order.length > 0) {
                                tabOrder = [...data.tab_order];
                            }
                            for (let tid in data.tabs) {
                                if (deletedTabIds.has(tid)) continue;
                                const incomingTab = data.tabs[tid];
                                if (!incomingTab) continue;
                                const incomingMeta = normalizeNoteMeta(incomingTab);
                                if (!tabsData[tid]) {
                                    // Never trust/copy secret_pass from BroadcastChannel
                                    tabsData[tid] = {
                                        name: incomingTab.name || 'note.txt',
                                        content: incomingTab.is_secret ? '' : (incomingTab.content || ''),
                                        encrypted_blob: incomingTab.encrypted_blob || '',
                                        is_encrypted: !!incomingTab.is_encrypted,
                                        is_secret: !!incomingTab.is_secret,
                                        lock_epoch: Number(incomingTab.lock_epoch) || 0,
                                        pinned: incomingMeta.pinned,
                                        pin_rev: incomingMeta.pin_rev,
                                        color: incomingMeta.color,
                                        color_rev: incomingMeta.color_rev,
                                        labels: incomingMeta.labels.slice(),
                                        label_revs: cloneNoteLabelRevs(incomingMeta.label_revs),
                                        updated_at: Number(incomingTab.updated_at) > 0 ? Number(incomingTab.updated_at) : 0,
                                        secret_pass: null
                                    };
                                } else {
                                    // Merge field by field so a broadcast can add the
                                    // pin this tab lacks without dropping a local
                                    // label that is not saved yet.
                                    const mergedMeta = mergeNoteMeta(normalizeNoteMeta(tabsData[tid]), incomingMeta);
                                    applyNoteMetaToTab(tabsData[tid], mergedMeta);
                                    if (!noteMetaEquals(mergedMeta, incomingMeta)) {
                                        metadataDirtyTabIds.add(tid);
                                        scheduleWorkspaceSave();
                                    }
                                    tabsData[tid].name = incomingTab.name;
                                    if (incomingTab.encrypted_blob) {
                                        tabsData[tid].encrypted_blob = incomingTab.encrypted_blob;
                                    }
                                    if (!dirtyTabIds.has(tid) && typeof incomingTab.content === 'string') {
                                        if (!incomingTab.is_secret) {
                                            tabsData[tid].content = incomingTab.content;
                                        }
                                    }
                                    if (tabsData[tid].is_secret !== !!incomingTab.is_secret) {
                                        tabsData[tid].is_secret = !!incomingTab.is_secret;
                                        if (tabsData[tid].is_secret) qpEditorHistory.delete(tid);
                                        if (!tabsData[tid].is_secret) {
                                            tabsData[tid].secret_pass = null;
                                            tabsData[tid].encrypted_blob = '';
                                            tabsData[tid].lock_epoch = 0;
                                            if (typeof incomingTab.content === 'string') tabsData[tid].content = incomingTab.content;
                                        } else if (!tabsData[tid].secret_pass) {
                                            // Newly locked in another tab: purge plaintext in this tab immediately
                                            tabsData[tid].content = '';
                                            tabsData[tid].lock_epoch = Math.max(Number(tabsData[tid].lock_epoch) || 0, Number(incomingTab.lock_epoch) || 0) || Date.now();
                                        }
                                    }
                                }
                            }
                            for (let existingTid in tabsData) {
                                if (!data.tabs[existingTid] && !dirtyTabIds.has(existingTid)) {
                                    qpEditorHistory.delete(existingTid);
                                    delete tabsData[existingTid];
                                }
                            }
                            ensureTabOrder();
                            if (!tabsData[activeTabId]) {
                                activeTabId = tabOrder[0] || Object.keys(tabsData)[0] || 'main';
                                if (!tabsData[activeTabId]) {
                                    tabsData[activeTabId] = { name: 'main.txt', content: '', is_encrypted: false };
                                }
                                switchTab(activeTabId, true);
                            }
                            lastSavedTabsJSON = JSON.stringify(tabsData);
                            if (!isReadOnly) {
                                await persistTabsCache(token);
                            }
                            updateMultiPaneSelectors();
                            if (multiNoteMode === 2) loadMultiPaneContent(2);
                            scheduleNotesHomeRender();
                            syncNotesHomeNav();
                            if (noteMetaPopoverTabId) renderNoteMetaPopover();
                            if (typeof checkLockedTabUI === 'function') checkLockedTabUI(activeTabId);
                            if (tabsData[activeTabId] && editor && (!tabsData[activeTabId].is_secret || tabsData[activeTabId].secret_pass)) {
                                const isDraw = tabsData[activeTabId].name && tabsData[activeTabId].name.endsWith('.draw');
                                if (!isDraw && !isTypingInTab(activeTabId) && editor.value !== (tabsData[activeTabId].content || '')) {
                                    if (glitchInterval) stopCipherGlitchAnimation();
                                    const isFocused = (document.activeElement === editor);
                                    const start = editor.selectionStart;
                                    const end = editor.selectionEnd;
                                    editor.value = tabsData[activeTabId].content || '';
                                    if (isFocused) {
                                        const maxLen = editor.value.length;
                                        editor.setSelectionRange(Math.min(start, maxLen), Math.min(end, maxLen));
                                    }
                                    updatePreview();
                                    updateHUD();
                                }
                            }
                        }
                    } else if (data.type === 'polls_update') {
                        if (data.polls && typeof data.polls === 'object' && !isPollsDirty) {
                            workspacePolls = data.polls;
                            updatePreview();
                            if (multiNoteMode === 2 && multiPanePreviews.pane2) updateMultiPanePreview(2);
                        }
                    } else if (data.type === 'cursor_presence') {
                        if (data.cursor && data.senderId && data.senderId !== myDeviceId) {
                            const prev = peerCursorsData[data.senderId];
                            const isNewPeer = !prev;
                            peerCursorsData[data.senderId] = {
                                pos: data.cursor.pos,
                                name: data.cursor.name,
                                pubKey: data.cursor.pubKey,
                                tabId: data.cursor.tabId,
                                avatar: data.cursor.avatar,
                                speaking: !!data.cursor.speaking,
                                deviceInstanceId: data.cursor.deviceInstanceId || (prev && prev.deviceInstanceId) || null,
                                tabInstanceId: data.senderTabInstance || (prev && prev.tabInstanceId) || null,
                                deviceSig: data.cursor.deviceSig || (prev && prev.deviceSig) || null,
                                isMobile: !!(data.cursor.isMobile || (prev && prev.isMobile)),
                                heartbeatCount: ((prev && prev.heartbeatCount) || 0) + 1,
                                lastFlareTime: (prev && prev.lastFlareTime) || 0,
                                lastLaserTime: (prev && prev.lastLaserTime) || 0,
                                timestamp: data.cursor.timestamp || Date.now(),
                                lastSeenLocalTime: Date.now(),
                                isLocalTab: true
                            };
                            const tabId = data.cursor.tabId || 'main';
                            const isVisibleInPane1 = (tabId === activeTabId);
                            const isVisibleInPane2 = (multiNoteMode === 2 && multiPaneTabs.pane2 === tabId);
                            if (isVisibleInPane1 || isVisibleInPane2) {
                                renderPeerCursor(data.senderId, data.cursor.pos, data.cursor.name, tabId);
                            } else {
                                removePeerCursor(data.senderId);
                                if (data.cursor.tabId && (data.cursor.typing || data.cursor.isTyping)) {
                                    triggerTabRemoteActivity(data.cursor.tabId);
                                }
                            }
                            if (typeof updatePresenceUI === 'function') updatePresenceUI();
                            if (isNewPeer && typeof syncMyCursor === 'function') syncMyCursor();
                        }
                    } else if (data.type === 'peer_disconnect') {
                        if (data.senderId && data.senderId !== myDeviceId) {
                            removePeerCursor(data.senderId);
                            delete peerCursorsData[data.senderId];
                            if (typeof updatePresenceUI === 'function') updatePresenceUI();
                        }
                    } else if (data.type === 'laser_presence') {
                        if (data.senderId && data.senderId !== myDeviceId) {
                            if (data.laser && data.laser.active) {
                                const lTab = data.laser.tabId || (peerCursorsData[data.senderId] ? peerCursorsData[data.senderId].tabId : 'main');
                                const lx = typeof data.laser.x === 'number' ? data.laser.x : null;
                                const ly = typeof data.laser.y === 'number' ? data.laser.y : null;
                                const now = Date.now();
                                if (lx !== null && ly !== null) {
                                    if (!remoteLasers[data.senderId]) {
                                        remoteLasers[data.senderId] = {
                                            x: lx, y: ly, targetX: lx, targetY: ly,
                                            normalized: !!data.laser.normalized,
                                            trail: [],
                                            color: data.laser.color || getPeerColor(data.senderId).color,
                                            name: data.laser.name || 'Collaborator',
                                            tabId: lTab,
                                            active: true,
                                            opacity: 1,
                                            lastUpdate: now
                                        };
                                    } else {
                                        const rl = remoteLasers[data.senderId];
                                        rl.targetX = lx; rl.targetY = ly;
                                        rl.normalized = !!data.laser.normalized;
                                        rl.color = data.laser.color || rl.color;
                                        rl.name = data.laser.name || rl.name;
                                        rl.tabId = lTab;
                                        rl.active = true;
                                        rl.opacity = 1;
                                        rl.lastUpdate = now;
                                    }
                                    if (typeof startLaserLoop === 'function') startLaserLoop();
                                }
                            } else {
                                delete remoteLasers[data.senderId];
                            }
                        }
                    } else if (data.type === 'whiteboard_stroke') {
                        const activeT = tabsData[activeTabId];
                        if (data.stroke && data.tabId === activeTabId && activeT && (!activeT.is_secret || activeT.secret_pass)) {
                            drawRemoteStrokeBatch(data.stroke);
                        }
                    } else if (data.type === 'voice_audio_chunk') {
                        if (data.samples && typeof playRemoteVoiceChunk === 'function') {
                            playRemoteVoiceChunk(data);
                        }
                    } else if (data.type === 'voice_audio_stop') {
                        if (typeof handleRemoteVoiceStop === 'function') {
                            handleRemoteVoiceStop(data);
                        }
                    } else if (data.type === 'dm_message') {
                        if (data.chatKey && data.dmObj) {
                            if (!globalDms[data.chatKey]) globalDms[data.chatKey] = [];
                            if (!globalDms[data.chatKey].some(m => m.id === data.dmObj.id)) {
                                globalDms[data.chatKey].push(data.dmObj);
                                if (typeof calculateUnread === 'function') calculateUnread(globalDms);
                                if (typeof renderChat === 'function') renderChat();
                            }
                        }
                    } else if (data.type === 'request_initial_sync') {
                        const hasAuthoritativeLocalData = hasLoadedInitialCloudSnapshot || !!lastSavedTabsJSON || tabsContentDirty;
                        if (hasAuthoritativeLocalData && tabsData && Object.keys(tabsData).length > 0) {
                            broadcastLocalSync({
                                type: 'tabs_structure',
                                tabs: tabsData,
                                tab_order: [...tabOrder],
                                senderId: myDeviceId
                            });
                        }
                        if (typeof syncMyCursor === 'function') syncMyCursor();
                    }
                } catch(err) {
                    window.__lastLocalSyncError = err.message + '\n' + err.stack;
                }
            };

            broadcastLocalSync({
                type: 'request_initial_sync',
                senderId: myDeviceId
            });
            setTimeout(() => {
                if (typeof syncMyCursor === 'function') syncMyCursor();
                if (typeof updatePresenceUI === 'function') updatePresenceUI();
            }, 50);
        } catch (e) {
            console.warn("BroadcastChannel initialization warning:", e);
        }
    }

    function broadcastLocalSync(msg) {
        if (!localSyncChannel || isDuressUnlocked || isBurnMode) return;
        try {
            if (msg.type === 'tab_content') {
                const tab = tabsData[msg.tid];
                if (!tab) return;
                if (tab.is_secret) {
                    const sealedContent = encryptSecretTabContent(msg.content || '', tab.secret_pass);
                    if (!sealedContent) return;
                    msg = { type: 'tab_content', tid: msg.tid, sealedContent };
                }
            }
            msg.senderTabInstance = myTabInstanceId;
            msg.senderId = myDeviceId;
            // Always sanitize tabs_structure payloads so secret_pass never crosses BroadcastChannel
            if (msg.type === 'tabs_structure' && msg.tabs) {
                msg = { ...msg, tabs: sanitizeTabsSnapshotSync(msg.tabs) };
            }
            localSyncChannel.postMessage(msg);
        } catch(e) {}
    }

    // --- Unified Presence UI Engine (Keeps Online Badges & Collaborator Bubbles in 100% Real-Time Sync) ---
    const lastSeenRemoteCursorTs = {}; // cid -> last seen remote c.timestamp

    function deduplicatePeerCursors(now) {
        const cids = Object.keys(peerCursorsData);
        if (cids.length <= 1) return;

        // Deduplicate ONLY true same-device/same-tab ghost instances (never kick distinct mobile users on identical phone models!)
        const byIdentityKey = new Map();
        for (const cid of cids) {
            if (cid === myDeviceId) continue;
            const c = peerCursorsData[cid];
            if (!c || c.isLocalTab) continue;

            const keys = [];
            if (c.isMobile) {
                // On mobile, one physical device shares one deviceInstanceId (QR handoff / tab reload)
                if (c.deviceInstanceId) keys.push('minst:' + c.deviceInstanceId);
            } else {
                // On desktop, include tabInstanceId when present so secondary desktop tabs are preserved for remote peers
                if (c.deviceInstanceId) {
                    keys.push('dinst:' + c.deviceInstanceId + (c.tabInstanceId ? ':' + c.tabInstanceId : ''));
                }
            }

            for (const k of keys) {
                if (!byIdentityKey.has(k)) {
                    byIdentityKey.set(k, cid);
                } else {
                    const existingCid = byIdentityKey.get(k);
                    if (existingCid === cid) continue;
                    const existing = peerCursorsData[existingCid];
                    if (!existing) {
                        byIdentityKey.set(k, cid);
                        continue;
                    }

                    const cTime = (c.lastSeenLocalTime || 0);
                    const exTime = (existing.lastSeenLocalTime || 0);
                    const cRemote = (c.timestamp || 0);
                    const exRemote = (existing.timestamp || 0);
                    const cIsNewer = (cTime !== exTime) ? (cTime > exTime) : (cRemote >= exRemote);
                    const staleCid = cIsNewer ? existingCid : cid;
                    const keepCid = cIsNewer ? cid : existingCid;

                    removePeerCursor(staleCid);
                    delete peerCursorsData[staleCid];
                    delete lastSeenRemoteCursorTs[staleCid];
                    byIdentityKey.set(k, keepCid);
                    for (const [mapKey, mapVal] of byIdentityKey.entries()) {
                        if (mapVal === staleCid) {
                            byIdentityKey.set(mapKey, keepCid);
                        }
                    }

                    if (db && currentToken && !isBurnMode && !isReadOnly && !isDuressUnlocked) {
                        try {
                            const delPayload = {};
                            delPayload[`cursors.${staleCid}`] = firebase.firestore.FieldValue.delete();
                            liveWriter().update(delPayload).catch(() => {});
                        } catch(e) {}
                    }
                    if (staleCid === cid) break;
                }
            }
        }
    }

    let activePortalTooltip = null;
    function hidePortalPeerTooltip() {
        if (activePortalTooltip && activePortalTooltip.parentNode) {
            activePortalTooltip.remove();
        }
        activePortalTooltip = null;
    }

    function showPortalPeerTooltip(anchorEl, name, color, actionText, isUnread) {
        hidePortalPeerTooltip();
        if (!anchorEl) return;
        const rect = anchorEl.getBoundingClientRect();
        const tip = document.createElement('div');
        tip.className = 'peer-tooltip peer-tooltip-portal';
        tip.style.left = `${Math.max(70, Math.min(window.innerWidth - 70, rect.left + rect.width / 2))}px`;
        tip.style.top = `${Math.max(40, rect.top - 10)}px`;

        const nameSpan = document.createElement('span');
        nameSpan.className = 'peer-tooltip-name';
        nameSpan.style.color = color;
        nameSpan.textContent = name;

        const actionSpan = document.createElement('span');
        actionSpan.className = 'peer-tooltip-action';
        if (isUnread) {
            actionSpan.style.color = '#ff0055';
            actionSpan.style.fontWeight = '700';
        }
        actionSpan.textContent = actionText;

        tip.appendChild(nameSpan);
        tip.appendChild(actionSpan);
        document.body.appendChild(tip);
        activePortalTooltip = tip;
    }

    function updatePresenceUI() {
        const activeUsers = new Map();
        activeUsers.set(myDeviceId, { name: myUsername, avatar: myAvatarUrl, speaking: isVoiceTransmitting });

        const now = Date.now();
        deduplicatePeerCursors(now);

        for (let cid in peerCursorsData) {
            if (cid === myDeviceId) continue;
            const c = peerCursorsData[cid];
            if (!c) continue;
            // Prune if inactive for more than 35 seconds using local monotonic reception time (immune to clock skew)
            const lastActive = c.lastSeenLocalTime || c.timestamp || 0;
            if (now - lastActive > 35000) {
                const wasLocalTab = !!c.isLocalTab;
                removePeerCursor(cid);
                delete peerCursorsData[cid];
                delete lastSeenRemoteCursorTs[cid];
                delete unreadMessages[cid];
                if (!wasLocalTab && db && currentToken && !isBurnMode && !isReadOnly && !isDuressUnlocked) {
                    try {
                        const delPayload = {};
                        delPayload[`cursors.${cid}`] = firebase.firestore.FieldValue.delete();
                        liveWriter().update(delPayload).catch(() => {});
                    } catch(e) {}
                }
                continue;
            }
            activeUsers.set(cid, {
                name: c.name || 'Anon',
                avatar: c.avatar || '',
                speaking: !!c.speaking,
                pubKey: c.pubKey
            });
        }

        // Prune disconnected peers from remote lasers
        for (let cid in remoteLasers) {
            if (!activeUsers.has(cid)) {
                delete remoteLasers[cid];
            }
        }

        // Notify if currently open DM chat peer disconnected
        if (activeChatId && !activeUsers.has(activeChatId) && dmWindow && !dmWindow.classList.contains('hidden')) {
            const dmTitleEl = document.getElementById('dm-title');
            if (dmTitleEl && !dmTitleEl.textContent.includes('(Offline)')) {
                dmTitleEl.textContent = dmTitleEl.textContent + ' (Offline)';
            }
        }

        currentActiveUsers = activeUsers;
        if (typeof updateWormholePeersUI === 'function') {
            updateWormholePeersUI();
        }
        if (typeof renderCollaboratorsModal === 'function' && collaboratorsModal && !collaboratorsModal.classList.contains('hidden')) {
            renderCollaboratorsModal();
        }

        const totalCount = activeUsers.size;
        if (onlineCountText) {
            onlineCountText.innerText = totalCount === 1 ? '1 Online' : `${totalCount} Online`;
        }

        let totalUnread = 0;
        for (let cid in unreadMessages) {
            if (activeUsers.has(cid)) {
                totalUnread += (unreadMessages[cid] || 0);
            }
        }
        if (onlineCountBadge) {
            onlineCountBadge.classList.toggle('has-unread-dms', totalUnread > 0);
        }

        if (peerAvatarsList) {
            const sigParts = [];
            activeUsers.forEach((user, cid) => {
                if (cid === myDeviceId) return;
                sigParts.push(`${cid}|${user.name}|${user.avatar}|${user.speaking ? 1 : 0}|${unreadMessages[cid] || 0}`);
            });
            const renderSig = sigParts.join(';;');

            if (peerAvatarsList.dataset.renderedSig !== renderSig) {
                peerAvatarsList.dataset.renderedSig = renderSig;
                peerAvatarsList.innerHTML = '';
                hidePortalPeerTooltip();

                activeUsers.forEach((user, cid) => {
                    if (cid === myDeviceId) return;
                    const colorObj = getPeerColor(cid);
                    const unreadCount = unreadMessages[cid] || 0;
                    const actionText = unreadCount > 0
                        ? `💬 ${unreadCount} new message${unreadCount > 1 ? 's' : ''}`
                        : (user.speaking ? '🔊 Speaking...' : '💬 Click to DM');

                    const wrap = document.createElement('div');
                    wrap.className = 'peer-avatar-wrapper';
                    wrap.setAttribute('data-cid', cid);
                    wrap.setAttribute('data-name', user.name);
                    wrap.title = `${user.name} (Click to DM)`;

                    const bubble = document.createElement('div');
                    bubble.className = 'peer-avatar-bubble' + (user.speaking ? ' speaking' : '');
                    bubble.style.borderColor = colorObj.color;
                    renderAvatarIntoElement(bubble, user.avatar);
                    wrap.appendChild(bubble);

                    if (unreadCount > 0) {
                        const dot = document.createElement('span');
                        dot.className = 'peer-unread-dot';
                        dot.title = `${unreadCount} new message${unreadCount > 1 ? 's' : ''}`;
                        wrap.appendChild(dot);
                    }

                    wrap.addEventListener('mouseenter', () => {
                        showPortalPeerTooltip(wrap, user.name, colorObj.color, actionText, unreadCount > 0);
                    });
                    wrap.addEventListener('mouseleave', hidePortalPeerTooltip);
                    wrap.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        hidePortalPeerTooltip();
                        window.openChat(cid, user.name);
                    });

                    peerAvatarsList.appendChild(wrap);
                });
            }
        }
    }

    // --- Unified Departure & Mobile QR Handoff Cleanup ---
    let hiddenPresenceCleanupTimer = null;
    let lastHiddenTimestamp = 0;

    function removeMyCloudPresence(releasePrimaryLock = false) {
        if (typeof cursorBroadcastTimeout !== 'undefined' && cursorBroadcastTimeout) {
            clearTimeout(cursorBroadcastTimeout);
            cursorBroadcastTimeout = null;
        }
        if (releasePrimaryLock && isPrimaryDeviceTab && !isMobileDevice) {
            try {
                const rawLock = safeStorageGet('quickpad_primary_tab_lock', null);
                if (rawLock) {
                    const parsed = JSON.parse(rawLock);
                    if (parsed && parsed.tabId === myTabInstanceId) {
                        safeStorageRemove('quickpad_primary_tab_lock');
                    }
                }
            } catch(e) {}
        }
        broadcastLocalSync({
            type: 'peer_disconnect',
            senderId: myDeviceId
        });
        if (db && currentToken && !isBurnMode && !isReadOnly && !isDuressUnlocked) {
            try {
                const delPayload = {};
                if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue) {
                    delPayload[`cursors.${myDeviceId}`] = firebase.firestore.FieldValue.delete();
                    liveWriter().update(delPayload).catch(() => {});
                }
            } catch(e) {}
        }
    }

    function checkpointPendingLocalEdits() {
        if (!currentToken || !editor || isReadOnly || isBurnMode || isDuressUnlocked) return;
        if (!debounceTimeout && !tabsContentDirty && !dirtyTabIds.size
            && !metadataDirtyTabIds.size && !isTabOrderDirty) return;
        try {
            captureActiveEditorState();
            // This is a synchronous, encrypted local checkpoint only. The browser
            // may suspend before async writes complete, and a failed seal or full
            // storage must not erase the last good recovery copy.
            persistTabsCacheSync(currentToken);
        } catch (e) {
            // Leaving the page must not depend on a successful checkpoint.
        }
    }

    window.addEventListener('beforeunload', () => {
        checkpointPendingLocalEdits();
        removeMyCloudPresence(true);
    });
    window.addEventListener('pagehide', () => {
        checkpointPendingLocalEdits();
        removeMyCloudPresence(true);
    });

    // Heartbeat to keep collaborator presence in sync across tabs and cloud (tracked for clean burn teardown)
    let presenceHeartbeatInterval = setInterval(() => {
        if (isBurnMode || isDuressUnlocked) return;
        if (isPrimaryDeviceTab && !isMobileDevice) {
            safeStorageSet('quickpad_primary_tab_lock', JSON.stringify({ tabId: myTabInstanceId, devId: myDeviceId, ts: Date.now() }));
        }
        if (!document.hidden && document.visibilityState !== 'hidden') {
            if (typeof syncMyCursor === 'function') {
                syncMyCursor();
            }
        }
        if (typeof updatePresenceUI === 'function') {
            updatePresenceUI();
        }
    }, 3000);

    // Handle visibility transitions on mobile (QR scanner preview -> browser handoff, app switch) and desktop
    document.addEventListener('visibilitychange', () => {
        if (isBurnMode || isDuressUnlocked) return;
        if (document.visibilityState === 'hidden') {
            checkpointPendingLocalEdits();
            lastHiddenTimestamp = Date.now();
            if (typeof cursorBroadcastTimeout !== 'undefined' && cursorBroadcastTimeout) {
                clearTimeout(cursorBroadcastTimeout);
                cursorBroadcastTimeout = null;
            }
            if (isMobileDevice) {
                if (tabsContentDirty || dirtyTabIds.size > 0) {
                    saveWorkspace();
                }
                removeMyCloudPresence(false);
            } else {
                if (hiddenPresenceCleanupTimer) clearTimeout(hiddenPresenceCleanupTimer);
                hiddenPresenceCleanupTimer = setTimeout(() => {
                    if (document.visibilityState === 'hidden') {
                        removeMyCloudPresence(false);
                    }
                }, 20000);
            }
        } else if (document.visibilityState === 'visible') {
            if (hiddenPresenceCleanupTimer) {
                clearTimeout(hiddenPresenceCleanupTimer);
                hiddenPresenceCleanupTimer = null;
            }
            if (isPrimaryDeviceTab && !isMobileDevice) {
                safeStorageSet('quickpad_primary_tab_lock', JSON.stringify({ tabId: myTabInstanceId, devId: myDeviceId, ts: Date.now() }));
            }
            if (typeof syncMyCursor === 'function') syncMyCursor(true);
            if (typeof updatePresenceUI === 'function') updatePresenceUI();
            if (tabsContentDirty || dirtyTabIds.size > 0) saveWorkspace();
            if (typeof syncPomodoroFromClock === 'function') syncPomodoroFromClock();
        }
    });

    window.addEventListener('pageshow', async (e) => {
        if (isBurnMode || isDuressUnlocked) return;
        if (document.visibilityState !== 'hidden') {
            if (typeof syncMyCursor === 'function') syncMyCursor(true);
            if (typeof updatePresenceUI === 'function') updatePresenceUI();
            if (e.persisted && currentToken && typeof setupRealtimeSync === 'function') {
                setupRealtimeSync(await chooseWorkspaceRef());
            }
        }
    });

    // --- Non-Blocking Real-Time 3-Way Concurrent Merge Engine ---
    // The merge functions live in sync-engine.js (window.QPSync).
    function commonPrefixLength(a, b) { return QPSync.commonPrefixLength(a, b); }
    function isUsableMergeBase(base, local, remote) { return QPSync.isUsableMergeBase(base, local, remote); }
    function computeChange(oldStr, newStr) { return QPSync.computeChange(oldStr, newStr); }
    function mergeConcurrentEdits(base, local, remote, localCursor = 0) {
        return QPSync.mergeConcurrentEdits(base, local, remote, localCursor);
    }
    function mergeRemoteSnapshot(tid, base, local, remote, localCursor, memo) {
        return QPSync.mergeRemoteSnapshot(tid, base, local, remote, localCursor, memo);
    }

    // Pick the text both clients last agreed on. A deletion removes characters
    // from the base, so a valid base does not need to appear inside the new
    // local or remote text. Trust the base captured at edit start and the last
    // observed cloud body; a shared prefix is only the last fallback.
    function pickMergeBase(tid, local, remote) {
        const acked = lastSyncedServerTabs[tid] && typeof lastSyncedServerTabs[tid].content === 'string'
            ? lastSyncedServerTabs[tid].content
            : undefined;
        const previous = lastRemoteTabs[tid];
        const capturedBase = editBaseTabs[tid];
        if (local && remote) {
            let base = '';
            // The text captured when this local edit began is the exact base
            // for a three-way merge. It can be longer than the new text after
            // a deletion, so do not require it to be a substring.
            if (capturedBase !== undefined && capturedBase !== '') {
                base = capturedBase;
            } else if (previous !== undefined && previous !== '') {
                if (lastRemoteWasOwnSave[tid]) {
                    // lastRemoteTabs is this device's own latest body. An older
                    // body this device sent earlier is stale and must not win
                    // over newer local text.
                    const remoteWasSentByUs = (lastSentBodyKeys[tid] || [])
                        .includes(contentFingerprint(remote));
                    const beforeOwnSave = previousOwnSaveBases[tid];
                    if (remoteWasSentByUs && remote !== previous) {
                        base = remote;
                    } else if (remote === previous) {
                        base = previous;
                    } else if (remote.includes(previous)) {
                        // A remote that also holds the body from before our save
                        // was built on that older text. Merge against it so a
                        // deletion on this device is not undone.
                        base = (beforeOwnSave !== undefined && beforeOwnSave !== '' &&
                            remote.includes(beforeOwnSave))
                            ? beforeOwnSave
                            : previous;
                    } else if (beforeOwnSave !== undefined && beforeOwnSave !== '') {
                        base = beforeOwnSave;
                    } else {
                        // Two clients made their first save at the same time.
                        // There is no shared ancestor: keep both texts.
                        base = '';
                    }
                } else {
                    base = previous;
                }
            } else if (acked !== undefined && acked !== '') {
                base = acked;
            }
            if (!isUsableMergeBase(base, local, remote)) base = '';
            if (!base) {
                const shared = commonPrefixLength(local, remote);
                if (shared > 0) base = local.slice(0, shared);
            }
            return base;
        }
        if (acked !== undefined) return acked;
        if (previous !== undefined) return previous;
        if (capturedBase !== undefined) return capturedBase;
        return '';
    }

    // --- Unified Zero-Trace Burn Teardown ---
    async function purgeWorkspaceCloudData() {
        if (!db || !liveDocId || isReadOnly || isDuressUnlocked) return false;
        // Keep cleanup scoped to this workspace even if a snapshot triggers teardown.
        const cleanupId = liveDocId;
        if (deriveLiveDocId(currentToken,urlKey) !== cleanupId) return false;
        const cleanupCredential = writeCredential('live',currentToken,urlKey);
        let complete = true;
        // Show the burned state to every connected peer first. The tombstone
        // contains no note content; the old ciphertext is removed below.
        try {
            // A page that never opened the share panel still has to clear the
            // workspace and per-note view snapshots. Recover their keys from
            // the live document first.
            const noteViewKeysToClear = new Set();
            try {
                const keySnap = await db.collection("workspaces").doc(liveDocId).get();
                const liveData = keySnap.exists ? (keySnap.data() || {}) : {};
                if (!viewKey && typeof liveData.view_key === 'string' && liveData.view_key) {
                    const openedViewKey = openWorkspaceContent(liveData.view_key);
                    if (openedViewKey) viewKey = openedViewKey;
                }
                const cloudNoteViews = (liveData.note_views && typeof liveData.note_views === 'object') ? liveData.note_views : {};
                for (const vtid of Object.keys(cloudNoteViews)) {
                    const sealed = cloudNoteViews[vtid];
                    if (typeof sealed !== 'string' || !sealed) continue;
                    try {
                        const plain = openWorkspaceContent(sealed);
                        if (!plain) continue;
                        const info = JSON.parse(plain);
                        if (info && typeof info.key === 'string' && info.key) noteViewKeysToClear.add(info.key);
                    } catch (e) {}
                }
            } catch (e) {}
            for (const tid of Object.keys(noteViews)) {
                if (noteViews[tid] && noteViews[tid].key) noteViewKeysToClear.add(noteViews[tid].key);
            }
            if (liveDocId !== cleanupId) return false;
            await liveWriter().set({
                burned: true,
                tabs: {},
                tab_order: [],
                cursors: {},
                dms: {},
                polls: {},
                wormhole: null,
                updated_at: Date.now()
            });
            // View snapshots must not outlive the live note.
            if (viewKey) noteViewKeysToClear.add(viewKey);
            for (const keyToClear of noteViewKeysToClear) {
                if (liveDocId !== cleanupId) return false;
                try { await eraseView(keyToClear); } catch { complete = false; }
            }
            noteViews = {};
            noteBurnAt = {};
            noteBurnDirty = false;
            lastSentBurnManifest = {};
        } catch(e) {
            complete = false;
            console.warn('Burn: could not write the tombstone', e);
        }
        // Firestore does not delete subcollections with the parent document.
        // Delete every stroke in pages, not only the first 200.
        let cleared = false;
        for (let attempt = 0; attempt < 3 && !cleared; attempt++) {
            try {
                while (true) {
                    const snap = await db.collection("workspaces").doc(cleanupId).collection("strokes").limit(400).get();
                    if (!snap || snap.empty) break;
                    const batch = db.batch();
                    addReceipt(batch,cleanupId,cleanupCredential);
                    snap.docs.forEach(d => batch.delete(d.ref));
                    await batch.commit();
                    if (snap.size < 400) break;
                }
                cleared = true;
            } catch(e) {
                complete = false;
                console.warn('Burn: stroke cleanup attempt failed', attempt + 1, e);
                await new Promise(r => setTimeout(r, 400));
            }
        }
        return complete;
    }

    let hasRenderedBurnScreen = false;
    function teardownBurnedWorkspace(token, subtitle = "This workspace reached its expiration timer or was deleted. Its live content was removed. Host backups may keep older copies for their retention period.") {
        qpEditorHistory.clear();
        if (hasRenderedBurnScreen) return;
        hasRenderedBurnScreen = true;
        document.body.classList.remove('qp-covered');
        cancelPendingStorageWrites();
        isBurnMode = true;
        if (QP && typeof QP.clearCache === 'function') QP.clearCache();
        for (const k of Object.keys(lastWireCiphertext)) delete lastWireCiphertext[k];

        if (unsubscribeWorkspace) { try { unsubscribeWorkspace(); } catch(e) {} unsubscribeWorkspace = null; }
        if (strokesUnsubscribe) { try { strokesUnsubscribe(); } catch(e) {} strokesUnsubscribe = null; }
        if (localSyncChannel) { try { localSyncChannel.close(); } catch(e) {} localSyncChannel = null; }
        if (presenceHeartbeatInterval) { clearInterval(presenceHeartbeatInterval); presenceHeartbeatInterval = null; }
        if (typeof workspaceHeartbeatInterval !== 'undefined' && workspaceHeartbeatInterval) { clearInterval(workspaceHeartbeatInterval); workspaceHeartbeatInterval = null; }
        if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
        if (debounceTimeout) { clearTimeout(debounceTimeout); debounceTimeout = null; }
        if (saveMaxWaitTimer) { clearTimeout(saveMaxWaitTimer); saveMaxWaitTimer = null; }
        if (cursorBroadcastTimeout) { clearTimeout(cursorBroadcastTimeout); cursorBroadcastTimeout = null; }
        if (isVoiceActive) { try { stopVoice(); } catch(e) {} }
        if (isDictating) { try { stopDictation(); } catch(e) {} }

        if (token) {
            [
                'quickpad_last_active_hash',
                'quickpad_active_hash',
                'quickpad_last_active_token',
                'quickpad_last_active_hash_enc',
                `qp_cached_${token}`,
                `qp_active_tab_${token}`,
                `quickpad_promotion_${token}`,
                `quickpad_cached_tabs_${token}`,
                `quickpad_active_tab_${token}`,
                `quickpad_tab_order_${token}`,
                `quickpad_multi_note_${token}`,
                `quickpad_priv_${token}`,
                `quickpad_pub_${token}`
            ].forEach(k => safeStorageRemove(k));
            safeStorageRemove('quickpad_backup_' + token);
            vaultDelete('versions_' + token).catch(() => {});
            vaultDelete('dm_' + token).catch(() => {});
            safeSessionRemove('quickpad_active_hash');
            safeSessionRemove('quickpad_last_active_hash');
            try {
                const recents = JSON.parse(safeStorageGet('quickpad_recents', '[]'));
                if (Array.isArray(recents)) {
                    const cleaned = recents.filter(r => r && r.token && r.token !== token);
                    safeStorageSet('quickpad_recents', JSON.stringify(cleaned));
                }
                recentWorkspaceCache = recentWorkspaceCache.filter(r => r && r.token !== token);
            } catch(e) {}
        }

        try { window.history.replaceState({}, '', getAppBaseUrl()); } catch(e) {}
        document.body.innerHTML = `
            <div style='height:100vh;height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#050811;color:#fff;padding:20px;box-sizing:border-box;'>
                <div class='splash-badge' style='margin-bottom:15px;color:#ff0055;border-color:rgba(255,0,85,0.4);'>ZERO-TRACE ACTIVE</div>
                <h1 class='glitch-text' data-text='WORKSPACE BURNED' style='color:#ff0055;text-shadow:0 0 24px rgba(255,0,85,0.6);margin-bottom:20px;text-align:center;'>WORKSPACE BURNED</h1>
                <p style='color:#94a3b8;font-family:monospace;margin-bottom:30px;max-width:420px;text-align:center;'>${escapeHtml(subtitle)}</p>
                <button id="burned-create-new-btn" class="btn primary-action" style="font-size:1.05rem;padding:12px 28px;border-radius:10px;cursor:pointer;">Create New Pad</button>
            </div>`;
        const newPadBtn = document.getElementById('burned-create-new-btn');
        if (newPadBtn) {
            newPadBtn.addEventListener('click', startFreshPrivateWorkspace);
        }
    }

    function makeUniqueTabName(desiredName, excludeTid = null) {
        const clean = (desiredName || 'note.txt').trim() || 'note.txt';
        const existingLower = new Set();
        for (let k in tabsData) {
            if (k === excludeTid || !tabsData[k]) continue;
            if (tabsData[k].name) existingLower.add(tabsData[k].name.trim().toLowerCase());
        }
        if (!existingLower.has(clean.toLowerCase())) return clean;
        const extMatch = clean.match(/\.[^/.]+$/);
        const ext = extMatch ? extMatch[0] : '';
        const base = ext ? clean.slice(0, -ext.length) : clean;
        let num = 2;
        let candidate = `${base}-${num}${ext}`;
        while (existingLower.has(candidate.toLowerCase())) {
            num++;
            candidate = `${base}-${num}${ext}`;
        }
        return candidate;
    }

    // --- Real-Time Firestore Synchronization ---
    let hasLoadedInitialCloudSnapshot = false;

    // Read the live doc at the full link. If it does not exist yet and an old
    // bare-id workspace has tabs, listen to that copy until the first save
    // writes the live doc, then switch over.
    async function chooseWorkspaceRef() {
        const liveRef = liveWorkspaceRef();
        if (!liveRef || !db) return null;
        try {
            // Read both paths together. The live path is normally the only
            // document; the bare id is read for pre-split workspaces.
            const [liveSnap, legacySnap] = await Promise.all([
                liveRef.get(),
                db.collection('workspaces').doc(currentToken).get()
            ]);
            if (liveSnap.exists && liveSnap.data() && liveSnap.data().tabs) return liveRef;
            if (legacySnap.exists && legacySnap.data() && legacySnap.data().tabs) {
                migratingLegacyWorkspace = true;
                return legacySnap.ref;
            }
        } catch (e) {}
        return liveRef;
    }

    function setupRealtimeSync(workspaceRef) {
        if (!db || !workspaceRef || isDuressUnlocked || isBurnMode) return;
        if (unsubscribeWorkspace) unsubscribeWorkspace();
        hasLoadedInitialCloudSnapshot = false;
        activeWorkspaceRef = workspaceRef;
        initStrokesListener();

        // Immediately announce presence to Firestore upon room connection (only if tab is actively visible)
        setTimeout(() => {
            if (typeof syncMyCursor === 'function' && !document.hidden && document.visibilityState !== 'hidden') {
                syncMyCursor(true);
            }
        }, 80);
        
        let snapshotQueue = Promise.resolve();
        try {
            unsubscribeWorkspace = workspaceRef.onSnapshot((docSnap) => {
                // Serialize async snapshot handling so an older snapshot suspended on PBKDF2/cache
                // can never resume later and overwrite a newer snapshot's state.
                snapshotQueue = snapshotQueue.then(async () => {
                try {
                    if (isDuressUnlocked || isBurnMode) return;
                    if (docSnap && docSnap.exists) {
                        const data = docSnap.data();
                        if (data && !isReadOnly && !viewKey && typeof data.view_key === 'string') {
                            const openedKey = openWorkspaceContent(data.view_key);
                            if (openedKey) viewKey = openedKey;
                        }

                        // Tab names travel encrypted; restore them before any comparison or render.
                        if (data && data.tabs) {
                            for (const nameTid of Object.keys(data.tabs)) {
                                const nameTab = data.tabs[nameTid];
                                if (nameTab && typeof nameTab.name === 'string') nameTab.name = openTabName(nameTab.name);
                                // Metadata is a separate sealed envelope. Decrypt it here
                                // so every load path below can treat it as plain local data.
                                if (nameTab && typeof nameTab.meta === 'string' && nameTab.meta) {
                                    const openMeta = readSealedNoteMeta(nameTab.meta);
                                    if (openMeta) nameTab.meta = openMeta;
                                    else delete nameTab.meta;
                                }
                            }
                        }

                        const isInitialLoad = !hasLoadedInitialCloudSnapshot;
                        hasLoadedInitialCloudSnapshot = true;
                        if (pendingCloudSaveAfterInit) {
                            pendingCloudSaveAfterInit = false;
                            setTimeout(() => {
                                if (typeof scheduleWorkspaceSave === 'function') scheduleWorkspaceSave();
                            }, 50);
                        }

                        // View link expiry and per-note view links travel with the
                        // live document. Keys stay sealed with the workspace key.
                        if (data && !isReadOnly) {
                            if (typeof data.view_key === 'string' && data.view_key) {
                                const openedKeyNow = openWorkspaceContent(data.view_key);
                                if (openedKeyNow && openedKeyNow !== viewKey) {
                                    viewKey = openedKeyNow;
                                    viewLinkGeneration++;
                                    viewExpiryLocalPending = false;
                                }
                            }
                            if (isInitialLoad || !viewExpiryLocalPending) {
                                const nextExpire = Number(data.view_expires_at) || 0;
                                const nextViewExpiresAt = nextExpire > 0 ? nextExpire : null;
                                if (nextViewExpiresAt !== viewExpiresAt) {
                                    viewExpiresAt = nextViewExpiresAt;
                                }
                                if (shareModal && !shareModal.classList.contains('hidden')) syncShareExpirySelectFromState();
                            }
                            const nextNoteViews = {};
                            const cloudNoteViews = (data.note_views && typeof data.note_views === 'object') ? data.note_views : {};
                            for (const vtid of Object.keys(cloudNoteViews)) {
                                const sealed = cloudNoteViews[vtid];
                                if (typeof sealed !== 'string' || !sealed) continue;
                                try {
                                    const plain = openWorkspaceContent(sealed);
                                    if (!plain) continue;
                                    const info = JSON.parse(plain);
                                    if (info && typeof info.key === 'string' && info.key) {
                                        nextNoteViews[vtid] = { key: info.key, expiresAt: Number(info.expires_at) || null };
                                    }
                                } catch (e) {}
                            }
                            if (noteViewsPending === 0 && JSON.stringify(nextNoteViews) !== JSON.stringify(noteViews)) {
                                noteViews = nextNoteViews;
                                if (notesHomeOpen) scheduleNotesHomeRender();
                                if (noteMetaPopoverTabId) renderNoteMetaPopover();
                                if (noteShareModalTid) renderNoteShareModal();
                            }
                        }

                        // Check if burned or expired
                        if (data.burned || (data.expires_at && Date.now() > data.expires_at)) {
                            if (data.expires_at && Date.now() > data.expires_at && !data.burned && !isReadOnly && !isDuressUnlocked) {
                                const tokenToClear = currentToken;
                                purgeWorkspaceCloudData().then(ok => {
                                    if (currentToken === tokenToClear) teardownBurnedWorkspace(tokenToClear, ok ? undefined :
                                        'The timer expired. Cloud cleanup could not be confirmed.');
                                });
                                return;
                            }
                            teardownBurnedWorkspace(currentToken);
                            return;
                        }

                        // Handle active self-destruct timer countdown in HUD
                        if (data.expires_at) {
                            startHudCountdown(data.expires_at);
                        } else {
                            if (hudTimerBadge) hudTimerBadge.classList.add('hidden');
                            if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
                            if (timerBtn && timerBtn.innerHTML !== '⏳ Set Self-Destruct Timer') {
                                timerBtn.innerHTML = '⏳ Set Self-Destruct Timer';
                            }
                        }

                        // Legacy password lock fallback
                        if (data.is_encrypted && !vaultPassword) {
                            vaultPassword = prompt("🔒 Legacy workspace: enter the Vault Password to decrypt:");
                            if (!vaultPassword) { window.location.href = getAppBaseUrl(); return; }
                            if (verifyDuressPin(vaultPassword)) {
                                enterDuressMode();
                                return;
                            }
                        }

                        // If snapshot is an echo of this tab's own recent write, update baseline & check for concurrent remote tab changes
                        const isSelfWriter = (data.last_writer === myDeviceId);
                        const serverLockManifest = (data.locked_tabs && typeof data.locked_tabs === 'object') ? data.locked_tabs : {};
                        if (data.locked_tabs && typeof data.locked_tabs === 'object') {
                            for (const manifestTid in serverLockManifest) {
                                const manifestEpoch = Number(serverLockManifest[manifestTid]) || 0;
                                if (manifestEpoch) lastLockManifest[manifestTid] = manifestEpoch;
                                else delete lastLockManifest[manifestTid];
                            }
                            for (const knownTid in lastLockManifest) {
                                if (!(knownTid in serverLockManifest)) delete lastLockManifest[knownTid];
                            }
                        }
                        let hasUnappliedServerChanges = false;
                        if (data.tabs) {
                            for (let tid in data.tabs) {
                                if (deletedTabIds.has(tid)) continue;
                                let sTabPre = data.tabs[tid];
                                if (!sTabPre) continue;
                                let content = sTabPre.content || '';
                                const isSecretPre = !!sTabPre.is_secret;
                                if (isSecretPre) {
                                    // Secret tabs are keyed by their own passphrase, never the vault key
                                    if (isSecretEnvelope(content) && tabsData[tid] && tabsData[tid].secret_pass) {
                                        const res = await decryptSecretTabContentAsync(content, tabsData[tid].secret_pass);
                                        if (res.ok) content = res.text;
                                    }
                                } else if (isEnvelopeContent(content)) {
                                    const dec = openWorkspaceContent(content);
                                    if (dec !== null) content = dec;
                                }
                                if (isSelfWriter) {
                                    const localTab = tabsData[tid];
                                    if (!localTab || localTab.name !== sTabPre.name || !!localTab.is_secret !== isSecretPre) {
                                        hasUnappliedServerChanges = true;
                                    } else if (isSecretPre && !localTab.secret_pass) {
                                        // Compare encrypted_blob for locked secret tabs so echo suppression isn't defeated
                                        if ((localTab.encrypted_blob || '') !== content) {
                                            hasUnappliedServerChanges = true;
                                        }
                                    } else {
                                        const localVal = localTab.content || '';
                                        const sentByMe = lastSentByMeTabs[tid];
                                        const normServer = content.replace(/\r\n/g, '\n');
                                        const normLocal = localVal.replace(/\r\n/g, '\n');
                                        if (normServer !== normLocal && (sentByMe === undefined || content !== sentByMe)) {
                                            hasUnappliedServerChanges = true;
                                        } else {
                                            lastSyncedServerTabs[tid] = { content: content };
                                        }
                                    }
                                    // A metadata-only write must also break echo suppression.
                                    if (localTab && sTabPre.meta && typeof sTabPre.meta === 'object' && !dirtyTabIds.has(tid)) {
                                        if (!noteMetaEquals(normalizeNoteMeta(localTab), sTabPre.meta)) {
                                            hasUnappliedServerChanges = true;
                                        }
                                    }
                                }
                            }
                        }

                        // Clear deletedTabIds entries that Firestore has confirmed removed
                        if (data.tabs) {
                            for (const delTid of Array.from(deletedTabIds)) {
                                if (!data.tabs[delTid]) deletedTabIds.delete(delTid);
                            }
                        }

                        // Synchronize workspace tabs
                        const hasMissingTabs = data.tabs && Object.keys(data.tabs).some(tid => !tabsData[tid] && !deletedTabIds.has(tid));
                        const hasRemoteDeletedTabs = data.tabs && Object.keys(data.tabs).length > 0 && Object.keys(tabsData).some(tid => !data.tabs[tid] && !dirtyTabIds.has(tid));
                        const hasOrderMismatch = !isTabOrderDirty && Array.isArray(data.tab_order) && data.tab_order.length > 0 && JSON.stringify(tabOrder) !== JSON.stringify(data.tab_order);
                        const shouldSyncTabs = (!isSelfWriter || isInitialLoad || hasMissingTabs || hasRemoteDeletedTabs || hasOrderMismatch || hasUnappliedServerChanges) && (data.tabs || data.content);
                        if (shouldSyncTabs) {
                            let tabsUpdated = false;
                            let drawTabAddedOrChanged = false;
                            if (!isTabOrderDirty && Array.isArray(data.tab_order) && data.tab_order.length > 0) {
                                if (JSON.stringify(tabOrder) !== JSON.stringify(data.tab_order)) {
                                    tabOrder = [...data.tab_order];
                                    tabsUpdated = true;
                                }
                            }
                            let serverTabs = {};
                            const rawServerTabs = data.tabs || (data.content ? { 'main': { name: 'main.txt', content: data.content, is_encrypted: data.is_encrypted } } : {});
                            for (let tid in rawServerTabs) {
                                if (deletedTabIds.has(tid) || !rawServerTabs[tid]) continue;
                                serverTabs[tid] = { ...rawServerTabs[tid] };
                            }

                            if (isInitialLoad && !isReadOnly) {
                                const savedActiveTab = safeStorageGet('quickpad_active_tab_' + currentToken, null);
                                if (savedActiveTab && serverTabs[savedActiveTab]) {
                                    activeTabId = savedActiveTab;
                                }
                            }
                            
                            // Decrypt all server tab contents safely
                            for (let tid in serverTabs) {
                                let sTab = serverTabs[tid];
                                let content = sTab.content || '';
                                // Keep the body as it arrived. Later lock decisions must use
                                // this sealed copy, never the plaintext this loop produces.
                                const sealedBody = sTab.is_secret ? content : '';
                                let openedWithLocalPass = false;
                                if (sTab.is_secret) {
                                    // Secret tabs are encrypted ONLY with secret_pass — skip vaultPassword
                                    if (isSecretEnvelope(content) && tabsData[tid] && tabsData[tid].secret_pass) {
                                        const decRes = await decryptSecretTabContentAsync(content, tabsData[tid].secret_pass);
                                        if (decRes.ok) { content = decRes.text; openedWithLocalPass = true; }
                                    }
                                } else if (isEnvelopeContent(content)) {
                                    const dec = openWorkspaceContent(content);
                                    if (dec !== null) content = dec;
                                }
                                sTab.sealed_body = sealedBody;
                                sTab.opened_with_local_pass = openedWithLocalPass;
                                serverTabs[tid].content = content;
                            }

                            // Non-destructive duplicate tab name disambiguation (never deletes tabs or wipes secret blobs!)
                            if (!isReadOnly && !isBurnMode && !isDuressUnlocked) {
                                const seenNamesLower = new Set();
                                const orderedIds = [...tabOrder.filter(id => serverTabs[id]), ...Object.keys(serverTabs).filter(id => !tabOrder.includes(id))];
                                orderedIds.forEach(tid => {
                                    const sName = (serverTabs[tid].name || 'note.txt').trim();
                                    const lower = sName.toLowerCase();
                                    if (seenNamesLower.has(lower)) {
                                        const extMatch = sName.match(/\.[^/.]+$/);
                                        const ext = extMatch ? extMatch[0] : '';
                                        const base = ext ? sName.slice(0, -ext.length) : sName;
                                        let suffixNum = 2;
                                        let disambiguated = `${base}-${suffixNum}${ext}`;
                                        while (seenNamesLower.has(disambiguated.toLowerCase())) {
                                            suffixNum++;
                                            disambiguated = `${base}-${suffixNum}${ext}`;
                                        }
                                        seenNamesLower.add(disambiguated.toLowerCase());
                                        serverTabs[tid].name = disambiguated;
                                        if (tabsData[tid]) {
                                            tabsData[tid].name = disambiguated;
                                            tabsUpdated = true;
                                        }
                                        dirtyTabIds.add(tid);
                                        tabsContentDirty = true;
                                        scheduleWorkspaceSave();
                                    } else {
                                        seenNamesLower.add(lower);
                                    }
                                });
                            }

                            // Process server tabs
                            for (let tid in serverTabs) {
                                let sTab = serverTabs[tid];
                                let content = sTab.content || '';
                                const isServerSecret = !!sTab.is_secret;
                                const sealedBody = isServerSecret ? String(sTab.sealed_body || '') : '';
                                const wasSealed = isServerSecret && isSecretEnvelope(sealedBody);
                                // True when this client opened the current sealed body with
                                // its held passphrase. A lock this client already holds the
                                // key for must not close the note again, and the plaintext
                                // must still merge with collaborator edits.
                                const openedWithLocalPass = !!(isServerSecret && sTab.opened_with_local_pass);
                                let isCiphertext = isServerSecret ? (wasSealed && !openedWithLocalPass) : isEnvelopeContent(content);
                                const manifestEpoch = Number(serverLockManifest[tid]) || 0;
                                const manifestLocked = manifestEpoch > 0 &&
                                    (!isServerSecret || !wasSealed || (Number(sTab.lock_epoch) || 0) < manifestEpoch);
                                const lockedNow = isServerSecret || manifestLocked;
                                const serverMeta = (sTab.meta && typeof sTab.meta === 'object') ? normalizeNoteMeta(sTab.meta) : null;
                                // Set below when the cloud body is an older save from
                                // this device. Declared here so the end of the loop can
                                // keep the newer sync base.
                                let isOwnHistoryBody = false;

                                if (!tabsData[tid]) { 
                                    const baseMeta = serverMeta || emptyNoteMeta();
                                    tabsData[tid] = { 
                                        name: sTab.name, 
                                        content: (isServerSecret && wasSealed) || manifestLocked ? '' : content, 
                                        encrypted_blob: wasSealed ? sealedBody : '',
                                        is_encrypted: sTab.is_encrypted || false, 
                                        is_secret: lockedNow,
                                        lock_epoch: lockedNow ? (Math.max(Number(sTab.lock_epoch) || 0, manifestEpoch) || Date.now()) : 0,
                                        pinned: baseMeta.pinned,
                                        pin_rev: baseMeta.pin_rev,
                                        color: baseMeta.color,
                                        color_rev: baseMeta.color_rev,
                                        labels: baseMeta.labels.slice(),
                                        label_revs: cloneNoteLabelRevs(baseMeta.label_revs),
                                        updated_at: 0,
                                        secret_pass: null
                                    }; 
                                    tabsUpdated = true;
                                    if (sTab.name && sTab.name.endsWith('.draw')) drawTabAddedOrChanged = true;
                                    if (tid === activeTabId) {
                                        if (typeof checkLockedTabUI === 'function') checkLockedTabUI(tid);
                                        if (!lockedNow || tabsData[tid].secret_pass) {
                                            const isDraw = sTab.name && sTab.name.endsWith('.draw');
                                            if (isDraw) {
                                                if (typeof updateViewVisibility === 'function') updateViewVisibility();
                                                loadWhiteboardFromTab(content);
                                            } else if (editor) {
                                                if (glitchInterval) stopCipherGlitchAnimation();
                                                editor.value = content;
                                                editor.readOnly = isReadOnly;
                                            }
                                        }
                                        updatePreview();
                                        updateHUD();
                                    }
                                    if (multiNoteMode === 2 && multiPaneTabs.pane2 === tid && multiPane2Editor) {
                                        loadMultiPaneContent(2);
                                    }
                                    if (!lockedNow) {
                                        lastRemoteTabs[tid] = content;
                                        lastRemoteWasOwnSave[tid] = false;
                                    }
                                } else {
                                    // Metadata is independent of lock state. A remote pin,
                                    // color or label is safe to apply while the body stays sealed.
                                    if (serverMeta) {
                                        const localMeta = normalizeNoteMeta(tabsData[tid]);
                                        if (!noteMetaEquals(localMeta, serverMeta)) {
                                            const mergedMeta = mergeNoteMeta(localMeta, serverMeta);
                                            if (applyNoteMetaToTab(tabsData[tid], mergedMeta)) tabsUpdated = true;
                                            if (!noteMetaEquals(mergedMeta, serverMeta)) {
                                                // Local pins or labels the server lacks are
                                                // kept and pushed. Only changed fields differ,
                                                // so an unseen remote edit is not dropped.
                                                metadataDirtyTabIds.add(tid);
                                                scheduleWorkspaceSave();
                                            }
                                        }
                                    } else {
                                        const localMeta = normalizeNoteMeta(tabsData[tid]);
                                        if (localMeta.pinned || localMeta.color || localMeta.labels.length) {
                                            metadataDirtyTabIds.add(tid);
                                            scheduleWorkspaceSave();
                                        }
                                    }
                                    // Fail closed for a tab locked in this session/session cache:
                                    // a plaintext payload (or an older sealed blob) can never
                                    // reopen it. Only a local unlock/remove-lock action may do
                                    // that, so a stale pre-lock snapshot cannot leak the note.
                                    const manifestEpoch = Number(serverLockManifest[tid]) || 0;
                                    const manifestLocked = manifestEpoch > 0 &&
                                        (!isServerSecret || !wasSealed || (Number(sTab.lock_epoch) || 0) < manifestEpoch);
                                    const localLocked = !!(tabsData[tid].is_secret && !tabsData[tid].secret_pass);
                                    const localLockEpoch = Number(tabsData[tid].lock_epoch) || 0;
                                    const locallyUnlocked = !!(tabsData[tid].is_secret && tabsData[tid].secret_pass);
                                    // A body decrypted with this client's own pass is not a
                                    // stale plaintext. Only a newer lock epoch may close an
                                    // unlocked note again; a same-epoch snapshot must not.
                                    const newerManifestLock = manifestEpoch > localLockEpoch;
                                    const serverLockEpoch = Number(sTab.lock_epoch) || 0;
                                    const serverUnlockEpoch = Number(sTab.unlock_epoch) || 0;
                                    const newerServerLock = serverLockEpoch > localLockEpoch;
                                    // An explicit remote "Remove Tab Password" carries an unlock_epoch
                                    // strictly newer than our lock epoch (and not superseded by a newer manifest lock).
                                    const remoteLockExplicitlyRemoved = !isServerSecret && !wasSealed &&
                                        serverUnlockEpoch > localLockEpoch && manifestEpoch <= serverUnlockEpoch;
                                    if (openedWithLocalPass) {
                                        // The current sealed body opened with the local pass.
                                        // Adopt the newest epoch so the same lock cannot close
                                        // this note, and keep the sealed body for any later
                                        // re-lock, reload or save.
                                        tabsData[tid].encrypted_blob = sealedBody;
                                        tabsData[tid].lock_epoch = Math.max(localLockEpoch, manifestEpoch, serverLockEpoch);
                                    }
                                    if (!openedWithLocalPass && !remoteLockExplicitlyRemoved && (localLocked ||
                                        (manifestLocked && (!locallyUnlocked || newerManifestLock)) ||
                                        (locallyUnlocked && newerServerLock))) {
                                        const localEpoch = Math.max(localLockEpoch, manifestEpoch, serverLockEpoch);
                                        const staleServerLock = manifestLocked || !isServerSecret || !wasSealed ||
                                            (localEpoch && (!serverLockEpoch || serverLockEpoch < localEpoch));
                                        if (staleServerLock) {
                                            if (!localLocked) {
                                                // The manifest or the server has a newer lock, or
                                                // this client has no local lock yet. Fail closed.
                                                tabsData[tid].is_secret = true;
                                                if (tabsData[tid].is_secret) qpEditorHistory.delete(tid);
                                                tabsData[tid].content = '';
                                                tabsData[tid].encrypted_blob = sealedBody || tabsData[tid].encrypted_blob || '';
                                                tabsData[tid].lock_epoch = localEpoch || Date.now();
                                                tabsData[tid].secret_pass = null;
                                                tabsUpdated = true;
                                                if (tid === activeTabId) {
                                                    if (editor) { editor.value = ''; editor.readOnly = true; }
                                                    if (typeof checkLockedTabUI === 'function') checkLockedTabUI(tid);
                                                }
                                                if (multiNoteMode === 2 && multiPaneTabs.pane2 === tid) {
                                                    loadMultiPaneContent(2);
                                                }
                                            }
                                            if (sTab.name && tabsData[tid].name !== sTab.name) {
                                                tabsData[tid].name = sTab.name;
                                                tabsUpdated = true;
                                            }
                                            lastSyncedServerTabs[tid] = { content: tabsData[tid].encrypted_blob || '' };
                                            continue;
                                        }
                                    }
                                    // A same-epoch plaintext, or a stale payload the server marks
                                    // as not secret (without an explicit newer unlock_epoch), must not
                                    // strip a lock this client already unlocked.
                                    if (locallyUnlocked && !remoteLockExplicitlyRemoved && (!isServerSecret || !wasSealed)) {
                                        lastSyncedServerTabs[tid] = { content: tabsData[tid].content || '' };
                                        continue;
                                    }
                                    const prevWasDraw = !!(tabsData[tid].name && tabsData[tid].name.endsWith('.draw'));
                                    const nowIsDraw = !!(sTab.name && sTab.name.endsWith('.draw'));
                                    if (tabsData[tid].name !== sTab.name) { 
                                        tabsData[tid].name = sTab.name; 
                                        tabsUpdated = true;
                                        if (prevWasDraw !== nowIsDraw) {
                                            drawTabAddedOrChanged = true;
                                            if (tid === activeTabId) {
                                                updateViewVisibility();
                                                if (nowIsDraw) {
                                                    if (editor) { editor.value = ''; editor.readOnly = true; }
                                                    loadWhiteboardFromTab(content);
                                                } else if (editor) {
                                                    editor.value = content;
                                                    editor.readOnly = isReadOnly;
                                                }
                                            }
                                        }
                                    }
                                    if (tabsData[tid].is_secret !== isServerSecret) {
                                        tabsData[tid].is_secret = isServerSecret;
                                        if (tabsData[tid].is_secret) qpEditorHistory.delete(tid);
                                        tabsUpdated = true;
                                        if (!isServerSecret) {
                                            tabsData[tid].secret_pass = null;
                                            tabsData[tid].encrypted_blob = null;
                                            tabsData[tid].lock_epoch = 0;
                                            tabsData[tid].unlock_epoch = serverUnlockEpoch;
                                            if (tid === activeTabId && typeof checkLockedTabUI === 'function') checkLockedTabUI(tid);
                                            if (multiNoteMode === 2 && multiPaneTabs.pane2 === tid) loadMultiPaneContent(2);
                                        } else {
                                            tabsData[tid].lock_epoch = Math.max(Number(tabsData[tid].lock_epoch) || 0, Number(sTab.lock_epoch) || 0) || Date.now();
                                        }
                                    }

                                    // If secret tab is still ciphertext after decryption attempt (locked or password changed remotely)
                                    if (isServerSecret && isCiphertext) {
                                        const knownPass = tabsData[tid].secret_pass;
                                        const localLockEpoch = Number(tabsData[tid].lock_epoch) || 0;
                                        const serverLockEpoch = Number(sTab.lock_epoch) || 0;
                                        const manifestLockEpoch = Number(serverLockManifest[tid]) || 0;
                                        // A snapshot can still carry the sealed body after this
                                        // client unlocked the note (in-flight initial snapshot,
                                        // own save echo, or a remote metadata edit). Keep the
                                        // local unlock unless the server has a newer lock epoch.
                                        const unlockedHere = !!knownPass &&
                                            localLockEpoch >= serverLockEpoch &&
                                            localLockEpoch >= manifestLockEpoch;
                                        if (unlockedHere) {
                                            // The sealed body is under the lock this client
                                            // already holds. Open it with the local password
                                            // so a collaborator edit is merged, not ignored.
                                            const reopened = await decryptSecretTabContentAsync(sealedBody || content, knownPass);
                                            if (reopened.ok) {
                                                content = reopened.text;
                                                isCiphertext = false;
                                                tabsData[tid].encrypted_blob = sealedBody || content;
                                            } else {
                                                tabsData[tid].encrypted_blob = sealedBody || content;
                                                lastSyncedServerTabs[tid] = { content: tabsData[tid].content || '' };
                                                continue;
                                            }
                                        } else {
                                            tabsData[tid].secret_pass = null;
                                            tabsData[tid].content = '';
                                            tabsData[tid].encrypted_blob = sealedBody || content;
                                            tabsData[tid].lock_epoch = Math.max(Number(tabsData[tid].lock_epoch) || 0, Number(sTab.lock_epoch) || 0) || Date.now();
                                            if (tid === activeTabId && typeof checkLockedTabUI === 'function') {
                                                checkLockedTabUI(tid);
                                            }
                                            if (multiNoteMode === 2 && multiPaneTabs.pane2 === tid) {
                                                loadMultiPaneContent(2);
                                            }
                                            lastSyncedServerTabs[tid] = { content: content };
                                            continue;
                                        }
                                    }

                                    let localContent = tabsData[tid].content || '';
                                    // A cloud body can be lost while the local cache
                                    // still holds the note. On the first snapshot, an
                                    // empty body is not a deletion to apply; keep the
                                    // cached text and re-upload it. This also covers
                                    // a user who types before the first snapshot.
                                    if (isInitialLoad && !isServerSecret && localContent && !content) {
                                        lastSyncedServerTabs[tid] = { content: '' };
                                        lastRemoteTabs[tid] = '';
                                        lastRemoteWasOwnSave[tid] = false;
                                        dirtyTabIds.add(tid);
                                        tabsContentDirty = true;
                                        scheduleWorkspaceSave();
                                        continue;
                                    }
                                    const isDirtyLocally = dirtyTabIds.has(tid);
                                    // A snapshot that still holds our own unacknowledged write
                                    // can show an older tab body from the local cache. Never
                                    // merge that body over newer local text. The acknowledged
                                    // snapshot carries the real cloud body.
                                    if (shouldDelayPendingBody({
                                        isSecret: isServerSecret,
                                        hasSecretPass: !!tabsData[tid].secret_pass,
                                        hasPendingWrites: docSnap.metadata.hasPendingWrites,
                                        isSelfWriter,
                                        isInitialLoad,
                                        content,
                                        localContent
                                    })) {
                                        // Test-only signal. Normal use never creates this array.
                                        if (typeof window !== 'undefined' && Array.isArray(window.__qpTestGuardDelays)) {
                                            window.__qpTestGuardDelays.push({
                                                tid,
                                                secret: !!isServerSecret,
                                                sealed: sealedBody
                                            });
                                        }
                                        continue;
                                    }
                                    // A body this device sent earlier is our own history.
                                    // The incoming snapshot is then older than the local text,
                                    // so it must never be merged into the note.
                                    isOwnHistoryBody = isStaleOwnHistoryBody(tid, localContent, content);
                                    // Keep the base from before the first snapshot. If the
                                    // user typed while the snapshot was in flight, merging
                                    // against the incoming text would discard the remote
                                    // note (base === remote makes local win).
                                    const baseContent = pickMergeBase(tid, localContent, content);
                                    let normLocal = localContent.replace(/\r\n/g, '\n');
                                    let normServer = content.replace(/\r\n/g, '\n');

                                    const serverChanged = (normServer !== normLocal);
                                    const isOwnTabEcho = isSelfWriter && (lastSentByMeTabs[tid] !== undefined && content === lastSentByMeTabs[tid]);
                                    // A late echo of an older save from this device must not
                                    // overwrite newer local text (or revive deleted text).
                                    const sentKeysForTab = lastSentBodyKeys[tid] || [];
                                    const isStaleSelfEcho = isStaleSelfEchoBody(content, localContent, isSelfWriter, isInitialLoad, sentKeysForTab) ||
                                        (isSelfWriter && !isInitialLoad && content !== localContent && isOwnTabEcho);
                                    // A self-written snapshot can carry an older body from the
                                    // cloud while this device has already sent a newer one.
                                    // That body is an echo, not a collaborator edit. Keep the
                                    // newer local text; a real remote deletion has the other
                                    // writer id and still applies.
                                    const isOwnNewerBody = isSelfWriter && !isInitialLoad &&
                                        content !== localContent && lastSentByMeTabs[tid] === localContent &&
                                        localContent.includes(content);
                                    if (isOwnNewerBody) {
                                        // The cloud may still hold this older body. Let a save
                                        // transaction check the real cloud copy instead of
                                        // keeping a silent local/cloud divergence.
                                        dirtyTabIds.add(tid);
                                        tabsContentDirty = true;
                                        scheduleWorkspaceSave();
                                    }

                                    if (serverChanged && !isStaleSelfEcho && !isOwnNewerBody && (!isOwnTabEcho || isInitialLoad)) {
                                        tabsUpdated = true;
                                        if (data.last_writer !== myDeviceId) triggerTabRemoteActivity(tid);
                                        let finalContent = content;
                                        let newCursorPos = null;
                                        const isDrawTab = !!(tabsData[tid].name && tabsData[tid].name.endsWith('.draw'));


                                        if (isDrawTab) {
                                            if (typeof wbIsDrawing !== 'undefined' && wbIsDrawing && tid === activeTabId) {
                                                finalContent = localContent;
                                            } else {
                                                finalContent = content;
                                                tabsData[tid].content = finalContent;
                                                dirtyTabIds.delete(tid);
                                            }
                                        } else if (localContent !== content) {
                                            // Every non-draw remote change goes through the merge.
                                            // A clean local tab can still hold a save that another
                                            // client has not seen yet; replacing it would lose text.
                                            // When local equals the base, the merge returns the remote
                                            // text, so normal remote edits still apply.
                                            const activeTextarea = (multiNoteMode === 2 && multiPaneTabs.pane2 === tid && document.activeElement === multiPane2Editor)
                                                ? multiPane2Editor
                                                : ((tid === activeTabId) ? editor : ((multiNoteMode === 2 && multiPaneTabs.pane2 === tid) ? multiPane2Editor : null));
                                            const currentCursor = activeTextarea ? activeTextarea.selectionStart || 0 : 0;

                                            // A dirty unlocked secret note keeps its
                                            // text when the remote body is only an
                                            // older prefix (a late echo).
                                            const stalePrefix = isDirtyLocally && tabsData[tid].is_secret &&
                                                localContent !== content && localContent.includes(content);
                                            const mergeResult = (stalePrefix || isOwnHistoryBody)
                                                ? { text: localContent, cursor: currentCursor }
                                                : mergeRemoteSnapshot(tid, baseContent, localContent, content, currentCursor, lastMergedRemoteKeys);
                                            finalContent = mergeResult.text;
                                            newCursorPos = mergeResult.cursor;

                                            tabsData[tid].content = finalContent;
                                            if (isOwnHistoryBody) {
                                                // The cloud can be behind this device. Keep
                                                // the newer text and push it again so the
                                                // next acknowledgement makes them match.
                                                dirtyTabIds.add(tid);
                                                tabsContentDirty = true;
                                                scheduleWorkspaceSave();
                                            } else if (finalContent !== content) {
                                                // Only write back when our merged result differs from
                                                // what the cloud already holds (prevents N× viewer write storms).
                                                dirtyTabIds.add(tid);
                                                tabsContentDirty = true;
                                                scheduleWorkspaceSave();
                                            } else if (!isDirtyLocally) {
                                                dirtyTabIds.delete(tid);
                                            }
                                        } else {
                                            finalContent = content;
                                            tabsData[tid].content = finalContent;
                                            dirtyTabIds.delete(tid);
                                        }
                                        if (!isDrawTab) {
                                            // The base belongs to an active local edit.
                                            // A clean tab has no edit to base. An old own
                                            // body is not a merge base either.
                                            if (isOwnHistoryBody) {
                                                // Keep the current edit base.
                                            } else if (dirtyTabIds.has(tid)) editBaseTabs[tid] = content;
                                            else delete editBaseTabs[tid];
                                        }

                                        // 1. Primary Editor
                                        if (tid === activeTabId) {
                                            if (typeof checkLockedTabUI === 'function') checkLockedTabUI(tid);
                                            const isDraw = tabsData[tid].name && tabsData[tid].name.endsWith('.draw');
                                            if (isDraw) {
                                                if (typeof wbIsDrawing !== 'undefined' && !wbIsDrawing) {
                                                    loadWhiteboardFromTab(finalContent);
                                                }
                                            } else if (editor) {
                                                if (glitchInterval && currentGlitchOriginal === finalContent) {
                                                    // Keep cipher animation running if content matches
                                                } else {
                                                    if (glitchInterval) stopCipherGlitchAnimation();
                                                    editor.readOnly = isReadOnly;
                                                    // Do not rewrite identical text: it resets native
                                                    // undo history and the user's selection.
                                                    if (editor.value !== finalContent) {
                                                        const isFocused = (document.activeElement === editor);
                                                        const selStart = editor.selectionStart || 0;
                                                        const selEnd = typeof editor.selectionEnd === 'number' ? editor.selectionEnd : selStart;
                                                        const cursor = (newCursorPos !== null) ? newCursorPos : selStart;
                                                        editor.value = finalContent;
                                                        if (isFocused) {
                                                            const safeStart = Math.min(cursor, finalContent.length);
                                                            const safeEnd = (newCursorPos !== null) ? safeStart : Math.min(selEnd, finalContent.length);
                                                            editor.setSelectionRange(safeStart, Math.max(safeStart, safeEnd));
                                                        }
                                                    }
                                                }
                                                updatePreview();
                                                updateHUD();
                                            }
                                        }

                                        // 2. Secondary Editor (Pane 2)
                                        if (multiNoteMode === 2 && multiPaneTabs.pane2 === tid && multiPane2Editor) {
                                            const isDrawP2 = tabsData[tid].name && tabsData[tid].name.endsWith('.draw');
                                            if (isDrawP2 || (tabsData[tid].is_secret && !tabsData[tid].secret_pass)) {
                                                loadMultiPaneContent(2);
                                            } else {
                                                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                                                const isP2Focused = (document.activeElement === multiPane2Editor);
                                                const pSelStart = multiPane2Editor.selectionStart || 0;
                                                const pSelEnd = typeof multiPane2Editor.selectionEnd === 'number' ? multiPane2Editor.selectionEnd : pSelStart;
                                                const pCursor = (newCursorPos !== null) ? newCursorPos : pSelStart;
                                                multiPane2Editor.readOnly = isReadOnly;
                                                delete multiPane2Editor.dataset.isPlaceholder;
                                                if (multiPane2Editor.value !== finalContent) {
                                                    multiPane2Editor.value = finalContent;
                                                    if (isP2Focused) {
                                                        const safeStart = Math.min(pCursor, finalContent.length);
                                                        const safeEnd = (newCursorPos !== null) ? safeStart : Math.min(pSelEnd, finalContent.length);
                                                        multiPane2Editor.setSelectionRange(safeStart, Math.max(safeStart, safeEnd));
                                                    }
                                                }
                                                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                                            }
                                        }
                                    }
                                }
                                    if (!isOwnHistoryBody) lastSyncedServerTabs[tid] = { content: content };
                                    if (!isOwnHistoryBody && (!isSelfWriter || lastRemoteTabs[tid] === undefined) && (!isServerSecret || tabsData[tid].secret_pass)) {
                                        lastRemoteTabs[tid] = content;
                                        lastRemoteWasOwnSave[tid] = false;
                                    }
                            }

                            if (drawTabAddedOrChanged || isInitialLoad) {
                                initStrokesListener();
                            }
                            
                            // Remove tabs deleted remotely
                            if (Object.keys(serverTabs).length > 0) {
                                let deletedAnyRemoteTab = false;
                                let deletedPane2Tab = false;
                                for (let tid in tabsData) {
                                    if (!serverTabs[tid] && !dirtyTabIds.has(tid)) {
                                        if (multiNoteMode === 2 && multiPaneTabs.pane2 === tid) {
                                            deletedPane2Tab = true;
                                        }
                                        qpEditorHistory.delete(tid);
                                        delete tabsData[tid];
                                        delete lastSyncedServerTabs[tid];
                                        delete lastRemoteTabs[tid];
                                        delete lastRemoteWasOwnSave[tid];
                                        delete previousOwnSaveBases[tid];
                                        delete editBaseTabs[tid];
                                        delete lastMergedRemoteKeys[tid];
                                        delete lastSentBodyKeys[tid];
                                        delete lastSentByMeTabs[tid];
                                        clearTabRemoteActivity(tid);
                                        tabsUpdated = true;
                                        deletedAnyRemoteTab = true;
                                    }
                                }
                                if (deletedAnyRemoteTab) {
                                    ensureTabOrder();
                                    if (!tabsData[activeTabId]) {
                                        activeTabId = tabOrder[0] || Object.keys(tabsData)[0] || 'main';
                                        if (!tabsData[activeTabId]) {
                                            tabsData[activeTabId] = { name: 'main.txt', content: '', is_encrypted: false };
                                        }
                                        switchTab(activeTabId, true);
                                    }
                                    if (deletedPane2Tab && multiNoteMode === 2) {
                                        updateMultiPaneSelectors();
                                        loadMultiPaneContent(2);
                                    }
                                }
                            }
                            
                            if (!tabsData[activeTabId]) {
                                let firstTab = tabOrder[0] || Object.keys(tabsData)[0] || 'main';
                                activeTabId = firstTab;
                                if (!tabsData[activeTabId]) {
                                    tabsData[activeTabId] = { name: 'main.txt', content: '', is_encrypted: false };
                                }
                                const isDraw = tabsData[firstTab] && tabsData[firstTab].name && tabsData[firstTab].name.endsWith('.draw');
                                if (isDraw) {
                                    switchTab(firstTab, true);
                                } else if (editor) {
                                    if (glitchInterval) stopCipherGlitchAnimation();
                                    editor.value = tabsData[firstTab].content || '';
                                    editor.readOnly = isReadOnly;
                                }
                            } else if (isInitialLoad) {
                                const isDraw = tabsData[activeTabId] && tabsData[activeTabId].name && tabsData[activeTabId].name.endsWith('.draw');
                                if (isDraw) {
                                    switchTab(activeTabId, true);
                                } else if (editor && (!tabsData[activeTabId].is_secret || tabsData[activeTabId].secret_pass)) {
                                    const targetContent = tabsData[activeTabId].content || '';
                                    if (!(glitchInterval && currentGlitchOriginal === targetContent)) {
                                        if (glitchInterval) stopCipherGlitchAnimation();
                                        editor.value = targetContent;
                                    }
                                    editor.readOnly = isReadOnly;
                                    updatePreview();
                                    updateHUD();
                                }
                                if (multiNoteMode === 2) {
                                    loadMultiPaneContent(2);
                                }
                            }
                            
                            lastSavedTabsJSON = JSON.stringify(tabsData);
                            if (!isReadOnly && !isBurnMode && !isDuressUnlocked) {
                                await persistTabsCache(currentToken);
                            }
                            if (tabsUpdated) {
                                scheduleNotesHomeRender();
                                syncNotesHomeNav();
                                if (noteMetaPopoverTabId) renderNoteMetaPopover();
                            }
                            updateMultiPaneSelectors();
                            if (typeof checkLockedTabUI === 'function') checkLockedTabUI(activeTabId);
                        }

                        // A cloud document can exist with presence data and
                        // tab_order but no tabs map. An early presence write can
                        // beat the first content save. Never treat local text as
                        // saved in that case. Run only on the first snapshot so a
                        // cursor heartbeat cannot resurrect a note deleted after
                        // the page opened, and require tab_order so a workspace
                        // where every note was deleted is left alone.
                        const cloudTabCount = (data.tabs && typeof data.tabs === 'object')
                            ? Object.keys(data.tabs).length : 0;
                        const cloudHasOnlyEmptyBodies = cloudTabCount > 0 && Object.keys(data.tabs).every(tid => {
                            const cloudTab = data.tabs[tid];
                            return !cloudTab || !cloudTab.content;
                        });
                        const editorHasText = !!(editor && typeof editor.value === 'string' && editor.value.trim().length > 0);
                        const hasLocalTabContent = editorHasText || Object.keys(tabsData).some(tid => {
                            const tab = tabsData[tid];
                            return !!tab && ((tab.content || '').length > 0 || !!tab.encrypted_blob);
                        });
                        if (!isReadOnly && !isBurnMode && !isDuressUnlocked &&
                            isInitialLoad && Array.isArray(data.tab_order) && data.tab_order.length > 0 &&
                            (cloudTabCount === 0 || cloudHasOnlyEmptyBodies) && hasLocalTabContent) {
                            lastSavedTabsJSON = '';
                            tabsContentDirty = true;
                            isTabOrderDirty = true;
                            for (const tid in tabsData) dirtyTabIds.add(tid);
                            scheduleWorkspaceSave();
                        }

                        if (!isReadOnly && !noteBurnDirty) applyCloudNoteBurnMap(data);
                        if (!isReadOnly) {
                            // A locked or deleted note must not keep a live view link.
                            for (const vtid of Object.keys(noteViews)) {
                                const vtab = tabsData[vtid];
                                if (!vtab || vtab.is_secret) {
                                    removeNoteViewLink(vtid, { clearDoc: true, silent: true }).catch(() => {});
                                }
                            }
                        }

                        if (data.cursors) {
                            const now = Date.now();
                            for (let cid in data.cursors) {
                                if (cid === myDeviceId) continue;
                                let c = data.cursors[cid];
                                if (!c) continue;

                                // Self-Ghost Detection: Only purge stale cursors from OUR OWN device/tab instance
                                // (Never purge distinct collaborators who happen to own the same iPhone/Android model!)
                                const isSameOwnGhost = (c.deviceInstanceId && c.deviceInstanceId === myDeviceInstanceId) && (
                                    isMobileDevice ||
                                    (c.tabInstanceId && c.tabInstanceId === myTabInstanceId)
                                );
                                if (isSameOwnGhost && !(peerCursorsData[cid] && peerCursorsData[cid].isLocalTab)) {
                                    removePeerCursor(cid);
                                    delete peerCursorsData[cid];
                                    delete lastSeenRemoteCursorTs[cid];
                                    if (db && currentToken && !isBurnMode && !isReadOnly && !isDuressUnlocked) {
                                        try {
                                            const delPayload = {};
                                            delPayload[`cursors.${cid}`] = firebase.firestore.FieldValue.delete();
                                            liveWriter().update(delPayload).catch(() => {});
                                        } catch(e) {}
                                    }
                                    continue;
                                }

                                const remoteChanged = (lastSeenRemoteCursorTs[cid] !== c.timestamp);
                                if (c.timestamp) lastSeenRemoteCursorTs[cid] = c.timestamp;
                                const prevPeer = peerCursorsData[cid];

                                // Generous 120s tolerance on initial load to avoid dropping peers with skewed device clocks;
                                // once tracked, use local monotonic elapsed time (35s) completely immune to clock skew.
                                const cursorClockAge = (typeof c.timestamp === 'number') ? (now - c.timestamp) : Infinity;
                                const localElapsed = prevPeer ? (now - (prevPeer.lastSeenLocalTime || now)) : 0;
                                if ((isInitialLoad && !prevPeer && cursorClockAge > 120000) || (!remoteChanged && prevPeer && localElapsed > 35000)) {
                                    removePeerCursor(cid);
                                    delete peerCursorsData[cid];
                                    delete lastSeenRemoteCursorTs[cid];
                                    if (db && currentToken && !isBurnMode && !isReadOnly && !isDuressUnlocked && (cursorClockAge > 180000 || localElapsed > 60000)) {
                                        try {
                                            const delPayload = {};
                                            delPayload[`cursors.${cid}`] = firebase.firestore.FieldValue.delete();
                                            liveWriter().update(delPayload).catch(() => {});
                                        } catch(e) {}
                                    }
                                    continue;
                                }

                                const isNewPeer = !prevPeer;
                                const prevFlareTime = prevPeer ? prevPeer.lastFlareTime : 0;
                                const prevLaserTime = prevPeer ? prevPeer.lastLaserTime : 0;
                                const prevHeartbeatCount = prevPeer ? (prevPeer.heartbeatCount || 0) : 0;
                                const wasLocalTab = !!(prevPeer && prevPeer.isLocalTab);
                                peerCursorsData[cid] = {
                                    pos: typeof c.pos === 'number' ? c.pos : 0,
                                    name: c.name || 'Anon',
                                    pubKey: c.pubKey || null,
                                    deviceInstanceId: c.deviceInstanceId || null,
                                    tabInstanceId: c.tabInstanceId || null,
                                    deviceSig: c.deviceSig || null,
                                    isMobile: !!c.isMobile,
                                    tabId: c.tabId || 'main',
                                    avatar: c.avatar || '',
                                    speaking: !!c.speaking,
                                    timestamp: c.timestamp || now,
                                    lastSeenLocalTime: remoteChanged ? now : (prevPeer ? prevPeer.lastSeenLocalTime : now),
                                    heartbeatCount: prevHeartbeatCount + (remoteChanged ? 1 : 0),
                                    lastFlareTime: prevFlareTime,
                                    lastLaserTime: prevLaserTime,
                                    isLocalTab: wasLocalTab
                                };
                                
                                const isVisibleInPane1 = (c.tabId === activeTabId);
                                const isVisibleInPane2 = (multiNoteMode === 2 && multiPaneTabs.pane2 === c.tabId);
                                if (isVisibleInPane1 || isVisibleInPane2) {
                                    renderPeerCursor(cid, c.pos, c.name, c.tabId);
                                } else {
                                    removePeerCursor(cid);
                                    if (c.tabId && (remoteChanged || Math.abs(now - (c.timestamp || 0)) < 3500) && (c.typing || c.isTyping)) {
                                        triggerTabRemoteActivity(c.tabId);
                                    }
                                }

                                // Check remote cursor emoji flare
                                if (c.flare && c.flare.timestamp) {
                                    const isFreshFlare = (peerCursorsData[cid].lastFlareTime !== c.flare.timestamp) && (!isInitialLoad || Math.abs(now - c.flare.timestamp) < 5000);
                                    if (isFreshFlare) {
                                        if (isVisibleInPane1 || isVisibleInPane2) {
                                            const targetTa = isVisibleInPane1 ? editor : multiPane2Editor;
                                            if (targetTa && targetTa.offsetParent !== null) {
                                                spawnFlareParticle(c.pos, c.flare.emoji, false, getCaretCoordinates(targetTa, c.pos));
                                            }
                                        }
                                        peerCursorsData[cid].lastFlareTime = c.flare.timestamp;
                                    }
                                }

                                // Check remote collaborator laser pointer (skip abandoned lasers on initial load)
                                const laserAge = c.laser && typeof c.laser.timestamp === 'number' ? Math.abs(now - c.laser.timestamp) : 0;
                                const laserActiveNow = !!(c.laser && c.laser.active && (!isInitialLoad || laserAge < 15000));
                                if (laserActiveNow) {
                                    const laserTsChanged = peerCursorsData[cid].lastLaserTime !== c.laser.timestamp;
                                    if (laserTsChanged || !remoteLasers[cid]) {
                                        peerCursorsData[cid].lastLaserTime = c.laser.timestamp || now;
                                        const rx = typeof c.laser.x === 'number' ? c.laser.x : null;
                                        const ry = typeof c.laser.y === 'number' ? c.laser.y : null;
                                        if (rx !== null && ry !== null) {
                                            const laserTab = (c.laser && c.laser.tabId) ? c.laser.tabId : (c.tabId || null);
                                            if (!remoteLasers[cid]) {
                                                remoteLasers[cid] = {
                                                    x: rx, y: ry, targetX: rx, targetY: ry,
                                                    normalized: !!c.laser.normalized,
                                                    trail: [],
                                                    color: c.laser.color || getPeerColor(cid).color,
                                                    name: c.laser.name || c.name || 'Collaborator',
                                                    tabId: laserTab,
                                                    active: true,
                                                    opacity: 1,
                                                    lastUpdate: now
                                                };
                                            } else {
                                                const rl = remoteLasers[cid];
                                                rl.targetX = rx; rl.targetY = ry;
                                                rl.normalized = !!c.laser.normalized;
                                                rl.color = c.laser.color || rl.color;
                                                rl.name = c.laser.name || c.name || rl.name;
                                                rl.tabId = laserTab;
                                                rl.active = true;
                                                rl.opacity = 1;
                                                rl.lastUpdate = now;
                                            }
                                            if (typeof startLaserLoop === 'function') startLaserLoop();
                                        }
                                    }
                                } else {
                                    delete remoteLasers[cid];
                                }

                                if (isNewPeer && typeof syncMyCursor === 'function') {
                                    syncMyCursor(true);
                                }
                            }

                            // Prune peers that disconnected or timed out (> 35s local time)
                            for (let existingCid in peerCursorsData) {
                                if (existingCid === myDeviceId) continue;
                                const p = peerCursorsData[existingCid];
                                const pLastSeen = p.lastSeenLocalTime || p.timestamp || 0;
                                if (!p.isLocalTab && (!data.cursors[existingCid] || (now - pLastSeen > 35000))) {
                                    removePeerCursor(existingCid);
                                    delete peerCursorsData[existingCid];
                                    delete lastSeenRemoteCursorTs[existingCid];
                                    delete unreadMessages[existingCid];
                                }
                            }

                            deduplicatePeerCursors(now);
                            if (typeof updatePresenceUI === 'function') updatePresenceUI();
                        } else {
                            for (let existingCid in peerCursorsData) {
                                if (existingCid === myDeviceId) continue;
                                const p = peerCursorsData[existingCid];
                                if (!p.isLocalTab) {
                                    removePeerCursor(existingCid);
                                    delete peerCursorsData[existingCid];
                                    delete lastSeenRemoteCursorTs[existingCid];
                                    delete unreadMessages[existingCid];
                                }
                            }
                            if (typeof updatePresenceUI === 'function') updatePresenceUI();
                        }

                        if (data.dms) {
                            // Merge server DMs while preserving any local optimistic messages not yet committed
                            const mergedDms = {};
                            for (const k in data.dms) {
                                mergedDms[k] = Array.isArray(data.dms[k]) ? [...data.dms[k]] : [];
                            }
                            for (const k in globalDms) {
                                const localArr = globalDms[k] || [];
                                if (!mergedDms[k]) mergedDms[k] = [];
                                const seenIds = new Set(mergedDms[k].map(m => m && m.id));
                                localArr.forEach(m => {
                                    if (m && m._optimistic && !seenIds.has(m.id)) {
                                        mergedDms[k].push(m);
                                    }
                                });
                            }
                            globalDms = mergedDms;
                            calculateUnread(globalDms);
                            renderChat();
                        } else if (isInitialDmSync) {
                            isInitialDmSync = false;
                        }

                        // v3.0 Real-Time Polls Sync (never clobber unsaved local poll votes)
                        if (data.polls && !isPollsDirty) {
                            workspacePolls = data.polls;
                            if (isMarkdown || isSplitMode) updatePreview();
                            if (multiNoteMode === 2 && multiPanePreviews.pane2) updateMultiPanePreview(2);
                        }

                        // v3.0 WebRTC Wormhole Signal Handling (ID-based deduplication, immune to client clock skew)
                        if (data.wormhole && data.wormhole.to === myDeviceId && data.wormhole.from !== myDeviceId) {
                            const sigKey = data.wormhole.signalId || `${data.wormhole.from}_${data.wormhole.type}_${data.wormhole.timestamp}`;
                            if (!processedWormholeSignalIds.has(sigKey)) {
                                processedWormholeSignalIds.add(sigKey);
                                if (processedWormholeSignalIds.size > 100) {
                                    const oldest = processedWormholeSignalIds.values().next().value;
                                    processedWormholeSignalIds.delete(oldest);
                                }
                                // Skip very old abandoned offers only on initial page load
                                if (!isInitialLoad || !data.wormhole.timestamp || Math.abs(Date.now() - data.wormhole.timestamp) < 120000) {
                                    handleIncomingWormholeSignal(data.wormhole);
                                }
                            }
                        }
                        if (isInitialLoad && !isReadOnly && !isBurnMode && !isDuressUnlocked &&
                            !tabsContentDirty && dirtyTabIds.size === 0 && metadataDirtyTabIds.size === 0 && !noteBurnDirty) {
                            cloudSaveCheckpoint = { token: currentToken, revision: saveUiRevision };
                            cloudSaveUncertain = false;
                            setSaveStatus('settled');
                        }
                    } else {
                        hasLoadedInitialCloudSnapshot = true;
                        if (isInitialDmSync) isInitialDmSync = false;
                        if (pendingCloudSaveAfterInit) {
                            pendingCloudSaveAfterInit = false;
                            setTimeout(() => {
                                if (typeof scheduleWorkspaceSave === 'function') scheduleWorkspaceSave();
                            }, 50);
                        }
                        if (tabsData['main'] && !tabsData['main'].content && !isReadOnly && !isBurnMode) {
                            updateHUD();
                            updatePreview();
                        }
                        if (!isReadOnly && !isBurnMode && !isDuressUnlocked &&
                            !tabsContentDirty && dirtyTabIds.size === 0 && metadataDirtyTabIds.size === 0 && !noteBurnDirty) {
                            cloudSaveCheckpoint = { token: currentToken, revision: saveUiRevision };
                            cloudSaveUncertain = false;
                            setSaveStatus('settled');
                        }
                    }
                } catch (err) {
                    console.error("Critical error in snapshot handler:", err);
                }
                });
            }, (error) => {
                console.warn("Firestore onSnapshot error:", error);
                if (error && (error.code === 'resource-exhausted' || (error.message && error.message.includes('Quota exceeded')))) {
                    isCloudQuotaExceeded = true;
                    setSaveStatus('quota');
                } else {
                    setSaveStatus('error');
                }
            });
        } catch (e) {
            console.warn("Firestore listener setup warning:", e);
        }
    }

    function startHudCountdown(expiresAt) {
        if (!hudTimerBadge || !hudTimerVal) return;
        hudTimerBadge.classList.remove('hidden');
        if (countdownInterval) clearInterval(countdownInterval);

        const updateTimer = () => {
            const remainingMs = expiresAt - Date.now();
            if (remainingMs <= 0) {
                hudTimerVal.innerText = "00:00 (Expiring)";
                clearInterval(countdownInterval);
                countdownInterval = null;
                if (currentToken && !isBurnMode && !isDuressUnlocked) {
                    const tokenToBurn = currentToken;
                    const finishBurn = (complete) => teardownBurnedWorkspace(
                        tokenToBurn,
                        complete
                            ? undefined
                            : "This workspace expired. Some stroke cleanup could not be confirmed; host backups may also keep older copies."
                    );
                    if (!isReadOnly) {
                        purgeWorkspaceCloudData().then(finishBurn).catch(() => finishBurn(false));
                    } else {
                        teardownBurnedWorkspace(tokenToBurn);
                    }
                }
                return;
            }
            const totalSecs = Math.floor(remainingMs / 1000);
            const hrs = Math.floor(totalSecs / 3600);
            const mins = Math.floor((totalSecs % 3600) / 60);
            const secs = totalSecs % 60;
            hudTimerVal.innerText = hrs > 0
                ? `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
                : `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        };
        updateTimer();
        countdownInterval = setInterval(updateTimer, 1000);
    }

    // --- Note Tab Ordering ---
    function ensureTabOrder() {
        if (!Array.isArray(tabOrder)) tabOrder = [];
        tabOrder = tabOrder.filter(tid => tabsData && Object.hasOwn(tabsData,tid));
        if (tabsData) {
            for (let tid in tabsData) {
                if (!tabOrder.includes(tid)) {
                    tabOrder.push(tid);
                }
            }
        }
        if (tabOrder.length === 0 && tabsData && Object.keys(tabsData).length > 0) {
            tabOrder = Object.keys(tabsData);
        }
        if (currentToken && !isReadOnly && !isBurnMode && !isDuressUnlocked) {
            safeStorageSet('quickpad_tab_order_' + currentToken, JSON.stringify(tabOrder));
        }
        return tabOrder;
    }

    async function renameNoteTab(tid, rawVal) {
        if (!tabsData[tid] || isReadOnly || isBurnMode || isDuressUnlocked) return false;
        const tab = tabsData[tid];
        const oldName = tab.name || 'note.txt';
        const newName = String(rawVal || '').trim();
        if (!newName || newName === oldName) return false;
        const wasDraw = oldName.endsWith('.draw');
        const nowDraw = newName.endsWith('.draw');
        if (wasDraw !== nowDraw && tab.is_secret && !tab.secret_pass) {
            showToast("Unlock this note before changing its format.", 'error');
            return false;
        }
        if (wasDraw !== nowDraw && tab.content && tab.content.trim()) {
            const okConvert = await showCustomConfirm(
                "Change Note Format?",
                `Renaming "${oldName}" to "${newName}" switches between text and whiteboard mode, clearing its current content. Continue?`
            );
            if (!okConvert || !tabsData[tid]) return false;
        }
        const uniqueVal = makeUniqueTabName(newName, tid);
        tabsData[tid].name = uniqueVal;
        if (wasDraw !== nowDraw) tabsData[tid].content = '';
        if (nowDraw) initStrokesListener();
        tabsContentDirty = true;
        dirtyTabIds.add(tid);
        isTabOrderDirty = true;
        broadcastLocalSync({
            type: 'tabs_structure',
            tabs: tabsData,
            tab_order: tabOrder,
            senderId: myDeviceId
        });
        const wasHome = notesHomeOpen;
        if (tid === activeTabId && wasDraw !== nowDraw) {
            switchTab(tid, true);
            saveWorkspace();
        } else {
            saveWorkspace();
            updateMultiPaneSelectors();
        }
        if (multiNoteMode === 2 && multiPaneTabs.pane2 === tid) {
            loadMultiPaneContent(2);
        }
        if (wasHome) setNotesHome(true);
        showToast(`Renamed note to "${uniqueVal}"`, 'success');
        return true;
    }

    async function performDeleteTab(tid) {
        qpEditorHistory.delete(tid);
        if (isReadOnly || isBurnMode || isDuressUnlocked) {
            showToast("Cannot delete notes in Read-Only mode.", 'error');
            return;
        }
        if (!tid || !tabsData[tid]) return;
        const wasNotesHomeOpen = notesHomeOpen;
        const tabName = tabsData[tid].name || 'note.txt';
        const confirmed = await showCustomConfirm("Delete Note", `Are you sure you want to delete note "${tabName}"?`);
        if (!confirmed || !tabsData[tid]) return;

        clearTabRemoteActivity(tid);
        deletedTabIds.add(tid);
        delete tabsData[tid];
        dirtyTabIds.add(tid);
        metadataDirtyTabIds.delete(tid);
        if (noteBurnAt[tid] !== undefined) {
            delete noteBurnAt[tid];
            noteBurnDirty = true;
        }
        if (noteViews[tid]) removeNoteViewLink(tid, { clearDoc: true, silent: true }).catch(() => {});
        isTabOrderDirty = true;
        tabOrder = tabOrder.filter(id => id !== tid);
        ensureTabOrder();
        tabsContentDirty = true;
        if (tid === activeTabId) {
            activeTabId = tabOrder[0] || null;
            if (!activeTabId) {
                activeTabId = generateToken();
                tabsData[activeTabId] = { name: 'main.txt', content: '', is_encrypted: false };
                tabOrder = [activeTabId];
                dirtyTabIds.add(activeTabId);
            }
            switchTab(activeTabId, true);
        }
        updateMultiPaneSelectors();
        broadcastLocalSync({
            type: 'tabs_structure',
            tabs: tabsData,
            tab_order: tabOrder,
            senderId: myDeviceId
        });
        saveWorkspace();
        showToast("Note deleted", 'info');
        if (wasNotesHomeOpen) setNotesHome(true);
    }

    // ==================================================================
    // Notes Home: pins, colors and labels
    // ------------------------------------------------------------------
    // Metadata lives on each tab object, travels with it, and is sealed in
    // its own QPV3 envelope before any local cache or cloud write. The relay
    // receives ciphertext only, so organization stays zero-knowledge too.
    // ==================================================================
    const NOTE_COLOR_DEFS = [
        { id: '', label: 'No color', css: '' },
        { id: 'amber', label: 'Amber', css: '#ffb000' },
        { id: 'green', label: 'Green', css: '#00ff66' },
        { id: 'cyan', label: 'Cyan', css: '#00fff9' },
        { id: 'blue', label: 'Blue', css: '#3b82f6' },
        { id: 'purple', label: 'Purple', css: '#b026ff' },
        { id: 'pink', label: 'Pink', css: '#f472b6' },
        { id: 'red', label: 'Red', css: '#ff4d6d' }
    ];
    const NOTE_COLOR_IDS = NOTE_COLOR_DEFS.map(c => c.id);
    const NOTE_LABEL_LIMIT = 8;
    const NOTE_LABEL_MAX_LEN = 24;

    const notesHomeEl = document.getElementById('notes-home');
    const notesHomeBtn = document.getElementById('notes-home-btn');
    const notesHomeCount = document.getElementById('notes-home-count');
    const notesHomeSearch = document.getElementById('notes-home-search');
    const notesHomeNewBtn = document.getElementById('notes-home-new-btn');
    const notesHomeLabels = document.getElementById('notes-home-labels');
    const notesHomeEmpty = document.getElementById('notes-home-empty');
    const notesHomeGroups = document.getElementById('notes-home-groups');

    const noteMetaPopover = document.getElementById('note-meta-popover');
    const nmpTitle = document.getElementById('nmp-title');
    const nmpClose = document.getElementById('nmp-close');
    const nmpPin = document.getElementById('nmp-pin');
    const nmpPinIcon = document.getElementById('nmp-pin-icon');
    const nmpPinText = document.getElementById('nmp-pin-text');
    const nmpColors = document.getElementById('nmp-colors');
    const nmpLabels = document.getElementById('nmp-labels');
    const nmpLabelInput = document.getElementById('nmp-label-input');
    const nmpLabelAdd = document.getElementById('nmp-label-add');
    const nmpOpen = document.getElementById('nmp-open');
    const nmpRename = document.getElementById('nmp-rename');
    const nmpLock = document.getElementById('nmp-lock');
    const nmpDelete = document.getElementById('nmp-delete');

    const nmpShare = document.getElementById('nmp-share');
    const nmpBurn = document.getElementById('nmp-burn');
    const nmpBurnText = document.getElementById('nmp-burn-text');
    const shortcutsModal = document.getElementById('shortcuts-modal');
    const closeShortcuts = document.getElementById('close-shortcuts');
    const shortcutsBtn = document.getElementById('shortcuts-btn');
    const outlinePanel = document.getElementById('outline-panel');
    const outlineList = document.getElementById('outline-list');
    const outlineClose = document.getElementById('outline-close');
    const outlineToggleBtn = document.getElementById('outline-toggle-btn');
    const noteShareModal = document.getElementById('note-share-modal');
    const noteShareTitle = document.getElementById('note-share-title');
    const shareNoteLink = document.getElementById('share-note-link');
    const copyNoteLink = document.getElementById('copy-note-link');
    const shareNoteStatus = document.getElementById('share-note-status');
    const shareNoteExpiry = document.getElementById('share-note-expiry');
    const shareNoteCreate = document.getElementById('share-note-create');
    const shareNoteRevoke = document.getElementById('share-note-revoke');
    const closeNoteShare = document.getElementById('close-note-share');
    const shareViewExpiry = document.getElementById('share-view-expiry');
    const shareRevokeBtn = document.getElementById('share-revoke-btn');
    const shareExpiryHint = document.getElementById('share-expiry-hint');

    let notesHomeOpen = false;
    let notesHomeLabelFilter = '';
    let notesHomeRenderTimer = null;
    let noteMetaPopoverTabId = null;
    let noteMetaPopoverAnchor = null;
    let lastSaveStatusState = 'editing';
    // Per-note view links: tid -> { key, expiresAt }. The sealed copy lives in
    // the live document field note_views; the key never reaches the server.
    let noteViews = {};
    const noteViewGenerations = {};
    const noteViewCleanupInFlight = new Set();
    let noteViewExpiresAt = null;
    let noteShareModalTid = null;
    // Per-note burn timers: tid -> expiry timestamp (ms). Synced as note_burn.
    let noteBurnAt = {};
    let noteBurnDirty = false;
    let lastSentBurnManifest = {};
    let noteBurnTicker = null;
    let outlinePanelOpen = false;
    let outlineRenderTimer = null;

    function normalizeNoteColor(value) {
        const id = String(value || '');
        return NOTE_COLOR_IDS.indexOf(id) !== -1 ? id : '';
    }

    function normalizeNoteLabels(value) {
        if (!Array.isArray(value)) return [];
        const seen = new Set();
        const out = [];
        for (const raw of value) {
            if (typeof raw !== 'string') continue;
            const label = raw.trim().replace(/\s+/g, ' ').slice(0, NOTE_LABEL_MAX_LEN);
            if (!label) continue;
            const key = label.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(label);
            if (out.length >= NOTE_LABEL_LIMIT) break;
        }
        return out;
    }

    // Metadata conflicts must survive different device clocks. A wall-clock
    // timestamp cannot decide which pin is newer when one device is hours
    // ahead, so each field carries a logical revision: a counter that moves
    // past every revision this device has seen, plus the device id to break
    // ties. A pin and a label changed at the same moment merge field by field.
    const NOTE_META_CLOCK_KEY = 'quickpad_meta_clock';
    let noteMetaClock = Math.max(0, parseInt(safeStorageGet(NOTE_META_CLOCK_KEY, '0'), 10) || 0);

    function parseNoteMetaRev(rev) {
        const text = typeof rev === 'string' ? rev : '';
        const split = text.indexOf(':');
        const counter = parseInt(split === -1 ? text : text.slice(0, split), 10);
        return {
            counter: counter > 0 ? counter : 0,
            device: split === -1 ? '' : text.slice(split + 1)
        };
    }

    function noteMetaRevCounter(rev) {
        return parseNoteMetaRev(rev).counter;
    }

    function observeNoteMetaRev(rev) {
        const counter = noteMetaRevCounter(rev);
        if (counter > noteMetaClock) {
            noteMetaClock = counter;
            safeStorageSet(NOTE_META_CLOCK_KEY, String(noteMetaClock));
        }
    }

    function nextNoteMetaRev() {
        noteMetaClock += 1;
        safeStorageSet(NOTE_META_CLOCK_KEY, String(noteMetaClock));
        return noteMetaClock + ':' + (myDeviceId || 'device');
    }

    function compareNoteMetaRev(a, b) {
        const left = parseNoteMetaRev(a);
        const right = parseNoteMetaRev(b);
        if (left.counter !== right.counter) return left.counter - right.counter;
        return left.device === right.device ? 0 : (left.device < right.device ? -1 : 1);
    }

    // Labels merge one by one. A tombstone (on: false) keeps a removal from
    // being undone by a stale copy that still lists the label.
    function normalizeNoteLabelRevs(raw) {
        const out = {};
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
        for (const key of Object.keys(raw)) {
            const entry = raw[key];
            if (!entry || typeof entry !== 'object') continue;
            const name = normalizeNoteLabels([typeof entry.name === 'string' ? entry.name : key])[0];
            if (!name) continue;
            const rev = typeof entry.rev === 'string' ? entry.rev : '';
            observeNoteMetaRev(rev);
            out[name.toLowerCase()] = { name, rev, on: entry.on !== false };
        }
        return out;
    }

    function cloneNoteLabelRevs(revs) {
        const out = {};
        if (!revs || typeof revs !== 'object') return out;
        for (const key of Object.keys(revs)) {
            if (revs[key] && typeof revs[key] === 'object') out[key] = { ...revs[key] };
        }
        return out;
    }

    function noteLabelsFromRevs(revs) {
        const names = Object.keys(revs)
            .filter(key => revs[key] && revs[key].on)
            .sort()
            .map(key => revs[key].name);
        return normalizeNoteLabels(names);
    }

    function emptyNoteMeta() {
        return { pinned: false, pin_rev: '', color: '', color_rev: '', labels: [], label_revs: {} };
    }

    function normalizeNoteMeta(tab) {
        if (!tab || typeof tab !== 'object') return emptyNoteMeta();
        const meta = emptyNoteMeta();
        meta.pinned = !!tab.pinned;
        meta.pin_rev = typeof tab.pin_rev === 'string' ? tab.pin_rev : '';
        meta.color = normalizeNoteColor(tab.color);
        meta.color_rev = typeof tab.color_rev === 'string' ? tab.color_rev : '';
        observeNoteMetaRev(meta.pin_rev);
        observeNoteMetaRev(meta.color_rev);
        meta.label_revs = normalizeNoteLabelRevs(tab.label_revs);
        // Older caches and sealed records stored only a labels array.
        normalizeNoteLabels(tab.labels).forEach(label => {
            const key = label.toLowerCase();
            if (!meta.label_revs[key]) meta.label_revs[key] = { name: label, rev: '', on: true };
        });
        meta.labels = noteLabelsFromRevs(meta.label_revs);
        return meta;
    }

    function noteLabelListKey(labels) {
        return normalizeNoteLabels(labels).map(label => label.toLowerCase()).sort().join('\n');
    }

    // A metadata record is equal when the visible values match. Revisions are
    // bookkeeping and must not cause endless saves.
    function noteMetaEquals(a, b) {
        if (!a || !b) return false;
        return !!a.pinned === !!b.pinned &&
            normalizeNoteColor(a.color) === normalizeNoteColor(b.color) &&
            noteLabelListKey(a.labels) === noteLabelListKey(b.labels);
    }

    function applyNoteMetaToTab(tab, meta) {
        if (!tab || !meta) return false;
        const incoming = normalizeNoteMeta(meta);
        const changed = !noteMetaEquals(normalizeNoteMeta(tab), incoming);
        tab.pinned = incoming.pinned;
        tab.pin_rev = incoming.pin_rev;
        tab.color = incoming.color;
        tab.color_rev = incoming.color_rev;
        tab.labels = incoming.labels.slice();
        tab.label_revs = cloneNoteLabelRevs(incoming.label_revs);
        return changed;
    }

    // Commutative per-field merge: a newer pin never hides a newer label.
    function mergeNoteMeta(a, b) {
        const left = normalizeNoteMeta(a);
        const right = normalizeNoteMeta(b);
        const out = emptyNoteMeta();
        out.pinned = left.pinned;
        out.pin_rev = left.pin_rev;
        out.color = left.color;
        out.color_rev = left.color_rev;
        const pinOrder = compareNoteMetaRev(right.pin_rev, left.pin_rev);
        // Equal revisions can happen when two tabs of one device pick the same
        // counter. A value tie-break makes both sides choose the same record,
        // so they stop re-sending different pins.
        if (pinOrder > 0 || (pinOrder === 0 && right.pinned && !left.pinned)) {
            out.pinned = right.pinned;
            out.pin_rev = right.pin_rev;
        }
        const colorOrder = compareNoteMetaRev(right.color_rev, left.color_rev);
        if (colorOrder > 0 ||
            (colorOrder === 0 && right.color !== left.color && right.color > left.color)) {
            out.color = right.color;
            out.color_rev = right.color_rev;
        }
        const keys = new Set(Object.keys(left.label_revs).concat(Object.keys(right.label_revs)));
        keys.forEach(key => {
            const mine = left.label_revs[key];
            const theirs = right.label_revs[key];
            let pick = mine || theirs;
            if (mine && theirs) {
                const order = compareNoteMetaRev(theirs.rev, mine.rev);
                if (order > 0) {
                    pick = theirs;
                } else if (order === 0) {
                    // Present wins a tie, then the greater name, so both sides
                    // pick the same label state and converge.
                    if (mine.on !== theirs.on) pick = mine.on ? mine : theirs;
                    else if (mine.name !== theirs.name) pick = mine.name > theirs.name ? mine : theirs;
                }
            }
            out.label_revs[key] = { ...pick };
        });
        out.labels = noteLabelsFromRevs(out.label_revs);
        return out;
    }

    // Seal metadata with the workspace key. If sealing is impossible, return
    // null: the save path then keeps the change local instead of sending it.
    function sealNoteMetaRecord(meta) {
        if (!meta || !vaultPassword || !QP) return null;
        try {
            return sealWorkspaceContent(JSON.stringify(normalizeNoteMeta(meta)));
        } catch (e) {
            return null;
        }
    }

    function readSealedNoteMeta(sealed) {
        if (typeof sealed !== 'string' || !sealed || !vaultPassword || !QP) return null;
        try {
            const plain = openWorkspaceContent(sealed);
            if (!plain) return null;
            return normalizeNoteMeta(JSON.parse(plain));
        } catch (e) {
            return null;
        }
    }

    function scheduleNotesHomeRender() {
        if (!notesHomeOpen) return;
        if (notesHomeRenderTimer) clearTimeout(notesHomeRenderTimer);
        notesHomeRenderTimer = setTimeout(() => {
            notesHomeRenderTimer = null;
            if (notesHomeOpen) renderNotesHome();
        }, 120);
    }

    const noteByteCache = new WeakMap();
    function getNoteSize(tab, text = tab?.content || '') {
        if (!tab) return null;
        // Do not retain extra copies of protected text after it is locked.
        if (tab.is_secret) {
            noteByteCache.delete(tab);
            return tab.secret_pass ? new Blob([text]).size : null;
        }
        const cached = noteByteCache.get(tab);
        if (cached?.text === text) return cached.bytes;
        const bytes = new Blob([text]).size;
        noteByteCache.set(tab, { text, bytes });
        return bytes;
    }

    function compactNoteSize(bytes) {
        if (bytes < 1024) return bytes.toLocaleString() + ' B';
        const unit = bytes < 1024 * 1024 ? 'KiB' : 'MiB';
        const scale = unit === 'KiB' ? 1024 : 1024 * 1024;
        return (bytes / scale).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + unit;
    }

    function renderNoteSize(element, tab, text) {
        if (!element) return;
        const bytes = getNoteSize(tab, text);
        if (bytes === null) {
            element.hidden = true;
            element.textContent = '';
            element.removeAttribute('title');
            element.removeAttribute('data-bytes');
            return;
        }
        const label = compactNoteSize(bytes);
        if (element.textContent !== label) element.textContent = label;
        element.hidden = false;
        element.dataset.bytes = String(bytes);
        element.title = 'Note size: ' + bytes.toLocaleString() + ' bytes of note data, before encryption';
    }

    function updateVisibleNoteSizes() {
        const primary = !notesHomeOpen && !isBurnMode && !isDuressUnlocked ? tabsData[activeTabId] : null;
        const secondary = !notesHomeOpen && multiNoteMode === 2 && !isBurnMode && !isDuressUnlocked
            ? tabsData[multiPaneTabs.pane2] : null;
        const mainBody = primary && !primary.name?.endsWith('.draw') && editor
            ? (glitchInterval ? currentGlitchOriginal : editor.value) : undefined;
        const secondBody = secondary && !secondary.name?.endsWith('.draw') && multiPane2Editor && !multiPane2Editor.readOnly
            ? (glitchIntervalPane2 ? currentGlitchOriginalPane2 : multiPane2Editor.value) : undefined;
        renderNoteSize(document.getElementById('note-data-size'), primary, mainBody);
        renderNoteSize(document.getElementById('note-data-size-pane2'), secondary, secondBody);
    }

    function noteDisplayTitle(tab) {
        const name = String((tab && tab.name) || 'note.txt');
        const title = name.replace(/\.(txt|md|markdown|draw)$/i, '').replace(/[_-]+/g, ' ').trim();
        return title || 'Untitled note';
    }

    function noteDisplayPreview(tab) {
        if (!tab) return '';
        if (tab.is_secret && !tab.secret_pass) return 'Locked note. Unlock to read.';
        if (tab.name && tab.name.endsWith('.draw')) return 'Drawing';
        let text = String(tab.content || '');
        if (!text.trim()) return 'Empty note';
        text = text.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' [image] ');
        text = text.slice(0, 4000);
        text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' [image] ');
        text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
        text = text.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '');
        text = text.replace(/[`*_~]/g, '');
        text = text.replace(/\s+/g, ' ').trim();
        return text.slice(0, 180);
    }

    function formatNoteTime(timestamp) {
        const ts = Number(timestamp) || 0;
        if (!ts) return '';
        const diff = Date.now() - ts;
        if (diff < 60000) return 'Just now';
        if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
        if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
        if (diff < 604800000) return Math.floor(diff / 86400000) + 'd ago';
        try {
            return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        } catch (e) {
            return '';
        }
    }

    function collectNoteLabels() {
        const byKey = new Map();
        ensureTabOrder();
        tabOrder.forEach(tid => {
            const tab = tabsData[tid];
            if (!tab) return;
            normalizeNoteLabels(tab.labels).forEach(label => {
                const key = label.toLowerCase();
                if (!byKey.has(key)) byKey.set(key, label);
            });
        });
        return Array.from(byKey.values()).sort((a, b) => a.localeCompare(b));
    }

    // Use existing encrypted labels and their per-label revision history so
    // older clients can still edit, export, and merge notebook membership.
    const FAVORITE_LABEL = '★ Favorite';
    const libraryViews = [
        ['all', 'All notes', '▦'], ['tasks', 'Tasks', '☑'], ['graph', 'Graph', '◎'], ['recent', 'Recent', '◷'],
        ['favorites', 'Favorites', '☆'], ['pinned', 'Pinned', '⚑'],
        ['protected', 'Protected', '◇']
    ];
    let libraryView = 'all';
    const libraryNav = document.getElementById('library-nav');
    const libraryToggle = document.getElementById('library-toggle');
    const libraryClear = document.getElementById('library-clear');
    const bookInput = document.getElementById('nmp-book');
    const bookAdd = document.getElementById('nmp-book-add');
    const libraryMobile = window.matchMedia('(max-width: 760px)');
    let sidebarOpen = safeStorageGet('quickpad_sidebar') !== 'closed';

    function applySidebar() {
        const expanded = libraryMobile.matches || sidebarOpen;
        libraryNav.hidden = !expanded;
        libraryToggle.setAttribute('aria-expanded', String(expanded));
        notesHomeEl.classList.toggle('library-collapsed', !expanded);
    }
    libraryToggle.addEventListener('click', () => {
        sidebarOpen = !sidebarOpen;
        safeStorageSet('quickpad_sidebar', sidebarOpen ? 'open' : 'closed');
        applySidebar();
    });
    if (libraryMobile.addEventListener) libraryMobile.addEventListener('change', applySidebar);
    else libraryMobile.addListener(applySidebar);
    applySidebar();

    function applyLibraryLayout(layout) {
        notesHomeEl.classList.toggle('library-list', layout === 'list');
        notesHomeEl.querySelectorAll('[data-layout]').forEach(button => {
            button.setAttribute('aria-pressed', String(button.dataset.layout === layout));
        });
    }
    notesHomeEl.querySelectorAll('[data-layout]').forEach(button => {
        button.addEventListener('click', () => {
            applyLibraryLayout(button.dataset.layout);
            safeStorageSet('quickpad_notes_layout', button.dataset.layout);
        });
    });
    applyLibraryLayout(safeStorageGet('quickpad_notes_layout') === 'list' ? 'list' : 'grid');

    function notebookPath(input) {
        const parts = input.trim().replace(/^\//, '').split('/').map(part => part.trim().replace(/\s+/g, ' '));
        const path = '/' + parts.join('/');
        return parts.every(Boolean) && path.length <= NOTE_LABEL_MAX_LEN ? path : '';
    }
    function isNotebook(label) {
        return label.startsWith('/') && notebookPath(label) === label;
    }
    function isFavorite(label) {
        return label.toLowerCase() === FAVORITE_LABEL.toLowerCase();
    }
    function templateText(kind, date = new Date()) {
        const day = date.toLocaleDateString();
        switch (kind) {
            case 'daily': return '# Daily planner · ' + day + '\n\n## Top priority\n\n\n## Today\n- [ ] Plan the day\n- [ ] Review progress\n\n## Notes\n\n\n## Tomorrow\n';
            case 'meeting': return '# Meeting · ' + day + '\n\n## Attendees\n\n\n## Agenda\n\n\n## Decisions\n\n\n## Action items\n- [ ] Share meeting notes\n';
            case 'project': return '# Project plan\n\n## Goal\n\n\n## Milestones\n- [ ] Define the scope\n- [ ] Set a deadline\n- [ ] Review the result\n\n## Risks\n\n\n## Next steps\n';
            case 'research': return '# Research notes\n\n## Question\n\n\n## Findings\n\n\n## Sources\n\n\n## Follow-up\n- [ ] Verify primary sources\n- [ ] Check conflicting evidence\n';
            case 'video': return '# Video script\n\n## Hook\n\n\n## Introduction\n\n\n## Main points\n\n\n## Closing\n\n\n## Production\n- [ ] Verify claims\n- [ ] Record narration\n- [ ] Add B-roll\n- [ ] Create thumbnail\n';
            case 'article': return '# Article outline\n\n## Opening\n\n\n## Key points\n\n\n## Takeaway\n\n\n## Sources\n\n\n## Before publishing\n- [ ] Verify links\n- [ ] Proofread the draft\n';
            default: return '';
        }
    }

    // Only derive tasks on demand. No separate copy in storage or sync.
    function* checklistItems(tab) {
        if (!tab || tab.is_secret || /\.draw$/i.test(tab.name)) return;
        let fence = '', lineNumber = 0;
        for (const match of String(tab.content || '').replace(/\r\n?/g, '\n').matchAll(/^.*$/gm)) {
            const line = match[0];
            lineNumber++;
            const marker = line.match(/^\s*(```+|~~~+)(.*)$/);
            if (marker) {
                if (!fence) fence = marker[1];
                else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
                continue;
            }
            if (fence) continue;
            const task = line.match(/^\s*(?:[-+*]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/);
            if (!task || !task[2].trim()) continue;
            yield { text:task[2].trim(), done:task[1] !== ' ', lineNumber, line, start:match.index };
        }
    }

    function libraryMatches(tab, view, query, filter) {
        const labels = normalizeNoteLabels(tab.labels);
        if (view === 'favorites' && !labels.some(isFavorite)) return false;
        if (view === 'pinned' && !tab.pinned) return false;
        if (view === 'protected' && !tab.is_secret) return false;
        if (view.startsWith('/') && !labels.some(label => isNotebook(label) &&
            (label.toLowerCase() === view || label.toLowerCase().startsWith(view + '/')))) return false;
        if (filter && !labels.some(label => label.toLowerCase() === filter.toLowerCase())) return false;
        if (!query) return true;
        if ([noteDisplayTitle(tab), tab.name, ...labels].some(s => String(s || '').toLowerCase().includes(query))) return true;
        if ((tab.is_secret && !tab.secret_pass) || /\.draw$/i.test(tab.name)) return false;
        return String(tab.content || '').replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ')
            .toLowerCase().includes(query) || noteDisplayPreview(tab).toLowerCase().includes(query);
    }
    function notebookTree(labels) {
        const paths = new Map();
        for (const label of labels.filter(isNotebook)) {
            let path = '';
            for (const part of label.slice(1).split('/')) {
                path += '/' + part;
                if (!paths.has(path.toLowerCase())) paths.set(path.toLowerCase(), path);
            }
        }
        return paths;
    }
    function chooseLibraryView(view) {
        libraryView = view;
        taskLimit = 80;
        taskStatus = 'open';
        notesHomeLabelFilter = '';
        notesHomeSearch.value = '';
        renderNotesHome();
        notesHomeEl.scrollTop = 0;
    }
    libraryClear.addEventListener('click', () => chooseLibraryView('all'));

    function renderLibraryNav(paths) {
        const views = document.getElementById('library-views');
        const books = document.getElementById('library-books');
        const current = document.getElementById('library-current');
        if (libraryView.startsWith('/') && !paths.has(libraryView)) libraryView = 'all';
        function item(parent, id, text, glyph, level = 0) {
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.focusKey = 'library:' + id;
            button.setAttribute('aria-pressed', String(libraryView === id));
            const icon = document.createElement('span');
            icon.setAttribute('aria-hidden', 'true');
            icon.textContent = glyph;
            const name = document.createElement('span');
            name.textContent = text;
            button.append(icon, name);
            if (level) button.style.setProperty('--level', Math.min(level, 4));
            button.addEventListener('click', () => id === 'graph' ? openExplorer('graph') : chooseLibraryView(id));
            parent.appendChild(button);
            if (libraryView === id) current.textContent = paths.get(id)?.slice(1).split('/').join(' › ') || text;
        }
        const scroll = [views.scrollLeft, books.scrollLeft];
        views.replaceChildren();
        books.replaceChildren();
        libraryViews.forEach(row => item(views, ...row));
        paths.forEach((path, key) => {
            const parts = path.slice(1).split('/');
            item(books, key, parts[parts.length - 1], '▱', parts.length - 1);
            books.lastChild.title = path.slice(1);
            books.lastChild.dataset.path = path.slice(1);
            books.lastChild.setAttribute('aria-label', path.slice(1));
        });
        views.scrollLeft = scroll[0];
        books.scrollLeft = scroll[1];
    }

    function addNotebook() {
        const tab = tabsData[noteMetaPopoverTabId];
        if (!tab || isReadOnly || isBurnMode || isDuressUnlocked) return;
        const path = notebookPath(bookInput.value);
        if (!path) return showToast('Enter a notebook name or a path like Work/Ideas.', 'info');
        const labels = normalizeNoteMeta(tab).labels;
        if (labels.some(label => label.toLowerCase() === path.toLowerCase())) return showToast('Already in this notebook.', 'info');
        if (labels.length >= NOTE_LABEL_LIMIT) return showToast('Remove a label first. Notebooks and favorites share the eight-label limit.', 'info');
        updateNoteMeta(noteMetaPopoverTabId, { labels: [...labels, path] });
        bookInput.value = '';
    }
    bookAdd.addEventListener('click', addNotebook);
    bookInput.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            addNotebook();
        }
    });

    function renderNotesHomeLabels(labels) {
        if (!notesHomeLabels) return;
        notesHomeLabels.innerHTML = '';
        notesHomeLabels.style.display = labels.length ? '' : 'none';
        if (!labels.length) return;

        const allChip = document.createElement('button');
        allChip.type = 'button';
        allChip.className = 'notes-chip' + (notesHomeLabelFilter ? '' : ' active');
        allChip.textContent = 'All labels';
        allChip.setAttribute('aria-pressed', notesHomeLabelFilter ? 'false' : 'true');
        allChip.setAttribute('data-focus-key', 'chip:all');
        allChip.addEventListener('click', () => {
            notesHomeLabelFilter = '';
            renderNotesHome();
        });
        notesHomeLabels.appendChild(allChip);

        labels.forEach(label => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'notes-chip' + (notesHomeLabelFilter.toLowerCase() === label.toLowerCase() ? ' active' : '');
            chip.textContent = isNotebook(label) ? '▱ ' + label.slice(1) : '#' + label;
            chip.setAttribute('aria-pressed', notesHomeLabelFilter.toLowerCase() === label.toLowerCase() ? 'true' : 'false');
            chip.setAttribute('data-focus-key', 'chip:' + label.toLowerCase());
            chip.addEventListener('click', () => {
                notesHomeLabelFilter = notesHomeLabelFilter.toLowerCase() === label.toLowerCase() ? '' : label;
                renderNotesHome();
            });
            notesHomeLabels.appendChild(chip);
        });
    }

    function cardSyncLabel(state) {
        if (state === 'ready') return 'Private';
        if (state === 'editing') return 'Saving…';
        if (state === 'synced') return 'Synced';
        if (state === 'local') return 'On this device';
        if (state === 'not-saved') return 'Not saved';
        if (state === 'stopped') return 'Saving off';
        if (state === 'readonly') return 'Read-only';
        return 'Waiting to sync';
    }

    function burnChipText(expiresAt) {
        const remaining = Number(expiresAt) - Date.now();
        if (remaining <= 0) return '🔥 Burn expired';
        return '🔥 Burns in ' + QPSync.formatTimeLeft(remaining);
    }

    function refreshNotesHomeCardStatus(state) {
        if (typeof state === 'string') lastSaveStatusState = state;
        if (!notesHomeEl) return;
        const label = cardSyncLabel(lastSaveStatusState);
        notesHomeEl.querySelectorAll('.nh-card-sync').forEach(el => {
            el.setAttribute('data-sync-state', lastSaveStatusState);
            if (el.textContent !== label) el.textContent = label;
        });
    }

    function refreshNotesHomeBurnChips() {
        if (!notesHomeEl) return;
        notesHomeEl.querySelectorAll('[data-burn-tid]').forEach(el => {
            const tid = el.getAttribute('data-burn-tid');
            const at = Number(noteBurnAt[tid]) || 0;
            if (at > 0) {
                const next = burnChipText(at);
                if (el.textContent !== next) el.textContent = next;
                el.classList.toggle('expired', at <= Date.now());
            }
        });
    }

    function buildNoteCard(tid) {
        const tab = tabsData[tid];
        if (!tab) return null;
        const meta = normalizeNoteMeta(tab);
        const canMutate = !isReadOnly && !isBurnMode && !isDuressUnlocked;
        const isLocked = !!(tab.is_secret && !tab.secret_pass);
        const isDraw = !!(tab.name && tab.name.endsWith('.draw'));
        const title = noteDisplayTitle(tab);

        const card = document.createElement('article');
        card.className = 'nh-card' + (meta.color ? ' nh-color-' + meta.color : '');
        card.setAttribute('data-tid', tid);
        card.setAttribute('role', 'link');
        card.setAttribute('tabindex', '0');
        card.setAttribute('aria-label', `Open note ${title}${meta.labels.length ? ', labels: ' + meta.labels.join(', ') : ''}${isLocked ? ', locked' : ''}`);
        if (tid === activeTabId) card.setAttribute('aria-current', 'true');

        const top = document.createElement('div');
        top.className = 'nh-card-top';
        const icon = document.createElement('span');
        icon.className = 'nh-card-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = isLocked ? '🔒' : (isDraw ? '🎨' : '📝');
        const titleEl = document.createElement('h3');
        titleEl.className = 'nh-card-title';
        titleEl.textContent = title;
        top.appendChild(icon);
        top.appendChild(titleEl);

        const menuBtn = document.createElement('button');
        menuBtn.type = 'button';
        menuBtn.className = 'nh-card-menu';
        menuBtn.textContent = '⋯';
        menuBtn.title = 'Note options';
        menuBtn.setAttribute('aria-label', `Options for ${title}`);
        menuBtn.setAttribute('aria-haspopup', 'dialog');
        menuBtn.setAttribute('data-focus-key', 'menu:' + tid);
        menuBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            openNoteMetaPopover(tid, menuBtn);
        });
        top.appendChild(menuBtn);
        card.appendChild(top);

        const preview = document.createElement('p');
        preview.className = 'nh-card-preview';
        preview.textContent = noteDisplayPreview(tab);
        card.appendChild(preview);

        const metaRow = document.createElement('div');
        metaRow.className = 'nh-card-meta';
        if (!isLocked && !isDraw) {
            const wordCount = QPSync.countWords(tab.content || '');
            const wordsEl = document.createElement('span');
            wordsEl.className = 'nh-card-words';
            wordsEl.textContent = `${wordCount} ${wordCount === 1 ? 'word' : 'words'}`;
            metaRow.appendChild(wordsEl);
        }
        if (!isLocked) {
            const size = document.createElement('span');
            size.className = 'note-data-size';
            renderNoteSize(size, tab);
            metaRow.appendChild(size);
        }
        const syncEl = document.createElement('span');
        syncEl.className = 'nh-card-sync';
        syncEl.setAttribute('data-sync-state', lastSaveStatusState);
        syncEl.textContent = cardSyncLabel(lastSaveStatusState);
        metaRow.appendChild(syncEl);
        card.appendChild(metaRow);

        const viewInfo = noteViews[tid];
        const burnAt = Number(noteBurnAt[tid]) || 0;
        if (viewInfo || burnAt > 0) {
            const badges = document.createElement('div');
            badges.className = 'nh-card-badges';
            if (viewInfo) {
                const sharedChip = document.createElement('span');
                sharedChip.className = 'nh-chip nh-chip-shared';
                sharedChip.textContent = viewInfo.expiresAt && Date.now() > viewInfo.expiresAt ? '🔗 Link expired' : '🔗 Shared';
                badges.appendChild(sharedChip);
            }
            if (burnAt > 0) {
                const burnChip = document.createElement('span');
                burnChip.className = 'nh-chip nh-chip-burn' + (burnAt <= Date.now() ? ' expired' : '');
                burnChip.setAttribute('data-burn-tid', tid);
                burnChip.textContent = burnChipText(burnAt);
                badges.appendChild(burnChip);
            }
            card.appendChild(badges);
        }

        const visibleLabels = meta.labels.filter(label => !isFavorite(label));
        if (visibleLabels.length) {
            const labelsRow = document.createElement('div');
            labelsRow.className = 'nh-card-labels';
            visibleLabels.forEach(label => {
                const chip = document.createElement('span');
                chip.className = 'nh-label';
                chip.textContent = isNotebook(label) ? '▱ ' + label.slice(1) : '#' + label;
                labelsRow.appendChild(chip);
            });
            card.appendChild(labelsRow);
        }

        const foot = document.createElement('div');
        foot.className = 'nh-card-foot';
        if (canMutate) {
            const pinBtn = document.createElement('button');
            pinBtn.type = 'button';
            pinBtn.className = 'nh-pin-btn' + (meta.pinned ? ' active' : '');
            pinBtn.textContent = '📌';
            pinBtn.title = meta.pinned ? 'Unpin note' : 'Pin note';
            pinBtn.setAttribute('aria-label', (meta.pinned ? 'Unpin ' : 'Pin ') + title);
            pinBtn.setAttribute('aria-pressed', meta.pinned ? 'true' : 'false');
            pinBtn.setAttribute('data-focus-key', 'pin:' + tid);
            pinBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                updateNoteMeta(tid, { pinned: !normalizeNoteMeta(tabsData[tid]).pinned });
            });
            foot.appendChild(pinBtn);
            const star = document.createElement('button');
            const favorite = meta.labels.some(isFavorite);
            star.type = 'button';
            star.className = 'nh-star';
            star.textContent = favorite ? '★' : '☆';
            star.title = favorite ? 'Remove from favorites' : 'Add to favorites';
            star.setAttribute('aria-label', star.title + ' · ' + title);
            star.setAttribute('aria-pressed', String(favorite));
            star.dataset.focusKey = 'favorite:' + tid;
            star.addEventListener('click', event => {
                event.stopPropagation();
                const labels = normalizeNoteMeta(tabsData[tid]).labels;
                const on = labels.some(isFavorite);
                if (!on && labels.length >= NOTE_LABEL_LIMIT) return showToast('Remove a label first. Favorites and notebooks share the eight-label limit.', 'info');
                updateNoteMeta(tid, { labels: on ? labels.filter(label => !isFavorite(label)) : [...labels, FAVORITE_LABEL] });
            });
            foot.appendChild(star);
        } else {
            const lockNote = document.createElement('span');
            lockNote.className = 'nh-label';
            lockNote.textContent = 'Read-only';
            foot.appendChild(lockNote);
        }
        const time = document.createElement('span');
        time.className = 'nh-card-time';
        time.textContent = formatNoteTime(tab.updated_at);
        foot.appendChild(time);
        card.appendChild(foot);

        card.addEventListener('click', (event) => {
            if (event.target.closest('button')) return;
            openNoteFromHome(tid);
        });
        card.addEventListener('keydown', (event) => {
            // Let Enter/Space activate a focused menu or pin button normally.
            if (event.target !== card) return;
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openNoteFromHome(tid);
            }
        });
        return card;
    }

    function buildNotesGroup(groupTitle, tids) {
        const wrap = document.createElement('div');
        const heading = document.createElement('div');
        heading.className = 'notes-group-title';
        heading.textContent = groupTitle;
        if (groupTitle) wrap.appendChild(heading);
        const grid = document.createElement('div');
        grid.className = 'notes-grid';
        tids.forEach(tid => {
            const card = buildNoteCard(tid);
            if (card) grid.appendChild(card);
        });
        wrap.appendChild(grid);
        return wrap;
    }

    // Wiki links are ordinary text. Resolve names within this workspace only.
    const wikiPattern = /\[\[([^\[\]\r\n]{1,256})\]\]/g;
    function wikiKey(name) {
        return name.trim().normalize('NFC').toLowerCase();
    }
    function linkable(tab) {
        return !!tab && !tab.is_secret && !/\.draw$/i.test(tab.name);
    }
    function noteDirectory(tabs, ids) {
        const exact = new Map(), aliases = new Map(), names = new Map();
        function add(map, name, id) {
            const key = wikiKey(name);
            if (key) map.set(key, map.has(key) && map.get(key) !== id ? null : id);
        }
        for (const id of ids) {
            const tab = tabs[id];
            if (!linkable(tab)) continue;
            const name = String(tab.name || 'note.txt');
            names.set(id, name);
            add(exact, name, id);
            add(aliases, name.replace(/\.(txt|md|markdown)$/i, ''), id);
            add(aliases, noteDisplayTitle(tab), id);
        }
        return {names, resolve(name) {
            const key = wikiKey(name);
            return exact.has(key) ? exact.get(key) : aliases.get(key);
        }};
    }
    function noteConnections(tabs, directory) {
        const graph = new Map();
        for (const id of directory.names.keys()) {
            graph.set(id, {out:new Set(), incoming:new Set(), missing:new Set()});
        }
        for (const [id, node] of graph) {
            const body = String(tabs[id].content || '');
            if (!body.includes('[[')) continue;
            let fence = '';
            for (const line of body.split(/\r?\n/)) {
                const marker = line.match(/^\s*(```+|~~~+)(.*)$/);
                if (marker) {
                    if (!fence) fence = marker[1];
                    else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
                    continue;
                }
                if (fence || !line.includes('[[')) continue;
                for (const match of line.replace(/`+[^`]*`+/g, ' ').matchAll(wikiPattern)) {
                    if (match.input[match.index - 1] === '\\') continue;
                    const name = match[1].trim();
                    if (!name) continue;
                    const target = directory.resolve(name);
                    if (!target) node.missing.add(name);
                    else if (target !== id) {
                        node.out.add(target);
                        graph.get(target).incoming.add(id);
                    }
                }
            }
        }
        return graph;
    }

    const explorer = document.getElementById('note-explorer');
    const exploreQuery = document.getElementById('explorer-query');
    const exploreFocus = document.getElementById('explorer-focus');
    const exploreResults = document.getElementById('explorer-results');
    const exploreTip = document.getElementById('explorer-tip');
    let exploring = null;
    function explorerAllowed() {
        return isAppInitialized && !isBurnMode && !isDuressUnlocked && !isPanicActive &&
            !cover.open && !changingWorkspace;
    }
    function exploreElement(tag, text, className = '') {
        const el = document.createElement(tag);
        el.className = className;
        el.textContent = text;
        return el;
    }
    function openLinkedNote(id) {
        if (!explorerAllowed() || !linkable(tabsData[id])) return;
        if (explorer.open) explorer.close();
        openNoteFromHome(id);
    }
    function noteButton(id, action = openLinkedNote) {
        const name = exploring.directory.names.get(id);
        const button = exploreElement('button', name, 'explore-note');
        button.title = name;
        button.addEventListener('click', () => {
            if (exploring && exploring.token === currentToken && explorerAllowed() && linkable(tabsData[id])) action(id);
        });
        return button;
    }
    function offerLink(id) {
        const {directory, source} = exploring;
        const name = directory.names.get(id);
        if (notesHomeOpen || id === source || !directory.names.has(source) || isReadOnly ||
            editor.readOnly || isMarkdown || multiNoteMode > 1 || /[\[\]\r\n]/.test(name) ||
            name.length > 256 || directory.resolve(name) !== id) return null;
        const button = exploreElement('button', '+ Link', 'add-wiki');
        button.setAttribute('aria-label', 'Insert link to ' + name);
        button.addEventListener('click', () => {
            if (!exploring || !explorerAllowed() || exploring.token !== currentToken || activeTabId !== source ||
                isReadOnly || editor.readOnly || !linkable(tabsData[source]) ||
                noteDirectory(tabsData, tabOrder).resolve(name) !== id) return;
            const pos = exploring.caret;
            explorer.close();
            stopCipherGlitchAnimation();
            editor.setRangeText('[[' + name + ']]', pos, pos, 'end');
            editor.dispatchEvent(new Event('input', {bubbles:true}));
            editor.focus();
        });
        return button;
    }
    function showSwitcher() {
        const query = wikiKey(exploreQuery.value);
        const matches = [...exploring.directory.names].filter(([id,name]) =>
            wikiKey(name).includes(query) || wikiKey(noteDisplayTitle(tabsData[id])).includes(query));
        matches.sort(([a,x],[b,y]) => Number(wikiKey(y).startsWith(query)) - Number(wikiKey(x).startsWith(query))
            || (tabsData[b].updated_at || 0) - (tabsData[a].updated_at || 0));
        exploreResults.replaceChildren();
        for (const [id] of matches.slice(0,60)) {
            const row = exploreElement('div', '', 'explore-row');
            const open = noteButton(id);
            if (id === activeTabId) open.append(exploreElement('small', 'Current'));
            row.append(open);
            const insert = offerLink(id);
            if (insert) row.append(insert);
            exploreResults.append(row);
        }
        if (!matches.length) exploreResults.append(exploreElement('p','No matching text notes.'));
        exploreTip.textContent = (matches.length > 60 ? 'Showing 60 matches. Refine your search. ' : '') +
            '↑ ↓ to navigate · Enter to open. Protected notes and drawings stay out of this view.';
    }
    function showGraph(id, node, page = 0) {
        const neighbors = [...new Set([...node.out, ...node.incoming])];
        const map = exploreElement('div', '', 'note-map');
        const hub = noteButton(id);
        hub.classList.add('map-center');
        map.append(hub);
        const nodes = neighbors.slice(page * 6, page * 6 + 6);
        const slots = [[1],[1,4],[0,2,4],[0,2,3,5],[0,1,2,3,5],[0,1,2,3,4,5]][nodes.length-1];
        nodes.forEach((target,i) => {
            const slot = slots[i];
            const button = noteButton(target, next => {
                exploreFocus.value = next;
                renderExplorer('graph');
                exploreResults.querySelector('.map-center')?.focus({preventScroll:true});
            });
            const direction = node.out.has(target) ? node.incoming.has(target) ? 'Both' : 'Link' : 'Backlink';
            button.prepend(exploreElement('small',direction));
            button.style.gridArea = (slot < 3 ? 1 : 3) + ' / ' + (slot % 3 + 1);
            const edge = exploreElement('span','','map-edge');
            edge.style.setProperty('--direction', [ -135,-90,-45,135,90,45 ][slot] + 'deg');
            edge.style.width = slot % 3 === 1 ? '33.33%' : '47.14%';
            map.append(edge,button);
        });
        exploreResults.append(map);
        if (neighbors.length > 6) {
            const next = exploreElement('button', 'More connections · ' + (page+1) + '/' + Math.ceil(neighbors.length/6));
            next.onclick = () => {
                exploreResults.replaceChildren();
                showGraph(id,node,(page+1) % Math.ceil(neighbors.length/6));
            };
            exploreResults.append(next);
        }
        exploreTip.textContent = (neighbors.length ? 'Select a neighbor to explore it. Select the center to open the note.' :
            'No connections yet. Type [[Note name]] in a note to connect it to another.') +
            ' Protected notes and drawings are excluded.';
    }
    function renderExplorer(mode) {
        exploring.mode = mode;
        explorer.querySelectorAll('[data-explore]').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.explore === mode)));
        exploreQuery.hidden = mode !== 'switch';
        exploreFocus.hidden = mode === 'switch' || !exploring.directory.names.size;
        exploreResults.replaceChildren();
        if (mode === 'switch') {
            showSwitcher();
            exploreQuery.focus();
            return;
        }
        if (!exploring.directory.names.size) {
            exploreTip.textContent = 'Open an unprotected text note to start linking notes.';
            return;
        }
        if (exploring.token !== currentToken || [...exploring.directory.names].some(([key,name]) =>
            !linkable(tabsData[key]) || tabsData[key].name !== name)) {
            explorer.close();
            return;
        }
        if (!exploring.graph) exploring.graph = noteConnections(tabsData,exploring.directory);
        const id = exploreFocus.value;
        const node = exploring.graph.get(id);
        if (mode === 'graph') { showGraph(id,node); return; }
        for (const [title,links] of [['Links',node.out],['Backlinks',node.incoming]]) {
            exploreResults.append(exploreElement('h3',title + ' · ' + links.size));
            for (const target of links) exploreResults.append(noteButton(target));
        }
        if (node.missing.size) {
            exploreResults.append(exploreElement('h3','Unresolved'));
            for (const name of node.missing) exploreResults.append(exploreElement('p', '[[' + name + ']]'));
        }
        exploreTip.textContent = 'Type [[Note name]] or use Switch → + Link while editing. Use the full filename for duplicate titles. Protected notes and drawings are excluded.';
    }
    function openExplorer(mode) {
        if (!explorerAllowed() || document.querySelector('dialog[open]') || isAnyModalOpen()) return;
        closeAllDropdowns();
        ensureTabOrder();
        const directory = noteDirectory(tabsData,tabOrder);
        exploring = {directory, source:activeTabId, token:currentToken, caret:editor.selectionEnd};
        exploreFocus.replaceChildren();
        for (const [id,name] of directory.names) exploreFocus.add(new Option(name,id));
        if (directory.names.has(activeTabId)) exploreFocus.value = activeTabId;
        exploreQuery.value = '';
        explorer.showModal();
        renderExplorer(mode);
    }
    explorer.addEventListener('close', () => {
        if (explorer.open) return;
        exploring = null;
        exploreFocus.replaceChildren();
        exploreResults.replaceChildren();
        exploreQuery.value = exploreTip.textContent = '';
    });
    document.getElementById('explorer-close').onclick = () => explorer.close();
    document.getElementById('switch-note-btn').onclick = () => openExplorer('switch');
    document.getElementById('connections-btn').onclick = () => openExplorer('links');
    document.getElementById('graph-btn').onclick = () => openExplorer('graph');
    explorer.querySelectorAll('[data-explore]').forEach(b => b.onclick = () => renderExplorer(b.dataset.explore));
    exploreFocus.onchange = () => renderExplorer(exploring.mode);
    exploreQuery.oninput = showSwitcher;
    explorer.addEventListener('keydown', event => {
        if (event.isComposing || exploring?.mode !== 'switch') return;
        const buttons = [...exploreResults.querySelectorAll('.explore-note')];
        if (!buttons.length) return;
        const index = buttons.indexOf(event.target);
        if (event.target !== exploreQuery && index < 0) return;
        if (event.key === 'Enter' && index < 0) { event.preventDefault(); buttons[0].click(); }
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = event.key === 'ArrowDown' ? index+1 : index<0 ? buttons.length-1 : index-1;
            (buttons[next] || exploreQuery).focus();
        }
    });

    function wireWikiLinks(root) {
        if (!linkable(tabsData[activeTabId]) || isBurnMode || isDuressUnlocked || !root.textContent.includes('[[')) return;
        const directory = noteDirectory(tabsData,tabOrder);
        const walker = document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) {
            const node = walker.currentNode;
            if (node.data.includes('[[') && !node.parentElement.closest('code,pre,a,button,svg,math,textarea,select')) nodes.push(node);
        }
        for (const node of nodes) {
            let offset = 0;
            const fragment = document.createDocumentFragment();
            for (const match of node.data.matchAll(wikiPattern)) {
                const id = directory.resolve(match[1]);
                if (!id || id === activeTabId) continue;
                const button = exploreElement('button',match[1],'wiki-link');
                button.type = 'button';
                button.onclick = () => openLinkedNote(id);
                fragment.append(node.data.slice(offset,match.index),button);
                offset = match.index + match[0].length;
            }
            if (offset) { fragment.append(node.data.slice(offset)); node.replaceWith(fragment); }
        }
    }

    function deskTotals(tabs, ids) {
        let recent = null, words = 0, open = 0, done = 0;
        for (const id of ids) {
            const tab = tabs[id];
            if (!linkable(tab)) continue;
            if (!recent || Number(tab.updated_at || 0) > Number(tabs[recent].updated_at || 0)) recent = id;
            const text = String(tab.content || '');
            words += QPSync.countWords(text);
            if (text.includes('[')) for (const item of checklistItems(tab)) item.done ? done++ : open++;
        }
        return {recent, words, open, done};
    }
    function deskPreferences(raw) {
        let value;
        try { value = JSON.parse(raw); } catch {}
        return {
            width:['wide','book'].includes(value?.width) ? value.width : 'full',
            space:['compact','airy'].includes(value?.space) ? value.space : 'normal',
            show:value?.show !== false,
            pins:Array.isArray(value?.pins) ? ['switch','graph','zen','recent','privacy'].filter(k=>value.pins.includes(k)) : ['switch','graph','zen']
        };
    }

    const studioEl = id => document.getElementById(id);
    const desk = studioEl('my-desk'), studio = studioEl('writing-studio');
    const deskKey = 'quickpad_writing_layout';
    let layoutPrefs = deskPreferences(safeStorageGet(deskKey));
    const deskTools = {
        switch:['⇄ Switch',()=>openExplorer('switch')],
        graph:['◎ Graph',()=>openExplorer('graph')],
        zen:['◐ Zen',()=>{ if (studioEl('desk-resume').hidden) return; studioEl('desk-resume').click(); zenBtn.click(); }],
        recent:['◷ Recent',()=>chooseLibraryView('recent')],
        privacy:['◇ Privacy',()=>studioEl('library-shield').click()]
    };
    for (const [key,[name]] of Object.entries(deskTools)) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = key;
        label.append(input,name);
        studioEl('studio-pins').append(label);
    }
    function applyStudio() {
        document.body.dataset.pageWidth = layoutPrefs.width;
        document.body.dataset.lineSpace = layoutPrefs.space;
        studioEl('studio-width').value = layoutPrefs.width;
        studioEl('studio-space').value = layoutPrefs.space;
        studioEl('studio-show').checked = layoutPrefs.show;
        studio.querySelectorAll('#studio-pins input').forEach(el=>el.checked = layoutPrefs.pins.includes(el.value));
        const actions = studioEl('desk-actions');
        actions.replaceChildren();
        for (const key of layoutPrefs.pins) {
            const [name,fn] = deskTools[key];
            const button = document.createElement('button');
            button.textContent = name;
            button.dataset.tool = key;
            button.onclick = fn;
            actions.append(button);
        }
    }
    function renderDesk(ids, visible) {
        desk.hidden = !visible || !layoutPrefs.show || isDuressUnlocked || isBurnMode;
        const resume = studioEl('desk-resume');
        resume.querySelector('strong').textContent = '';
        resume.onclick = null;
        studioEl('desk-words').textContent = studioEl('desk-tasks').textContent = '';
        const ring = studioEl('desk-progress');
        ring.hidden = true;
        ring.querySelector('strong').textContent = '';
        ring.style.removeProperty('--done');
        if (desk.hidden) return;
        const {recent,words,open,done} = deskTotals(tabsData,ids);
        resume.hidden = !recent;
        const zen = desk.querySelector('[data-tool="zen"]');
        if (zen) zen.hidden = !recent;
        if (open + done) {
            const percent = Math.round(100 * done / (open + done)) + '%';
            ring.querySelector('strong').textContent = percent;
            ring.style.setProperty('--done',percent);
            ring.hidden = false;
        }
        if (recent) {
            resume.querySelector('strong').textContent = noteDisplayTitle(tabsData[recent]);
            resume.onclick = () => { if (linkable(tabsData[recent])) openNoteFromHome(recent); };
        }
        studioEl('desk-date').textContent = new Date().toLocaleDateString(undefined,{weekday:'long',month:'short',day:'numeric'});
        studioEl('desk-words').textContent = words.toLocaleString() + (words === 1 ? ' word' : ' words');
        studioEl('desk-tasks').textContent = open + ' open · ' + done + ' done';
    }
    function editStudio() {
        closeAllDropdowns();
        if (!studio.open && !cover.open && !isDuressUnlocked && !isBurnMode) studio.showModal();
    }
    studioEl('studio-settings').onclick = studioEl('desk-settings').onclick = editStudio;
    studioEl('studio-close').onclick = () => studio.close();
    studioEl('desk-progress').onclick = studioEl('desk-tasks').onclick = () => chooseLibraryView('tasks');
    function saveStudio(next) {
        layoutPrefs = next;
        safeStorageSet(deskKey,JSON.stringify(next));
        applyStudio();
        if (notesHomeOpen) renderNotesHome();
        else requestAnimationFrame(()=>{ updateAllVisiblePeerCursors(); if (isFocusMode) scheduleFocusDimmingUpdate(); });
    }
    studioEl('studio-reset').onclick = () => saveStudio(deskPreferences(null));
    studio.onchange = () => saveStudio({
        width:studioEl('studio-width').value, space:studioEl('studio-space').value,
        show:studioEl('studio-show').checked,
        pins:[...studio.querySelectorAll('#studio-pins input:checked')].map(input=>input.value)
    });
    applyStudio();

    const taskPanel = document.getElementById('task-panel');
    const taskResults = document.getElementById('task-results');
    let taskStatus = 'open', taskLimit = 80;
    taskPanel.querySelectorAll('[data-status]').forEach(button => {
        button.addEventListener('click', () => {
            taskStatus = button.dataset.status;
            taskLimit = 80;
            renderNotesHome();
        });
    });

    async function jumpToTask(tid, task) {
        if (!tabsData[tid] || tabsData[tid].is_secret || isDuressUnlocked || isBurnMode) return;
        await switchTab(tid);
        if (activeTabId !== tid || tabsData[tid]?.is_secret || cover.open) return;
        if (isMarkdown && !isSplitMode) mdToggleBtn.click();
        stopCipherGlitchAnimation();
        if (editor.value.slice(task.start, task.start + task.line.length) !== task.line) {
            showToast('The task moved. Reopen Tasks to refresh its position.', 'info');
            return;
        }
        editor.focus();
        editor.setSelectionRange(task.start, task.start + task.line.length);
        const coords = getCaretCoordinates(editor, task.start);
        if (coords) editor.scrollTop = Math.max(0, coords.localTop - editor.clientHeight * .35);
    }

    function renderTasks(ids, query) {
        let done = 0, total = 0, hits = 0;
        const fragment = document.createDocumentFragment();
        taskPanel.querySelectorAll('[data-status]').forEach(button => {
            button.setAttribute('aria-pressed', String(taskStatus === button.dataset.status));
        });
        for (const tid of ids) {
            const tab = tabsData[tid];
            if (tab.is_secret || !libraryMatches(tab, 'all', '', notesHomeLabelFilter)) continue;
            const title = noteDisplayTitle(tab);
            const byTitle = !query || title.toLowerCase().includes(query);
            for (const task of checklistItems(tab)) {
                if (!byTitle && !task.text.toLowerCase().includes(query)) continue;
                total++;
                if (task.done) done++;
                if (taskStatus !== 'all' && task.done !== (taskStatus === 'done')) continue;
                if (++hits > taskLimit) continue;
                const row = document.createElement('button');
                row.type = 'button';
                row.className = task.done ? 'task-row done' : 'task-row';
                row.dataset.focusKey = 'task:' + tid + ':' + task.start;
                const text = document.createElement('span');
                text.textContent = task.text;
                const source = document.createElement('small');
                source.textContent = title + ' · Line ' + task.lineNumber + (task.done ? ' · Done' : '');
                row.append(text, source);
                row.addEventListener('click', () => jumpToTask(tid, task));
                fragment.append(row);
            }
        }
        const progress = document.getElementById('task-progress');
        progress.max = total || 1;
        progress.value = done;
        document.getElementById('task-summary').textContent = total
            ? done + ' of ' + total + ' complete · ' + (total - done) + ' open' +
              (hits ? '' : taskStatus === 'open' ? ' · All caught up!' : ' · No completed tasks yet')
            : query || notesHomeLabelFilter ? 'No matching tasks' : 'No tasks yet';
        if (hits > taskLimit) {
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'btn';
            more.textContent = 'Show more tasks';
            more.addEventListener('click', () => {
                const firstNew = taskLimit;
                taskLimit += 80;
                renderNotesHome();
                taskResults.children[firstNew]?.focus();
            });
            fragment.append(more);
        }
        taskResults.replaceChildren(fragment);
    }

    function renderNotesHome() {
        if (!notesHomeEl || !notesHomeGroups) return;
        ensureTabOrder();
        // Pinning or filtering rebuilds the card that held focus. Remember its
        // stable key and put focus back on the new node.
        const homeFocusKey = (document.activeElement && notesHomeEl.contains(document.activeElement))
            ? document.activeElement.getAttribute('data-focus-key')
            : null;
        const canMutate = !isReadOnly && !isBurnMode && !isDuressUnlocked;
        if (notesHomeNewBtn) notesHomeNewBtn.disabled = !canMutate;
        if (typeof captureActiveEditorState === 'function' && canMutate) {
            try { captureActiveEditorState(); } catch (e) {}
        }

        const collected = collectNoteLabels();
        renderLibraryNav(notebookTree(collected));
        const allLabels = collected.filter(label => !isNotebook(label) && !isFavorite(label));
        if (notesHomeLabelFilter && !allLabels.some(label => label.toLowerCase() === notesHomeLabelFilter.toLowerCase())) {
            notesHomeLabelFilter = '';
        }
        renderNotesHomeLabels(allLabels);

        const query = (notesHomeSearch ? notesHomeSearch.value : '').trim().toLowerCase();
        const allTids = tabOrder.filter(tid => !!tabsData[tid]);
        renderDesk(allTids, libraryView === 'all' && !query && !notesHomeLabelFilter);
        const taskView = libraryView === 'tasks';
        notesHomeEl.classList.toggle('show-tasks', taskView);
        taskPanel.hidden = !taskView;
        notesHomeSearch.placeholder = taskView ? 'Search tasks or notes' : 'Search notes';
        notesHomeSearch.setAttribute('aria-label', notesHomeSearch.placeholder);
        if (taskView) renderTasks(allTids, query);
        else taskResults.replaceChildren();
        const visibleTids = taskView ? [] : allTids.filter(tid => libraryMatches(tabsData[tid], libraryView, query, notesHomeLabelFilter));
        notesHomeGroups.replaceChildren();
        if (libraryView === 'recent') {
            visibleTids.sort((a, b) => (Number(tabsData[b].updated_at) || 0) - (Number(tabsData[a].updated_at) || 0));
            if (visibleTids.length) notesHomeGroups.appendChild(buildNotesGroup('Last edited', visibleTids));
        } else {
            const pinned = visibleTids.filter(tid => tabsData[tid].pinned);
            const rest = visibleTids.filter(tid => !tabsData[tid].pinned);
            if (pinned.length) notesHomeGroups.appendChild(buildNotesGroup('📌 Pinned', pinned));
            if (rest.length) notesHomeGroups.appendChild(buildNotesGroup(pinned.length ? 'Other notes' : '', rest));
        }
        const isFiltering = !!query || !!notesHomeLabelFilter || libraryView !== 'all';
        libraryClear.hidden = !isFiltering;
        if (notesHomeEmpty) {
            notesHomeEmpty.classList.toggle('hidden', visibleTids.length > 0);
            const emptyTitle = notesHomeEmpty.querySelector('.notes-home-empty-title');
            const emptyText = notesHomeEmpty.querySelector('.notes-home-empty-text');
            if (emptyTitle) emptyTitle.textContent = isFiltering && allTids.length ? 'No notes match' : 'No notes here yet';
            if (emptyText) emptyText.textContent = isFiltering && allTids.length
                ? (query || notesHomeLabelFilter ? 'Try another search or clear the filters.' :
                    libraryView === 'favorites' ? 'Select the star on a note to add it here.' :
                    libraryView === 'pinned' ? 'Pin a note to keep it at the top.' : 'Password-protected notes appear here.')
                : 'Create a note to see it as a card.';
        }
        if (notesHomeCount) {
            if (taskView) notesHomeCount.textContent = '';
            else if (isFiltering) {
                notesHomeCount.textContent = `${visibleTids.length} of ${allTids.length} notes`;
            } else {
                notesHomeCount.textContent = `${allTids.length} ${allTids.length === 1 ? 'note' : 'notes'}`;
            }
        }
        if (homeFocusKey) {
            const restore = Array.from(notesHomeEl.querySelectorAll('[data-focus-key]'))
                .find(el => el.getAttribute('data-focus-key') === homeFocusKey && !el.disabled);
            if (restore) {
                try { restore.focus({ preventScroll: true }); } catch (e) {}
            }
        }
    }

    function openNoteFromHome(tid) {
        if (!tabsData[tid]) return;
        setNotesHome(false);
        switchTab(tid);
    }

    // The nav button is the only place the open note's name appears now that
    // the tab strip is gone. In the grid it reads "Notes"; in the editor it
    // shows the note name and still returns to the grid.
    function syncNotesHomeNav() {
        if (!notesHomeBtn) return;
        const label = notesHomeBtn.querySelector('.notes-home-nav-label');
        const tab = !notesHomeOpen && activeTabId ? tabsData[activeTabId] : null;
        const text = tab ? noteDisplayTitle(tab) : 'Notes';
        if (label && label.textContent !== text) label.textContent = text;
        const shortcutHint = isMacPlatform ? '⌥G' : 'Alt+G';
        notesHomeBtn.title = notesHomeOpen ? `All notes (${shortcutHint})` : `Back to all notes (${shortcutHint})`;
        notesHomeBtn.setAttribute('aria-label', notesHomeOpen
            ? 'All notes'
            : `Back to all notes. Current note: ${text}`);
    }

    function setNotesHome(open) {
        if (!notesHomeEl) return;
        if (open && (isBurnMode || isDuressUnlocked)) return;
        if (open && document.body.classList.contains('zen-mode')) zenExitBtn?.click();
        notesHomeOpen = !!open;
        queueMicrotask(qpRefreshHistoryButtons);
        if (!notesHomeOpen && libraryView === 'tasks') taskResults.replaceChildren();
        document.body.classList.toggle('notes-home-open', notesHomeOpen);
        notesHomeEl.classList.toggle('hidden', !notesHomeOpen);
        if (notesHomeBtn) notesHomeBtn.classList.toggle('active', notesHomeOpen);
        closeNoteMetaPopover();
        if (notesHomeOpen) {
            if (typeof closeAllDropdowns === 'function') {
                try { closeAllDropdowns(); } catch (e) {}
            }
            renderNotesHome();
        } else {
            updateViewVisibility();
            if (editor && !isReadOnly && !isBurnMode && !isDuressUnlocked) editor.focus();
        }
        syncNotesHomeNav();
        updateVisibleNoteSizes();
    }

    function updateNoteMeta(tid, patch) {
        if (isReadOnly || isBurnMode || isDuressUnlocked) return false;
        const tab = tabsData[tid];
        if (!tab) return false;
        const before = normalizeNoteMeta(tab);
        const next = {
            pinned: patch.pinned !== undefined ? !!patch.pinned : before.pinned,
            color: patch.color !== undefined ? normalizeNoteColor(patch.color) : before.color,
            labels: patch.labels !== undefined ? normalizeNoteLabels(patch.labels) : before.labels
        };
        const pinChanged = next.pinned !== before.pinned;
        const colorChanged = next.color !== before.color;
        const labelsChanged = noteLabelListKey(next.labels) !== noteLabelListKey(before.labels);
        if (!pinChanged && !colorChanged && !labelsChanged) return false;

        const rev = nextNoteMetaRev();
        const labelRevs = cloneNoteLabelRevs(before.label_revs);
        if (labelsChanged) {
            const nextKeys = new Set(next.labels.map(label => label.toLowerCase()));
            next.labels.forEach(label => {
                const key = label.toLowerCase();
                if (!labelRevs[key] || !labelRevs[key].on) {
                    labelRevs[key] = { name: label, rev, on: true };
                }
            });
            Object.keys(labelRevs).forEach(key => {
                if (!nextKeys.has(key)) labelRevs[key] = { ...labelRevs[key], rev, on: false };
            });
        }

        tab.pinned = next.pinned;
        if (pinChanged) tab.pin_rev = rev;
        tab.color = next.color;
        if (colorChanged) tab.color_rev = rev;
        tab.labels = noteLabelsFromRevs(labelRevs);
        tab.label_revs = labelRevs;
        // Metadata has its own dirty set. Marking the tab content-dirty would
        // resend its body and could overwrite newer remote text with a stale
        // local copy when the user only pins, colors or labels a note.
        metadataDirtyTabIds.add(tid);

        if (notesHomeOpen) renderNotesHome();
        if (noteMetaPopoverTabId === tid) renderNoteMetaPopover();
        broadcastLocalSync({
            type: 'tabs_structure',
            tabs: tabsData,
            tab_order: tabOrder,
            senderId: myDeviceId
        });
        scheduleWorkspaceSave();
        return true;
    }

    function closeNoteMetaPopover(returnFocus) {
        if (!noteMetaPopover) return;
        const anchor = noteMetaPopoverAnchor;
        noteMetaPopover.classList.add('hidden');
        noteMetaPopoverTabId = null;
        noteMetaPopoverAnchor = null;
        if (returnFocus && anchor && document.body.contains(anchor) && typeof anchor.focus === 'function') {
            try { anchor.focus(); } catch (e) {}
        }
    }

    function positionNoteMetaPopover(anchor) {
        if (!noteMetaPopover || !anchor) return;
        const isSheet = window.innerWidth <= 680;
        noteMetaPopover.classList.toggle('nmp-sheet', isSheet);
        noteMetaPopover.style.left = '';
        noteMetaPopover.style.top = '';
        noteMetaPopover.style.bottom = '';
        if (isSheet) return;

        const rect = anchor.getBoundingClientRect();
        const width = noteMetaPopover.offsetWidth || 292;
        const height = noteMetaPopover.offsetHeight || 380;
        let left = rect.right - width;
        let top = rect.bottom + 6;
        if (left < 8) left = 8;
        if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
        if (top + height > window.innerHeight - 8) {
            const above = rect.top - height - 6;
            top = above > 8 ? above : Math.max(8, window.innerHeight - height - 8);
        }
        noteMetaPopover.style.left = Math.round(left) + 'px';
        noteMetaPopover.style.top = Math.round(top) + 'px';
    }

    function renderNoteMetaPopover() {
        const tab = tabsData[noteMetaPopoverTabId];
        if (!tab || !noteMetaPopover) {
            closeNoteMetaPopover();
            return;
        }
        const canMutate = !isReadOnly && !isBurnMode && !isDuressUnlocked;
        const meta = normalizeNoteMeta(tab);
        // Re-rendering removes the focused swatch/chip. Keep its key so focus
        // returns to the same control after an update.
        const focusKey = (document.activeElement && noteMetaPopover.contains(document.activeElement))
            ? document.activeElement.getAttribute('data-nmp-key')
            : null;

        if (nmpTitle) nmpTitle.textContent = noteDisplayTitle(tab);
        if (nmpPin) {
            nmpPin.disabled = !canMutate;
            nmpPin.classList.toggle('active', meta.pinned);
            nmpPin.setAttribute('aria-pressed', meta.pinned ? 'true' : 'false');
            nmpPin.setAttribute('data-nmp-key', 'pin');
        }
        if (nmpPinIcon) nmpPinIcon.textContent = '📌';
        if (nmpPinText) nmpPinText.textContent = meta.pinned ? 'Unpin note' : 'Pin note';

        if (nmpColors) {
            nmpColors.innerHTML = '';
            NOTE_COLOR_DEFS.forEach(def => {
                const swatch = document.createElement('button');
                swatch.type = 'button';
                swatch.className = 'nmp-swatch' + (def.id ? '' : ' nmp-swatch-none') + (meta.color === def.id ? ' active' : '');
                swatch.title = def.label;
                swatch.setAttribute('aria-label', def.label);
                swatch.setAttribute('aria-pressed', meta.color === def.id ? 'true' : 'false');
                swatch.setAttribute('data-nmp-key', 'color:' + (def.id || 'none'));
                swatch.disabled = !canMutate;
                if (def.css) swatch.style.background = def.css;
                swatch.addEventListener('click', () => updateNoteMeta(noteMetaPopoverTabId, { color: def.id }));
                nmpColors.appendChild(swatch);
            });
        }

        if (nmpLabels) {
            nmpLabels.innerHTML = '';
            const union = [];
            const seen = new Set();
            collectNoteLabels().concat(meta.labels).filter(label => !isFavorite(label)).forEach(label => {
                const key = label.toLowerCase();
                if (seen.has(key)) return;
                seen.add(key);
                union.push(label);
            });
            union.sort((a, b) => a.localeCompare(b));
            if (!union.length) {
                const empty = document.createElement('span');
                empty.className = 'nmp-label-empty';
                empty.textContent = 'No labels yet.';
                nmpLabels.appendChild(empty);
            } else {
                union.forEach(label => {
                    const key = label.toLowerCase();
                    const active = meta.labels.some(item => item.toLowerCase() === key);
                    const chip = document.createElement('button');
                    chip.type = 'button';
                    chip.className = 'nmp-label' + (active ? ' active' : '');
                    chip.textContent = isNotebook(label) ? '▱ ' + label.slice(1) : '#' + label;
                    chip.setAttribute('aria-pressed', active ? 'true' : 'false');
                    chip.setAttribute('data-nmp-key', 'label:' + key);
                    chip.disabled = !canMutate;
                    chip.addEventListener('click', () => {
                        const current = normalizeNoteMeta(tabsData[noteMetaPopoverTabId]).labels;
                        const isOn = current.some(item => item.toLowerCase() === key);
                        if (!isOn && current.length >= NOTE_LABEL_LIMIT) {
                            showToast(`A note can have up to ${NOTE_LABEL_LIMIT} labels.`, 'info');
                            return;
                        }
                        const next = isOn
                            ? current.filter(item => item.toLowerCase() !== key)
                            : current.concat(label);
                        updateNoteMeta(noteMetaPopoverTabId, { labels: next });
                    });
                    nmpLabels.appendChild(chip);
                });
            }
        }

        bookInput.disabled = bookAdd.disabled = !canMutate;
        if (nmpLabelInput) nmpLabelInput.disabled = !canMutate;
        if (nmpLabelAdd) nmpLabelAdd.disabled = !canMutate;
        if (nmpOpen) nmpOpen.disabled = false;
        if (nmpRename) nmpRename.disabled = !canMutate;
        if (nmpLock) {
            const isLockedSec = !!(tab.is_secret && !tab.secret_pass);
            const isUnlockedSec = !!(tab.is_secret && tab.secret_pass);
            nmpLock.disabled = !canMutate && !isLockedSec;
            const spans = nmpLock.querySelectorAll('span');
            if (spans.length >= 2) {
                spans[0].textContent = isUnlockedSec ? '🔓' : (isLockedSec ? '🔑' : '🔒');
                spans[1].textContent = isUnlockedSec ? 'Remove lock' : (isLockedSec ? 'Unlock note' : 'Lock note');
            }
        }
        if (nmpDelete) nmpDelete.disabled = !canMutate;
        if (nmpShare) {
            nmpShare.disabled = !canMutate;
            const spans = nmpShare.querySelectorAll('span');
            if (spans.length >= 2) spans[1].textContent = noteViews[noteMetaPopoverTabId] ? 'Shared view link' : 'Share view link';
        }
        const storage = document.getElementById('nmp-storage');
        if (storage) storage.disabled = !canMutate || !!noteBurnAt[noteMetaPopoverTabId] || !!countdownInterval || !!timerMinutes;
        document.getElementById('nmp-storage-label').textContent = isPrivateWorkspace() ? 'Sync this note' : 'Make a private copy';
        if (nmpBurn) {
            nmpBurn.disabled = !canMutate;
            if (nmpBurnText) {
                const at = Number(noteBurnAt[noteMetaPopoverTabId]) || 0;
                if (!at) nmpBurnText.textContent = 'Set burn timer';
                else if (at <= Date.now()) nmpBurnText.textContent = 'Burn timer expired';
                else nmpBurnText.textContent = 'Burns in ' + QPSync.formatTimeLeft(at - Date.now());
            }
        }

        if (focusKey) {
            const restore = Array.from(noteMetaPopover.querySelectorAll('[data-nmp-key]'))
                .find(el => el.getAttribute('data-nmp-key') === focusKey && !el.disabled);
            if (restore) {
                try { restore.focus({ preventScroll: true }); } catch (e) {}
            }
        }
    }

    document.getElementById('nmp-download')?.addEventListener('click', async () => {
        const tid = noteMetaPopoverTabId;
        const token = currentToken;
        if (!tid || !canRestoreBackup(token)) return;
        closeNoteMetaPopover();
        if (noteBurnAt[tid]) return showToast('Notes with burn timers cannot be downloaded here.', 'warning');
        if (!await showCustomConfirm('Download this note?', 'This download is an unencrypted file. Anyone who has it can read it.')) return;
        if (!canRestoreBackup(token) || noteBurnAt[tid]) return;
        captureActiveEditorState();
        const tab = tabsData[tid];
        if (!tab || (tab.is_secret && !tab.secret_pass)) return showToast('Unlock this note before downloading it.', 'warning');
        const name = (tab.name || 'note').replace(/[\\/:*?"<>|]/g, '_');
        if (name.endsWith('.draw')) {
            const data = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.exec(tab.content || '');
            if (!data) return showToast('This whiteboard has no downloadable image.', 'warning');
            const link = document.createElement('a');
            link.href = tab.content;
            link.download = name.slice(0,-5) + '.' + data[1];
            document.body.append(link); link.click(); link.remove();
            return;
        }
        const markdown = /\.(md|markdown)$/i.test(name);
        downloadFile(markdown || /\.txt$/i.test(name) ? name : name + '.txt',
            tab.content || '', markdown ? 'text/markdown' : 'text/plain');
    });

    document.getElementById('nmp-storage')?.addEventListener('click', async () => {
        const tid = noteMetaPopoverTabId;
        if (!tid || noteBurnAt[tid] || !canRestoreBackup(currentToken)) return;
        closeNoteMetaPopover();
        if (isPrivateWorkspace()) {
            showPrivateSyncOptions(tid);
        } else if (await showCustomConfirm('Make a private copy?',
            'This opens a device-only copy. It does not delete or stop syncing the original. Remove the synced original separately if you no longer want it there.')) {
            await copyOneNoteToMode(tid, true);
        }
    });

    function addNoteLabelFromInput() {
        const tid = noteMetaPopoverTabId;
        const tab = tabsData[tid];
        if (!tab || isReadOnly || isBurnMode || isDuressUnlocked || !nmpLabelInput) return;
        const label = normalizeNoteLabels([nmpLabelInput.value])[0];
        if (!label) return;
        const current = normalizeNoteMeta(tab).labels;
        if (current.length >= NOTE_LABEL_LIMIT && !current.some(item => item.toLowerCase() === label.toLowerCase())) {
            showToast(`A note can have up to ${NOTE_LABEL_LIMIT} labels.`, 'info');
            return;
        }
        updateNoteMeta(tid, { labels: current.concat(label) });
        nmpLabelInput.value = '';
        try { nmpLabelInput.focus(); } catch (e) {}
    }

    function openNoteMetaPopover(tid, anchor) {
        if (!noteMetaPopover || !tabsData[tid]) return;
        noteMetaPopoverTabId = tid;
        bookInput.value = '';
        nmpLabelInput.value = '';
        noteMetaPopoverAnchor = anchor || notesHomeBtn;
        renderNoteMetaPopover();
        noteMetaPopover.classList.remove('hidden');
        positionNoteMetaPopover(noteMetaPopoverAnchor);
        requestAnimationFrame(() => {
            if (noteMetaPopoverTabId !== tid) return;
            positionNoteMetaPopover(noteMetaPopoverAnchor);
            const firstControl = noteMetaPopover.querySelector('button:not(:disabled)');
            if (firstControl) {
                try { firstControl.focus({ preventScroll: true }); } catch (e) {}
            }
        });
    }

    if (notesHomeBtn) {
        notesHomeBtn.addEventListener('click', () => setNotesHome(true));
    }
    if (notesHomeNewBtn) {
        notesHomeNewBtn.addEventListener('click', async () => {
            if (isReadOnly || isBurnMode || isDuressUnlocked) return;
            const created = await createNewNoteTab();
            // Cancel returns to the grid instead of an editor the user did not ask for.
            if (!created && !isReadOnly && !isBurnMode && !isDuressUnlocked) setNotesHome(true);
        });
    }
    if (notesHomeSearch) {
        notesHomeSearch.addEventListener('input', scheduleNotesHomeRender);
    }
    if (nmpClose) {
        nmpClose.addEventListener('click', () => closeNoteMetaPopover(true));
    }
    if (nmpPin) {
        nmpPin.addEventListener('click', () => {
            const tab = tabsData[noteMetaPopoverTabId];
            if (!tab) return;
            updateNoteMeta(noteMetaPopoverTabId, { pinned: !normalizeNoteMeta(tab).pinned });
        });
    }
    if (nmpLabelAdd) {
        nmpLabelAdd.addEventListener('click', addNoteLabelFromInput);
    }
    if (nmpLabelInput) {
        nmpLabelInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                addNoteLabelFromInput();
            }
        });
    }
    if (nmpOpen) {
        nmpOpen.addEventListener('click', () => {
            const tid = noteMetaPopoverTabId;
            if (!tid || !tabsData[tid]) return;
            closeNoteMetaPopover();
            if (notesHomeOpen) setNotesHome(false);
            switchTab(tid);
        });
    }
    if (nmpRename) {
        nmpRename.addEventListener('click', async () => {
            const tid = noteMetaPopoverTabId;
            if (!tid || !tabsData[tid] || isReadOnly || isBurnMode || isDuressUnlocked) return;
            const currentName = tabsData[tid].name || 'note.txt';
            closeNoteMetaPopover();
            const nextName = await showCustomPrompt("Rename Note", "Enter a new name (use .draw for a whiteboard):", currentName);
            if (nextName && nextName.trim()) await renameNoteTab(tid, nextName.trim());
        });
    }
    if (nmpLock) {
        nmpLock.addEventListener('click', async () => {
            const tid = noteMetaPopoverTabId;
            const target = tid ? tabsData[tid] : null;
            if (!target) return;
            const isLockedSec = !!(target.is_secret && !target.secret_pass);
            if (!isLockedSec && (isReadOnly || isBurnMode || isDuressUnlocked)) return;
            closeNoteMetaPopover();
            // Locking or unlocking uses the vault screen in the editor view.
            if (notesHomeOpen) setNotesHome(false);
            if (activeTabId !== tid) await switchTab(tid);
            if (!isLockedSec && typeof lockCurrentTab === 'function') await lockCurrentTab();
        });
    }
    if (nmpDelete) {
        nmpDelete.addEventListener('click', async () => {
            const tid = noteMetaPopoverTabId;
            if (!tid || !tabsData[tid] || isReadOnly || isBurnMode || isDuressUnlocked) return;
            closeNoteMetaPopover();
            await performDeleteTab(tid);
        });
    }
    if (nmpShare) {
        nmpShare.addEventListener('click', () => {
            const tid = noteMetaPopoverTabId;
            if (!tid || !tabsData[tid] || isReadOnly || isBurnMode || isDuressUnlocked) return;
            closeNoteMetaPopover();
            openNoteShareModal(tid);
        });
    }
    if (nmpBurn) {
        nmpBurn.addEventListener('click', async () => {
            const tid = noteMetaPopoverTabId;
            if (!tid || !tabsData[tid] || isReadOnly || isBurnMode || isDuressUnlocked) return;
            closeNoteMetaPopover();
            await promptNoteBurnTimer(tid);
        });
    }

    if (noteMetaPopover) {
        noteMetaPopover.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeNoteMetaPopover(true);
            }
        });
    }

    document.addEventListener('pointerdown', (event) => {
        if (!noteMetaPopoverTabId) return;
        if (noteMetaPopover && noteMetaPopover.contains(event.target)) return;
        if (event.target && event.target.closest && event.target.closest('.nh-card-menu')) return;
        closeNoteMetaPopover();
    });

    window.addEventListener('resize', () => closeNoteMetaPopover());
    if (notesHomeEl) {
        notesHomeEl.addEventListener('scroll', () => closeNoteMetaPopover(), { passive: true });
    }

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && noteMetaPopoverTabId && !isPanicActive) {
            event.preventDefault();
            event.stopPropagation();
            closeNoteMetaPopover(true);
            return;
        }
    }, true);

    async function deleteActiveTab() {
        await performDeleteTab(activeTabId);
    }

    if (deleteTabMenuBtn) deleteTabMenuBtn.addEventListener('click', deleteActiveTab);

    // --- Multi-Note Side-by-Side View Engine (2 Notes View) ---
    function setMultiNoteLayout(count, tabIdForPane2 = null, fromRestore = false) {
        multiNoteMode = (count === 2) ? 2 : 1;
        ensureTabOrder();

        if (multiNoteMode > 1 && !fromRestore && notesHomeOpen) {
            setNotesHome(false);
        }

        // If Markdown preview mode or split mode is active, disable them gracefully
        if (multiNoteMode > 1) {
            if (isSplitMode) {
                isSplitMode = false;
                document.body.classList.remove('split-mode');
                if (splitToggleBtn) splitToggleBtn.innerHTML = `<span>🌗 Split View</span><kbd>${isMacPlatform ? '⌥S' : 'Alt+S'}</kbd>`;
                if (mdToggleBtn) {
                    mdToggleBtn.style.opacity = '1';
                    mdToggleBtn.style.pointerEvents = 'auto';
                }
            }
            if (isMarkdown) {
                isMarkdown = false;
                if (mdToggleBtn) mdToggleBtn.innerHTML = `<span>👁️ Markdown Preview</span><kbd>${isMacPlatform ? '⌥M' : 'Alt+M'}</kbd>`;
            }
            updateViewVisibility();
        }

        document.body.classList.remove('multi-note-active', 'multi-note-2');

        if (multiNoteMode === 1) {
            if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
            lastFocusedPane = 1;
            updateViewVisibility();
            if (editor && editor.style.display !== 'none' && !editor.readOnly) editor.focus();
            if (multiNote2Btn) multiNote2Btn.classList.remove('active');
            safeStorageSet('quickpad_multi_note_' + currentToken, '1');
            updateAllVisiblePeerCursors();
            if (typeof scheduleFocusDimmingUpdate === 'function') scheduleFocusDimmingUpdate();
            syncMyCursor();
            return;
        }

        document.body.classList.add('multi-note-active', 'multi-note-2');
        if (multiNote2Btn) multiNote2Btn.classList.add('active');

        // Ensure there are at least 2 tabs when editing is permitted (never synthesize tabs in Read-Only / Burn / Duress)
        const availableTabs = tabOrder.filter(tid => tabsData[tid]);
        if (availableTabs.length < 2 && !isReadOnly && !isBurnMode && !isDuressUnlocked) {
            const newTid = generateToken();
            tabsData[newTid] = { name: makeUniqueTabName('notes-2.txt'), content: '', is_encrypted: false };
            tabOrder.push(newTid);
            dirtyTabIds.add(newTid);
            isTabOrderDirty = true;
            tabsContentDirty = true;
            broadcastLocalSync({
                type: 'tabs_structure',
                tabs: tabsData,
                tab_order: tabOrder,
                senderId: myDeviceId
            });
            scheduleWorkspaceSave();
        }

        // Setup Pane 1 Header
        if (multiPane1Title) {
            multiPane1Title.innerText = `Pane 1: ${tabsData[activeTabId] ? tabsData[activeTabId].name : 'Note'}`;
        }

        // Determine Tab for Pane 2
        if (tabIdForPane2 && tabsData[tabIdForPane2]) {
            multiPaneTabs.pane2 = tabIdForPane2;
        } else if (!multiPaneTabs.pane2 || !tabsData[multiPaneTabs.pane2] || multiPaneTabs.pane2 === activeTabId) {
            const candidate = tabOrder.find(id => id !== activeTabId && tabsData[id]);
            multiPaneTabs.pane2 = candidate || activeTabId;
        }

        updateMultiPaneSelectors();
        loadMultiPaneContent(2);

        if (!isReadOnly) safeStorageSet('quickpad_multi_note_' + currentToken, '2');
        updateAllVisiblePeerCursors();
        if (typeof scheduleFocusDimmingUpdate === 'function') scheduleFocusDimmingUpdate();
        syncMyCursor();
        if (isLaserActive) {
            laserTrail = [];
            broadcastLaser(true);
        }
    }

    function updateMultiPaneSelectors() {
        ensureTabOrder();
        if (multiPane2Select) {
            const currentSelected = multiPaneTabs.pane2;
            let reassigned = false;
            if (!currentSelected || !tabsData[currentSelected]) {
                const candidate = tabOrder.find(id => id !== activeTabId && tabsData[id]);
                multiPaneTabs.pane2 = candidate || activeTabId || tabOrder[0];
                reassigned = true;
            }

            const allTids = [...tabOrder];
            if (tabsData) {
                for (let tid in tabsData) {
                    if (!allTids.includes(tid)) allTids.push(tid);
                }
            }

            const desiredOptions = [];
            allTids.forEach(tid => {
                if (!tabsData[tid]) return;
                const isRemoteActive = remoteTabActivity.has(tid) && !isTabCurrentlyViewedLocally(tid);
                const prefix = isRemoteActive ? '✍️ ' : (tabsData[tid].is_secret ? '🔒 ' : '');
                desiredOptions.push({ value: tid, label: prefix + tabsData[tid].name });
            });

            // Only rebuild <option> elements when list/labels actually changed (never break open native pickers)
            const sig = desiredOptions.map(o => `${o.value}:${o.label}`).join('|');
            if (multiPane2Select.dataset.optionsSig !== sig) {
                multiPane2Select.dataset.optionsSig = sig;
                multiPane2Select.innerHTML = '';
                desiredOptions.forEach(o => {
                    const opt = document.createElement('option');
                    opt.value = o.value;
                    opt.textContent = o.label;
                    multiPane2Select.appendChild(opt);
                });
            }
            if (multiPaneTabs.pane2 && multiPane2Select.value !== multiPaneTabs.pane2) {
                multiPane2Select.value = multiPaneTabs.pane2;
            }

            if (reassigned && multiNoteMode === 2 && multiPaneTabs.pane2) {
                loadMultiPaneContent(2);
            }
        }
        if (multiPane1Title) {
            multiPane1Title.innerText = `Pane 1: ${tabsData[activeTabId] ? tabsData[activeTabId].name : 'Note'}`;
        }
    }

    function loadMultiPaneContent(paneNum = 2, animate = false) {
        queueMicrotask(qpRefreshHistoryButtons);
        const tid = multiPaneTabs.pane2;
        if (!tid || !tabsData[tid] || !multiPane2Editor) return;
        if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();

        const tab = tabsData[tid];
        const isDraw = tab.name && tab.name.endsWith('.draw');
        if (tab.is_secret && !tab.secret_pass) {
            multiPane2Editor.value = "🔒 This tab is protected with a password.\n\nUnlock it in the primary tab to view/edit content here.";
            multiPane2Editor.readOnly = true;
            multiPane2Editor.dataset.isPlaceholder = 'true';
        } else if (isDraw) {
            multiPane2Editor.value = "🎨 Whiteboard tab (.draw) — Open in Pane 1 to draw on the interactive canvas.";
            multiPane2Editor.readOnly = true;
            multiPane2Editor.dataset.isPlaceholder = 'true';
        } else {
            multiPane2Editor.value = tab.content || '';
            multiPane2Editor.readOnly = isReadOnly;
            delete multiPane2Editor.dataset.isPlaceholder;
            if (animate && tab.content) {
                triggerCipherGlitchAnimationPane2(tab.content);
            }
        }

        if (multiPanePreviews.pane2 && multiPane2Preview) {
            updateMultiPanePreview(2);
        }
    }

    function updateMultiPanePreview(paneNum = 2) {
        if (!multiPane2Preview || !multiPane2Editor) return;

        const tid = multiPaneTabs.pane2;
        const tab = tid ? tabsData[tid] : null;
        if (tab && tab.is_secret && !tab.secret_pass) {
            multiPane2Preview.innerText = "🔒 This tab is protected with a password.\n\nUnlock it in the primary tab to view/edit content here.";
            return;
        }
        if (tab && tab.name && tab.name.endsWith('.draw')) {
            if (tab.content && tab.content.startsWith('data:image/')) {
                multiPane2Preview.innerHTML = `<div style="display:flex;justify-content:center;align-items:center;padding:16px;"><img src="${escapeHtml(tab.content)}" alt="Whiteboard Preview" style="max-width:100%;border-radius:8px;border:1px solid rgba(var(--primary-rgb),0.25);"></div>`;
            } else {
                multiPane2Preview.innerText = "🎨 Blank Whiteboard (.draw)";
            }
            return;
        }

        let raw = (glitchIntervalPane2 ? currentGlitchOriginalPane2 : multiPane2Editor.value) || '';
        if (typeof marked !== 'undefined') {
            try {
                // Fix: pass callback function to replaceOutsideCodeBlocks, run BEFORE poll injection, fail closed if DOMPurify missing
                let processed = replaceOutsideCodeBlocks(raw, (segment) => {
                    return segment.replace(/==(\S(?:[^=\n\r]*?\S)?)==/g, '<mark class="hl-yellow">$1</mark>');
                });
                processed = processPollMarkup(processed, tid);
                const parsedHtml = (typeof marked.parse === 'function') ? marked.parse(processed) : marked(processed);
                multiPane2Preview.innerHTML = sanitizeRenderedMarkdown(parsedHtml, raw) || '<p style="color: var(--text-muted); font-style: italic;">(Empty note)</p>';
                renderMermaidAndKatex(multiPane2Preview);
                wirePollListeners(multiPane2Preview);
            } catch(e) {
                multiPane2Preview.innerText = raw;
            }
        } else {
            multiPane2Preview.innerText = raw;
        }
    }

    function toggleMultiPanePreview(paneNum = 2) {
        if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
        multiPanePreviews.pane2 = !multiPanePreviews.pane2;
        const isPrev = multiPanePreviews.pane2;
        lastFocusedPane = 2;

        if (multiPane2MdBtn) {
            multiPane2MdBtn.innerHTML = isPrev ? '<span>✏️ Edit</span>' : '<span>👁️ Preview</span>';
            multiPane2MdBtn.classList.toggle('active', isPrev);
        }
        if (multiPane2Editor && multiPane2Preview) {
            if (isPrev) {
                multiPane2Editor.style.display = 'none';
                multiPane2Preview.classList.remove('hidden');
                updateMultiPanePreview(2);
            } else {
                multiPane2Editor.style.display = 'block';
                multiPane2Preview.classList.add('hidden');
                multiPane2Editor.focus();
            }
        }
    }

    function selectTabInMultiPane(paneNum = 2, tid) {
        if (!tid || !tabsData[tid]) return;
        clearTabRemoteActivity(tid);
        multiPaneTabs.pane2 = tid;
        updateMultiPaneSelectors();
        loadMultiPaneContent(2, true);
        updateAllVisiblePeerCursors();
        syncMyCursor();
        if (isLaserActive) {
            laserTrail = [];
            broadcastLaser(true);
        }
    }

    function onMultiPaneInput(paneNum = 2) {
        const tid = multiPaneTabs.pane2;
        if (!tid || !tabsData[tid] || !multiPane2Editor) return;
        if (isReadOnly || isBurnMode || isDuressUnlocked) return;
        if (multiPane2Editor.readOnly || multiPane2Editor.dataset.isPlaceholder === 'true') return;
        if (tabsData[tid].is_secret && !tabsData[tid].secret_pass) return;
        if (tabsData[tid].name && tabsData[tid].name.endsWith('.draw')) return;

        lastFocusedPane = 2;
        if (!dirtyTabIds.has(tid)) {
            editBaseTabs[tid] = tabsData[tid].content || '';
        }
        tabsData[tid].content = multiPane2Editor.value;
        tabsContentDirty = true;
        dirtyTabIds.add(tid);

        if (activeTabId === tid && editor) {
            if (glitchInterval) stopCipherGlitchAnimation();
            if (editor.value !== multiPane2Editor.value) {
                editor.value = multiPane2Editor.value;
                updatePreview();
            }
        }

        broadcastLocalSync({
            type: 'tab_content',
            tid: tid,
            content: multiPane2Editor.value,
            senderId: myDeviceId
        });

        isTyping = true;
        typingTabId = tid;
        clearTimeout(typingResetTimeout);
        typingResetTimeout = setTimeout(() => { isTyping = false; typingTabId = null; }, 500);

        updateHUD(multiPane2Editor);
        recordKeystrokeForWpm();
        scheduleWorkspaceSave();
        syncMyCursor();

        if (multiPanePreviews.pane2) {
            updateMultiPanePreview(2);
        }
    }

    // Connect Multi-Note UI Buttons
    if (multiNote2Btn) {
        multiNote2Btn.addEventListener('click', () => {
            const nextMode = multiNoteMode === 2 ? 1 : 2;
            setMultiNoteLayout(nextMode);
            showToast(nextMode === 1 ? "Single Note View" : "2 Notes Side-by-Side", 'info');
        });
    }

    if (multiPane1SingleBtn) {
        multiPane1SingleBtn.addEventListener('click', () => setMultiNoteLayout(1));
    }

    if (multiPane2CloseBtn) {
        multiPane2CloseBtn.addEventListener('click', () => setMultiNoteLayout(1));
    }

    if (multiPane2Select) {
        multiPane2Select.addEventListener('change', (e) => selectTabInMultiPane(2, e.target.value));
    }

    if (multiPane2MdBtn) {
        multiPane2MdBtn.addEventListener('click', () => toggleMultiPanePreview(2));
    }

    if (multiPane2Editor) {
        ['mousedown', 'touchstart', 'beforeinput', 'paste', 'drop', 'keydown'].forEach(evt => {
            multiPane2Editor.addEventListener(evt, () => {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
            });
        });
        multiPane2Editor.addEventListener('focus', () => {
            lastFocusedPane = 2;
            qpRefreshHistoryButtons();
            updateHUD(multiPane2Editor);
        });
        multiPane2Editor.addEventListener('input', e => { qpRecordEditorHistory(2, e); onMultiPaneInput(2); });
        multiPane2Editor.addEventListener('keydown', (e) => {
            if (isReadOnly || isBurnMode || isDuressUnlocked || multiPane2Editor.readOnly) return;
            // Support Cmd/Ctrl+B (Bold) & Cmd/Ctrl+I (Italic) in Pane 2
            if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
                const k = e.key.toLowerCase();
                if (k === 'b' || k === 'i') {
                    e.preventDefault();
                    if (typeof applyTextFormat === 'function') {
                        applyTextFormat(k === 'b' ? 'bold' : 'italic', multiPane2Editor);
                    }
                    return;
                }
            }
            if (e.key === 'Tab') {
                e.preventDefault();
                if (typeof handleTextareaTabIndent === 'function') {
                    handleTextareaTabIndent(multiPane2Editor, e.shiftKey);
                    onMultiPaneInput(2);
                }
            }
        });
        multiPane2Editor.addEventListener('paste', (e) => {
            if (isReadOnly || isBurnMode || isDuressUnlocked || multiPane2Editor.readOnly) return;
            const items = (e.clipboardData || window.clipboardData)?.items;
            if (items) {
                for (let i = 0; i < items.length; i++) {
                    if (items[i].type && items[i].type.indexOf('image') !== -1) {
                        const file = items[i].getAsFile();
                        if (file) {
                            e.preventDefault();
                            handleImageFile(file, multiPane2Editor);
                            return;
                        }
                    }
                }
            }
        });
        multiPane2Editor.addEventListener('drop', (e) => {
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                const imgFiles = Array.from(e.dataTransfer.files).filter(f => f.type && f.type.startsWith('image/'));
                if (imgFiles.length === e.dataTransfer.files.length) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!isReadOnly && !isBurnMode && !isDuressUnlocked && !multiPane2Editor.readOnly) {
                        imgFiles.forEach(f => handleImageFile(f, multiPane2Editor));
                    }
                }
            }
        });
        multiPane2Editor.addEventListener('keyup', () => {
            if (!isBurnMode) syncMyCursor();
        });
        multiPane2Editor.addEventListener('click', () => {
            lastFocusedPane = 2;
            if (!isBurnMode) syncMyCursor();
        });
        multiPane2Editor.addEventListener('touchend', () => {
            if (!isBurnMode) setTimeout(() => syncMyCursor(), 30);
        }, { passive: true });
        multiPane2Editor.addEventListener('scroll', () => {
            updateAllVisiblePeerCursors();
        });
    }

    let lastLockedTabIdShowing = null;

    function checkLockedTabUI(tid) {
        if (tabsData[tid]?.is_secret) qpEditorHistory.delete(tid);
        queueMicrotask(qpRefreshHistoryButtons);
        if (!tid) tid = activeTabId;
        const tab = tabsData[tid];
        const isLocked = !!(tab && tab.is_secret && !tab.secret_pass);
        const isActiveTab = tid === activeTabId;

        if (lockedTabOverlay) {
            if (isLocked) {
                if (glitchInterval) stopCipherGlitchAnimation();
                const wasAlreadyShowingForThisTab = !lockedTabOverlay.classList.contains('hidden') && (lastLockedTabIdShowing === tid);
                lockedTabOverlay.classList.remove('hidden');
                lastLockedTabIdShowing = tid;
                if (lockedTabTitle) lockedTabTitle.innerText = `🔒 ${tab.name || 'Protected Note'}`;

                // Only clear input and steal focus if opening for the first time or switching to a new tab
                if (!wasAlreadyShowingForThisTab) {
                    if (lockedTabPassInput) {
                        lockedTabPassInput.value = '';
                        setTimeout(() => lockedTabPassInput.focus(), 60);
                    }
                    if (lockedTabError) lockedTabError.classList.add('hidden');
                }

                if (isActiveTab && editor) {
                    editor.value = '';
                    editor.readOnly = true;
                }
                // Hide is not enough: remove the plaintext from the DOM too, so
                // the note is not still sitting in a display:none preview or
                // cursor mirror while the vault screen is up.
                if (isActiveTab && preview) {
                    preview.innerHTML = '';
                    preview.style.display = 'none';
                }
                if (isActiveTab && editorMirror) {
                    editorMirror.textContent = '';
                    editorMirror.style.display = 'none';
                }
                if (isActiveTab && canvasContainer) {
                    canvasContainer.classList.add('hidden');
                    if (whiteboardCanvas && wbCtx) {
                        wbCtx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
                    }
                    wbHistory = [];
                }
                // The privacy inspector renders decrypted plaintext outside the
                // editor. Close and clear it whenever the active tab locks.
                if (isActiveTab && privacyInspectorModal && !privacyInspectorModal.classList.contains('hidden')) {
                    privacyInspectorModal.classList.add('hidden');
                }
                if (isActiveTab && inspectorPlaintextView) {
                    inspectorPlaintextView.innerText = '';
                }
            } else {
                lastLockedTabIdShowing = null;
                lockedTabOverlay.classList.add('hidden');
                if (editor) {
                    editor.readOnly = isReadOnly;
                }
                if (typeof updateViewVisibility === 'function') {
                    updateViewVisibility();
                }
            }
        }
        updateVisibleNoteSizes();
    }

    // A locked note must always keep its sealed body. If the in-memory copy was
    // lost, read the last one from this session or from the cloud. Never rebuild
    // it from the password: the password cannot recover a body it never saw.
    async function recoverSecretTabBlob(tid) {
        if (!tid) return '';
        const wire = lastWireCiphertext[tid];
        if (looksLikeSecretBody(wire)) return wire;
        if (!db || !currentToken || !liveDocId) return '';
        try {
            const snap = await db.collection('workspaces').doc(liveDocId).get();
            const remoteTabs = snap.exists ? ((snap.data() || {}).tabs || {}) : {};
            const remoteTab = remoteTabs[tid];
            const body = remoteTab && typeof remoteTab.content === 'string' ? remoteTab.content : '';
            if (looksLikeSecretBody(body)) {
                const tab = tabsData[tid];
                if (tab) {
                    tab.encrypted_blob = body;
                    tab.lock_epoch = Math.max(
                        Number(tab.lock_epoch) || 0,
                        Number(remoteTab.lock_epoch) || 0,
                        Number(lastLockManifest[tid]) || 0
                    );
                }
                return body;
            }
        } catch (e) {}
        return '';
    }

    async function unlockSecretTab(pass) {
        if (!activeTabId || !tabsData[activeTabId]) return false;
        const tab = tabsData[activeTabId];
        if (!tab.is_secret || !pass) return false;

        const trimmedPass = pass.trim();

        // Check covert Duress PIN
        if (verifyDuressPin(trimmedPass)) {
            if (multiNoteMode > 1) setMultiNoteLayout(1);
            if (multiPane2Editor) multiPane2Editor.value = '';
            if (multiPane2Preview) multiPane2Preview.innerHTML = '';
            enterDuressMode();
            checkLockedTabUI('main');
            return true;
        }

        // Keep the sealed body when this note unlocks. A missing body is what
        // produces "encrypted vault payload is missing" after a re-lock, so try
        // the last wire copy and then the cloud before giving up.
        let ciphertext = looksLikeSecretBody(tab.encrypted_blob) ? tab.encrypted_blob : '';
        if (!ciphertext && isSecretEnvelope(tab.content)) ciphertext = tab.content;
        if (!ciphertext) ciphertext = await recoverSecretTabBlob(activeTabId);

        if (ciphertext) {
            let decRes;
            if (ciphertext.startsWith(SECRET_ENVELOPE_V2_PREFIX) && QP) {
                // Derive with the iteration count recorded in this specific envelope
                // and cache the keys, so later saves stay synchronous.
                const inner = await QP.openPass(ciphertext.slice(SECRET_ENVELOPE_V2_PREFIX.length), trimmedPass);
                let text = inner;
                if (typeof text === 'string' && text.startsWith(SECRET_ENVELOPE_PREFIX)) text = text.slice(SECRET_ENVELOPE_PREFIX.length);
                decRes = { ok: inner !== null, text: text || '' };
            } else {
                decRes = decryptSecretTabContent(ciphertext, trimmedPass);
                if (!decRes.ok && decRes.needKey && QP) {
                    // Legacy outer layer around a QPSEC2 envelope: the synchronous
                    // path had no cached key, so derive it now and retry.
                    const inner = await QP.openPass(decRes.envelope, trimmedPass);
                    let text = inner;
                    if (typeof text === 'string' && text.startsWith(SECRET_ENVELOPE_PREFIX)) text = text.slice(SECRET_ENVELOPE_PREFIX.length);
                    decRes = { ok: inner !== null, text: text || '' };
                }
            }
            if (decRes.ok) {
                await warmSecretTabPass(trimmedPass);
                tab.content = decRes.text;
                tab.secret_pass = trimmedPass;
                tab.encrypted_blob = ciphertext;
                // The password holds for the current lock. Record that epoch so a
                // later snapshot of the same lock cannot close the note again.
                tab.lock_epoch = Math.max(
                    Number(tab.lock_epoch) || 0,
                    Number(lastLockManifest[activeTabId]) || 0
                );
                lastSyncedServerTabs[activeTabId] = { content: decRes.text };
                checkLockedTabUI(activeTabId);
                const isDraw = tab.name && tab.name.endsWith('.draw');
                if (isDraw) {
                    if (canvasContainer) canvasContainer.classList.remove('hidden');
                    loadWhiteboardFromTab(decRes.text);
                } else if (editor) {
                    editor.value = decRes.text;
                    editor.readOnly = isReadOnly;
                    if (decRes.text) triggerCipherGlitchAnimation(decRes.text);
                    editor.focus();
                }
                if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId) {
                    loadMultiPaneContent(2, true);
                }
                updateViewVisibility();
                updatePreview();
                updateHUD();
                showToast("Note unlocked successfully!", 'success');
                return true;
            }

            // Incorrect password
            if (lockedTabError) lockedTabError.classList.remove('hidden');
            if (lockedTabPassInput) {
                lockedTabPassInput.classList.add('shake');
                setTimeout(() => lockedTabPassInput.classList.remove('shake'), 400);
                lockedTabPassInput.select();
            }
            showToast("Incorrect password.", 'error');
            return false;
        } else {
            // Legacy empty unencrypted secret tab (no ciphertext exists yet)
            if (lockedTabError) lockedTabError.classList.remove('hidden');
            showToast("Cannot verify password: encrypted vault payload is missing.", 'error');
            return false;
        }
    }

    if (lockedTabUnlockBtn) {
        lockedTabUnlockBtn.addEventListener('click', () => {
            if (lockedTabPassInput) unlockSecretTab(lockedTabPassInput.value);
        });
    }
    if (lockedTabPassInput) {
        lockedTabPassInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                unlockSecretTab(lockedTabPassInput.value);
            }
        });
    }

    async function switchTab(tid, skipSave = false) {
        queueMicrotask(qpRefreshHistoryButtons);
        if (!tabsData[tid]) return;
        if (notesHomeOpen) setNotesHome(false);
        if (glitchInterval) stopCipherGlitchAnimation();
        if (typeof closeSlashPopup === 'function') closeSlashPopup();
        if (typeof floatingFormatBar !== 'undefined' && floatingFormatBar) floatingFormatBar.classList.add('hidden');
        if (typeof closeHighlightPalette === 'function') closeHighlightPalette();

        if (activeTabId !== tid && activeTabId && tabsData[activeTabId]) {
            const prevTab = tabsData[activeTabId];
            if (prevTab.name && prevTab.name.endsWith('.draw')) {
                if (!isReadOnly && !isBurnMode && !isDuressUnlocked && (!prevTab.is_secret || prevTab.secret_pass)) {
                    if (whiteboardCanvas && whiteboardCanvas.width > 0 && whiteboardCanvas.height > 0 && !wbIsLoading) {
                        if (strokeBatch.length) broadcastStrokes(false);
                        let canvasData = whiteboardCanvas.toDataURL('image/webp', 0.85);
                        if (!canvasData || !canvasData.startsWith('data:image/webp')) canvasData = whiteboardCanvas.toDataURL('image/png');
                        if (prevTab.content !== canvasData) {
                            prevTab.content = canvasData;
                            prevTab.updated_at = Date.now();
                            dirtyTabIds.add(activeTabId);
                            tabsContentDirty = true;
                        }
                    }
                }
            } else if (editor && !isReadOnly && !isBurnMode && !isDuressUnlocked) {
                if (!prevTab.is_secret || prevTab.secret_pass) {
                    if (prevTab.content !== editor.value) {
                        prevTab.content = editor.value;
                        prevTab.updated_at = Date.now();
                        dirtyTabIds.add(activeTabId);
                        tabsContentDirty = true;
                    }
                }
            }
        }
        
        activeTabId = tid;
        lastFocusedPane = 1;
        syncNotesHomeNav();
        clearTabRemoteActivity(tid);
        laserTrail = [];
        if (currentToken && !isReadOnly) {
            safeStorageSet('quickpad_active_tab_' + currentToken, tid);
        }
        const isDrawTab = !!(tabsData[tid] && tabsData[tid].name && tabsData[tid].name.endsWith('.draw'));

        // Tear down active Code Runner sandbox & update badge on tab switch
        if (typeof codeRunnerDrawer !== 'undefined' && codeRunnerDrawer && !codeRunnerDrawer.classList.contains('hidden')) {
            if (typeof teardownCodeSandboxes === 'function') teardownCodeSandboxes();
            if (typeof updateCodeRunnerBadge === 'function') updateCodeRunnerBadge();
        }

        // Check if destination tab is locked and user does NOT have the password
        if (tabsData[tid].is_secret && !tabsData[tid].secret_pass) {
            checkLockedTabUI(tid);
            updateMultiPaneSelectors();
            updatePreview();
            updateHUD();
            isTyping = false;
            updateAllVisiblePeerCursors();
            syncMyCursor();
            if (!skipSave) saveWorkspace();
            return;
        }

        checkLockedTabUI(tid);

        if (isDrawTab) {
            if (editor) {
                editor.value = '';
                editor.readOnly = true;
            }
            if (canvasContainer) canvasContainer.classList.remove('hidden');
            loadWhiteboardFromTab(tabsData[tid].content);
            initStrokesListener();
        } else {
            if (canvasContainer) canvasContainer.classList.add('hidden');
            if (strokesUnsubscribe) {
                try { strokesUnsubscribe(); } catch(e) {}
                strokesUnsubscribe = null;
            }
            if (editor) {
                editor.value = tabsData[tid] ? tabsData[tid].content : '';
                editor.readOnly = isReadOnly;
            }
            if (tabsData[tid] && tabsData[tid].content) {
                triggerCipherGlitchAnimation(tabsData[tid].content);
            }
        }

        updateViewVisibility();
        updateMultiPaneSelectors();
        isTyping = false;
        updateHUD();
        updateAllVisiblePeerCursors();
        syncMyCursor();
        if (isLaserActive) {
            laserTrail = [];
            broadcastLaser(true);
        }
        if (editor && !isDrawTab && !isMarkdown && !editor.readOnly) editor.focus();
        if (isFocusMode) scheduleFocusDimmingUpdate();
        if (privacyInspectorModal && !privacyInspectorModal.classList.contains('hidden')) updatePrivacyInspector();
        if (!skipSave) saveWorkspace();
    }

    async function createNewNoteTab() {
        if (isReadOnly || isBurnMode || isDuressUnlocked) {
            showToast("Cannot create notes in Read-Only mode.", 'error');
            return false;
        }
        const dialog = document.getElementById('note-mode-dialog');
        if (!dialog || dialog.open || changingWorkspace || !window.crypto?.getRandomValues) return false;
        const nameBox = document.getElementById('note-mode-name');
        const template = document.getElementById('note-template');
        template.value = '';
        template.disabled = false;
        const updateTemplate = () => {
            template.disabled = /\.draw$/i.test(nameBox.value.trim());
            if (template.disabled) template.value = '';
        };
        nameBox.addEventListener('input', updateTemplate);
        const sameModeButton = document.getElementById(isPrivateWorkspace() ? 'note-mode-private' : 'note-mode-sync');
        document.getElementById('note-mode-private').classList.toggle('primary-action', isPrivateWorkspace());
        document.getElementById('note-mode-sync').classList.toggle('primary-action', !isPrivateWorkspace());
        document.getElementById('note-mode-location').textContent = isPrivateWorkspace()
            ? 'Syncing opens a separate encrypted workspace for this note. Other notes stay private.'
            : 'Choosing device-only opens a separate private workspace. It will not sync with this shared workspace.';
        nameBox.value = makeUniqueTabName(`tab-${Object.keys(tabsData).length + 1}.txt`);
        // Enter accepts the current workspace mode, never the opposite
        // privacy choice. The explicit buttons can override that default.
        const onEnter = (e) => {
            if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault(); sameModeButton.click();
            }
        };
        nameBox.addEventListener('keydown', onEnter);
        dialog.returnValue = '';
        const choice = await new Promise(resolve => {
            dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
            dialog.showModal();
            nameBox.focus();
            nameBox.select();
        });
        nameBox.removeEventListener('keydown', onEnter);
        nameBox.removeEventListener('input', updateTemplate);
        updateTemplate();
        const content = templateText(template.value);
        const name = nameBox.value.trim();
        if (!name || !['private', 'synced'].includes(choice) || !canRestoreBackup(currentToken)) return false;
        const privateMode = choice === 'private';
        if (privateMode !== isPrivateWorkspace()) {
            changingWorkspace = true;
            try {
                if (!await flushCurrentNote()) return false;
                const hash = stageWorkspaceSnapshot({ main: {
                    name, content, is_encrypted: false, updated_at: Date.now()
                } }, privateMode, ['main'], true);
                await navigateToWorkspace(hash, true);
                return true;
            } catch (error) {
                showToast(error.message, 'error', 8000);
                return false;
            } finally { changingWorkspace = false; }
        }
        const notebook = notesHomeOpen && libraryView.startsWith('/') ? notebookTree(collectNoteLabels()).get(libraryView) : '';
        if (notesHomeOpen) {
            notesHomeSearch.value = '';
            notesHomeLabelFilter = '';
            if (!notebook && libraryView !== 'recent') libraryView = 'all';
        }
        setNotesHome(false);
        const tid = generateToken();
        const uniqueName = makeUniqueTabName(name);
        tabsData[tid] = { name: uniqueName, content, is_encrypted: false, pinned: false, color: '', labels: notebook ? [notebook] : [], updated_at: Date.now() };
        ensureTabOrder();
        if (!tabOrder.includes(tid)) tabOrder.push(tid);
        tabsContentDirty = true;
        dirtyTabIds.add(tid);
        isTabOrderDirty = true;
        await switchTab(tid, true);
        updateMultiPaneSelectors();
        broadcastLocalSync({
            type: 'tabs_structure',
            tabs: tabsData,
            tab_order: tabOrder,
            senderId: myDeviceId
        });
        saveWorkspace();
        showToast(`Created note "${uniqueName}"`, 'success');
        return true;
    }

    async function deleteTabFromDB(tid) {
        if (isReadOnly || isBurnMode || isDuressUnlocked || !db || !currentToken || !liveDocId) return;
        try {
            const payload = {
                last_writer: myDeviceId,
                updated_at: Date.now()
            };
            payload[`tabs.${tid}`] = firebase.firestore.FieldValue.delete();
            await liveWriter().update(payload);
        } catch(e) {}
    }

    // --- Workspace Persistence & Recents Tracker ---
    let recentWorkspaceCache = [];
    let recentLinksUnavailable = false;
    let recentWorkspacesLoadPromise = null;

    async function loadRecentWorkspaces() {
        const run = (async () => {
            let raw = [];
            try { raw = JSON.parse(safeStorageGet('quickpad_recents', '[]')); } catch (e) { raw = []; }
            if (!Array.isArray(raw)) raw = [];
            const loaded = [];
            let failedOpenCount = 0;
            for (const entry of raw.slice(0, 20)) {
                let hash = entry && typeof entry.hash === 'string' ? entry.hash : '';
                let sealed = entry && typeof entry.enc === 'string' ? entry.enc : '';
                if (hash) {
                    sealed = await sealLocalString(hash) || '';
                    if (!sealed) failedOpenCount++;
                }
                if (!hash && sealed) {
                    hash = await openLocalString(sealed) || '';
                    if (!hash) failedOpenCount++;
                }
                if (!hash) continue;
                loaded.push({
                    hash,
                    token: String(hash).split('_')[0],
                    enc: sealed,
                    updated: Number(entry.updated) || Date.now()
                });
            }
            if (isBurnMode || isDuressUnlocked) return;
            // Merge with any entries added concurrently while loadRecentWorkspaces was awaiting IndexedDB.
            const merged = [];
            const seenHashes = new Set();
            for (const item of [...recentWorkspaceCache, ...loaded]) {
                if (!item || !item.hash || seenHashes.has(item.hash)) continue;
                seenHashes.add(item.hash);
                merged.push(item);
            }
            recentWorkspaceCache = merged.slice(0, 10);
            // A temporary vault failure must not drop even one saved link.
            recentLinksUnavailable = failedOpenCount > 0;
            if (!recentLinksUnavailable) {
                const stored = recentWorkspaceCache
                    .filter(e => e.enc)
                    .map(e => ({ enc: e.enc, token: e.token, updated: e.updated }));
                safeStorageSet('quickpad_recents', JSON.stringify(stored));
            }
        })();
        recentWorkspacesLoadPromise = run;
        return run;
    }

    async function updateRecentWorkspaces(hash) {
        if (!hash || isBurnMode || isReadOnly || isDuressUnlocked) return;
        try {
            if (recentWorkspacesLoadPromise) {
                try { await recentWorkspacesLoadPromise; } catch (e) {}
            }
            const sealed = await sealLocalString(hash) || '';
            if (isBurnMode || isDuressUnlocked) return;
            const token = String(hash).split('_')[0];
            // Store no title at all: a note name or first line is metadata.
            recentWorkspaceCache = recentWorkspaceCache
                .filter(r => r && r.hash && r.hash !== hash)
                .map(r => ({ hash: r.hash, token: r.token, enc: r.enc, updated: r.updated || Date.now() }));
            recentWorkspaceCache.unshift({ hash, token, enc: sealed, updated: Date.now() });
            recentWorkspaceCache = recentWorkspaceCache.slice(0, 10);
            if (!sealed || recentLinksUnavailable) return;
            const stored = recentWorkspaceCache
                .filter(e => e.enc)
                .map(e => ({ enc: e.enc, token: e.token, updated: e.updated }));
            safeStorageSet('quickpad_recents', JSON.stringify(stored));
        } catch(e) {}
    }

    function getRecentWorkspaces() {
        return recentWorkspaceCache.slice();
    }

    function recentLabel(entry) {
        const when = entry && entry.updated
            ? new Date(entry.updated).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
            : 'saved earlier';
        const id = String((entry && entry.hash) || '').split('_')[0].slice(0, 6);
        return id ? `${when} · ${id}` : when;
    }

    // --- Workspace Save & Encryption (Serialized Queue + Fail-Closed E2EE) ---
    let isSavingWorkspace = false;
    // Firestore acknowledgements can stay pending indefinitely while the
    // backend is unreachable. Bound the wait so one lost write cannot freeze
    // the save queue and leave the sync badge on "Syncing..." forever.
    const CLOUD_WRITE_TIMEOUT_MS = 10000;
    const MAX_WORKSPACE_BYTES = 800000;
    const WORKSPACE_WARN_BYTES = 650000;
    const FIRESTORE_DOC_LIMIT = 1024 * 1024;

    function estimateWorkspaceStorage(tabs) {
        const measured = {};
        const rows = [];
        let adjustment = 0;
        for (const [id, tab] of Object.entries(tabs)) {
            if (!tab) continue;
            const locked = tab.is_secret && !tab.secret_pass;
            const content = String(locked ? tab.encrypted_blob || '' : tab.content || '');
            const bodyBytes = new Blob([content]).size;
            // Leave headroom for envelopes, serialized fields and encrypted metadata.
            const fields = { name: tab.name, content, is_secret: !!tab.is_secret, lock_epoch: tab.lock_epoch || 0 };
            const extra = (locked ? 0 : Math.ceil(bodyBytes / 3)) + 384 +
                Math.ceil(new Blob([JSON.stringify(normalizeNoteMeta(tab))]).size * 4 / 3);
            measured[id] = fields;
            adjustment += extra;
            rows.push({ id, title: noteDisplayTitle(tab), bytes: new Blob([JSON.stringify(fields)]).size + extra });
        }
        const total = new Blob([JSON.stringify({ tabs: measured, polls: workspacePolls, dms: globalDms })]).size + adjustment;
        return { measured, rows: rows.sort((a,b) => b.bytes - a.bytes), total };
    }

    const sizeDialog = document.getElementById('workspace-size-dialog');
    const sizeWarning = document.getElementById('workspace-size-warning');
    const sizeMenu = document.getElementById('workspace-size-open');
    const sizeStatus = document.getElementById('workspace-size-status');
    const sizeLink = document.getElementById('workspace-size-link');
    const sizeClose = document.getElementById('workspace-size-close');
    const sizeRows = document.getElementById('workspace-size-rows');
    let sizeMoveBusy = false;
    let sizeRenderedRows = '';
    const sizeKiB = bytes => (bytes / 1024).toLocaleString(undefined, {maximumFractionDigits:1}) + ' KiB';
    const sizePrivate = () => typeof isPrivateWorkspace === 'function' && isPrivateWorkspace();

    function renderWorkspaceStorage(estimate) {
        if (sizeWarning) {
            sizeWarning.hidden = sizePrivate() || isReadOnly || isBurnMode || isDuressUnlocked || !liveDocId || estimate.total < WORKSPACE_WARN_BYTES;
            sizeWarning.textContent = estimate.total >= MAX_WORKSPACE_BYTES
                ? 'Workspace size: sync paused. Review storage' : 'Workspace nearing sync limit. Review storage';
        }
        if (!sizeDialog?.open) return;
        document.getElementById('workspace-size-summary').textContent = sizePrivate()
            ? 'This workspace stays on this device. Estimated size if synced: ' + sizeKiB(estimate.total) + '. Cloud splitting is off.'
            : sizeKiB(estimate.total) + ' estimated for sync. ' +
              sizeKiB(Math.max(0, MAX_WORKSPACE_BYTES - estimate.total)) +
              ' remaining in Quick-Pad’s safe budget of ' + sizeKiB(MAX_WORKSPACE_BYTES) +
              ' (Firestore limit: ' + sizeKiB(FIRESTORE_DOC_LIMIT) + '). Estimate includes note encryption and shared metadata overhead.';
        const rowSignature = JSON.stringify(estimate.rows.map(row =>
            [row.id, row.title, row.bytes, sizeMoveBusy || !allowNoteSplit(row.id)]));
        if (rowSignature === sizeRenderedRows) return;
        sizeRenderedRows = rowSignature;
        sizeRows.replaceChildren();
        for (const row of estimate.rows) {
            const item = document.createElement('li');
            const label = document.createElement('span');
            label.textContent = row.title + ' · ' + sizeKiB(row.bytes);
            const split = document.createElement('button');
            split.className = 'btn';
            split.type = 'button';
            split.textContent = 'Split to encrypted workspace';
            split.disabled = sizeMoveBusy || !allowNoteSplit(row.id);
            split.addEventListener('click', () => splitWorkspaceNote(row.id));
            item.append(label, split);
            sizeRows.append(item);
        }
    }

    function allowNoteSplit(id) {
        const tab = tabsData[id];
        return Boolean(tab && !tab.is_secret && !noteBurnAt[id] && !countdownInterval && !timerMinutes &&
            !isReadOnly && !isBurnMode && !isDuressUnlocked && !sizePrivate() && liveDocId && db && QP &&
            hasLoadedInitialCloudSnapshot && navigator.onLine);
    }

    function openWorkspaceStorage() {
        if (isReadOnly || isBurnMode || isDuressUnlocked || !sizeDialog || sizeDialog.open) return;
        captureActiveEditorState();
        sizeDialog.showModal();
        sizeRenderedRows = '';
        renderWorkspaceStorage(estimateWorkspaceStorage(tabsData));
    }
    sizeMenu?.addEventListener('click', openWorkspaceStorage);
    sizeWarning?.addEventListener('click', openWorkspaceStorage);
    sizeDialog?.addEventListener('cancel', e => { if (sizeMoveBusy) e.preventDefault(); });
    sizeClose?.addEventListener('click', () => { if (!sizeMoveBusy) sizeDialog.close(); });
    document.getElementById('workspace-size-copy')?.addEventListener('click', () => {
        if (sizeLink.value) copyToClipboard(sizeLink.value, 'Private edit link copied.');
    });

    async function splitWorkspaceNote(id) {
        if (sizeMoveBusy || !allowNoteSplit(id)) return;
        captureActiveEditorState();
        const sourceToken = currentToken;
        const note = tabsData[id];
        const body = note.content || '';
        if (isEnvelopeContent(body) || looksLikeSecretBody(body)) return;
        sizeMoveBusy = true;
        sizeClose.disabled = true;
        sizeStatus.textContent = 'Saving encrypted copy. The original will not be removed.';
        renderWorkspaceStorage(estimateWorkspaceStorage(tabsData));
        try {
            const token = 'QP2' + generateToken();
            const [prefix, key] = token.split('_');
            const docId = deriveLiveDocId(prefix, key);
            const content = body ? QP.sealFast(body, key, 'vault|' + prefix) : '';
            const name = QP.sealTabName(note.name || 'note.txt', key, 'tabname|' + prefix);
            const meta = QP.sealFast(JSON.stringify(normalizeNoteMeta(note)), key, 'vault|' + prefix);
            if (!docId || !name || !meta || (body && !content)) throw new Error('Encryption unavailable');
            const payload = { is_encrypted: true, updated_at: Date.now(), tab_order: ['main'],
                tabs: { main: { name, content, meta, is_secret: false, lock_epoch: 0, unlock_epoch: 0 } } };
            if (new Blob([JSON.stringify(payload)]).size > MAX_WORKSPACE_BYTES) {
                sizeStatus.textContent = 'This note alone is too large for safe cloud sync. Download it or reduce its size; nothing was moved.';
                return;
            }
            if (currentToken !== sourceToken || tabsData[id] !== note || !allowNoteSplit(id)) return;
            const ref = db.collection('workspaces').doc(docId);
            await awaitCloudWrite(db.runTransaction(async tx => {
                const existing = await tx.get(ref);
                if (existing.exists) throw new Error('Destination already exists');
                authorizeEdit(tx,prefix,key);
                tx.set(ref, payload);
            }), CLOUD_WRITE_TIMEOUT_MS);
            const confirmed = await awaitCloudWrite(ref.get({source:'server'}), CLOUD_WRITE_TIMEOUT_MS);
            const saved = confirmed.data()?.tabs?.main;
            if (!confirmed.exists || saved?.name !== name || saved?.content !== content || saved?.meta !== meta) {
                throw new Error('Unable to confirm the copy');
            }
            sizeLink.value = getAppBaseUrl() + '#' + token;
            document.getElementById('workspace-size-open-copy').href = sizeLink.value;
            document.getElementById('workspace-size-result').hidden = false;
            sizeStatus.textContent = 'Encrypted copy confirmed. Save the edit link and open it to verify the note. Delete the original only when ready; both copies are independent and may differ if edits continued.';
        } catch (_) {
            sizeStatus.textContent = 'Could not confirm the encrypted copy. The original note was kept. Check your connection before trying again.';
        } finally {
            sizeMoveBusy = false;
            sizeClose.disabled = false;
            renderWorkspaceStorage(estimateWorkspaceStorage(tabsData));
        }
    }

    let hasWarnedOversize = false;
    let hasWarnedContentMergeFailure = false;
    let hasWarnedCloudTimeout = false;
    let cloudRetryTimer = null;
    let contentMergeRetryTimer = null;

    function awaitCloudWrite(promise, ms) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                const err = new Error('Cloud write timed out');
                err.code = 'qp/cloud-timeout';
                reject(err);
            }, ms);
            promise.then((value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            }, (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    // Copy the live editor, secondary pane and whiteboard into tabsData without
    // touching the network. Runs before the cloud-save concurrency guard so the
    // encrypted local snapshot always reflects the latest keystrokes.
    function captureActiveEditorState() {
        if (isReadOnly || isBurnMode || isDuressUnlocked) return;
        const activeTab = tabsData[activeTabId];
        if (!activeTab) return;

        const isDraw = activeTab.name && activeTab.name.endsWith('.draw');
        if (isDraw) {
            if ((!activeTab.is_secret || activeTab.secret_pass) && whiteboardCanvas && whiteboardCanvas.width > 0 && whiteboardCanvas.height > 0 && !wbIsLoading) {
                let canvasData = whiteboardCanvas.toDataURL('image/webp', 0.85);
                if (!canvasData || !canvasData.startsWith('data:image/webp')) canvasData = whiteboardCanvas.toDataURL('image/png');
                if (activeTab.content !== canvasData) {
                    activeTab.content = canvasData;
                    activeTab.updated_at = Date.now();
                    tabsContentDirty = true;
                    dirtyTabIds.add(activeTabId);
                }
            }
        } else if (!activeTab.is_secret || activeTab.secret_pass) {
            const currentEditorVal = glitchInterval ? currentGlitchOriginal : editor.value;
            if (activeTab.content !== currentEditorVal) {
                activeTab.content = currentEditorVal;
                activeTab.updated_at = Date.now();
                tabsContentDirty = true;
                dirtyTabIds.add(activeTabId);
            }
        }

        // Sync secondary multi-pane editor content if 2-note view is active
        if (multiNoteMode === 2 && multiPaneTabs.pane2 && multiPane2Editor && tabsData[multiPaneTabs.pane2]) {
            const p2Tab = tabsData[multiPaneTabs.pane2];
            const isP2Draw = p2Tab.name && p2Tab.name.endsWith('.draw');
            const isP2Locked = p2Tab.is_secret && !p2Tab.secret_pass;
            const isP2Placeholder = multiPane2Editor.dataset.isPlaceholder === 'true' || multiPane2Editor.readOnly;
            if (!isP2Draw && !isP2Locked && !isP2Placeholder) {
                const currentP2Val = glitchIntervalPane2 ? currentGlitchOriginalPane2 : multiPane2Editor.value;
                if (p2Tab.content !== currentP2Val) {
                    p2Tab.content = currentP2Val;
                    p2Tab.updated_at = Date.now();
                    tabsContentDirty = true;
                    dirtyTabIds.add(multiPaneTabs.pane2);
                }
            }
        }
    }
    // Read by boot-sw.js before a controllerchange reload: never discard typing.
    window.__qpCanAutoReload = function () {
        try {
            return isAppInitialized && !isBurnMode && !isDuressUnlocked && !isPanicActive &&
                !debounceTimeout && !saveMaxWaitTimer && !pendingSaveAfterCurrent && !changingWorkspace &&
                !isTabOrderDirty && !isPollsDirty && !noteBurnDirty &&
                !tabsContentDirty && dirtyTabIds.size === 0 && metadataDirtyTabIds.size === 0 && !isSavingWorkspace && !document.querySelector('.modal:not(.hidden), dialog[open]');
        } catch (e) { return false; }
    };
    let pendingSaveAfterCurrent = false;

    async function saveWorkspace() {
        if (debounceTimeout) { clearTimeout(debounceTimeout); debounceTimeout = null; }
        if (saveMaxWaitTimer) { clearTimeout(saveMaxWaitTimer); saveMaxWaitTimer = null; }
        if (isReadOnly || isBurnMode || isDuressUnlocked) return;
        if (!currentToken || !editor) return;

        if (!activeTabId || !tabsData[activeTabId]) {
            activeTabId = tabOrder[0] || Object.keys(tabsData)[0] || 'main';
            if (!tabsData[activeTabId]) {
                tabsData[activeTabId] = { name: 'main.txt', content: '', is_encrypted: false };
            }
        }

        // Local-first: capture the live buffers and write the encrypted cache
        // before waiting on Firestore. A pending cloud acknowledgement must
        // never block the next local snapshot.
        captureActiveEditorState();
        const saveToken = currentToken;
        const revision = saveUiRevision;
        if (tabsContentDirty || dirtyTabIds.size || metadataDirtyTabIds.size
            || isTabOrderDirty || isPollsDirty || timerMinutes || noteBurnDirty) cloudSaveCheckpoint = null;
        if (currentToken) {
            const fullHash = urlKey ? `${currentToken}_${urlKey}` : currentToken;
            persistActiveHash(fullHash);
            updateRecentWorkspaces(fullHash).catch(() => {});
            const savedHere = await persistTabsCache(saveToken);
            if (savedHere !== null && currentToken === saveToken && revision === saveUiRevision) {
                localSaveCheckpoint = { token: saveToken, revision, ok: savedHere };
                setSaveStatus(db && liveDocId ? (isCloudQuotaExceeded ? 'quota' : 'waiting') : 'local');
            }
        }

        // Normal links carry an edit key, so the live document path is known.
        // Bare-token legacy links keep local cache saves without hitting Firestore.
        if (!liveDocId) {
            if (!localSaveCheckpoint?.ok || localSaveCheckpoint.token !== saveToken || localSaveCheckpoint.revision !== revision) return;
            dirtyTabIds.clear();
            metadataDirtyTabIds.clear();
            tabsContentDirty = false;
            isTabOrderDirty = false;
            isPollsDirty = false;
            noteBurnDirty = false;
            lastSentBurnManifest = { ...noteBurnAt };
            return;
        }

        if (isSavingWorkspace) {
            pendingSaveAfterCurrent = true;
            return;
        }
        isSavingWorkspace = true;
        let cloudWriteTimedOut = false;

        try {
            const workspaceEstimate = estimateWorkspaceStorage(tabsData);
            let currentTabsJSON = JSON.stringify(workspaceEstimate.measured);
            const workspaceBytes = workspaceEstimate.total;
            renderWorkspaceStorage(workspaceEstimate);
            if (db && workspaceBytes > MAX_WORKSPACE_BYTES) {
                setSaveStatus('error');
                if (!hasWarnedOversize) {
                    hasWarnedOversize = true;
                    showToast(`Workspace is ~${Math.round(workspaceBytes / 1024)} KB encrypted, above the safe 800 KB cloud limit. Remove large images or split the note to resume sync.`, 'error', 9000);
                }
                return;
            }
            hasWarnedOversize = false;
            const needsTabsSave = tabsContentDirty || (currentTabsJSON !== lastSavedTabsJSON) || (dirtyTabIds.size > 0) || (metadataDirtyTabIds.size > 0) || isTabOrderDirty || noteBurnDirty;

            // Guard against overwriting cloud tabs before the initial Firestore snapshot arrives
            if (db && !hasLoadedInitialCloudSnapshot) {
                pendingCloudSaveAfterInit = true;
                setSaveStatus('waiting');
                return;
            }

            if (!needsTabsSave && !timerMinutes && !isPollsDirty && !noteBurnDirty) {
                // Nothing is pending locally. A concurrent merge can bump the
                // UI revision after the cloud acknowledged its write, so the
                // previous checkpoint no longer matches. When every local state
                // is clean and the initial snapshot has arrived, the cloud is
                // confirmed for the current revision: record it instead of
                // leaving the HUD on "Saved on this device".
                if (db && liveDocId && hasLoadedInitialCloudSnapshot && !cloudSaveUncertain) {
                    cloudSaveCheckpoint = { token: saveToken, revision: saveUiRevision };
                }
                setSaveStatus(isCloudQuotaExceeded ? 'quota' : 'settled');
                return;
            }

            // Fail CLOSED if encryption is expected and CryptoJS failed to load — NEVER upload plaintext to cloud!
            const hasAnySecretTab = Object.values(tabsData).some(t => t && t.is_secret && t.secret_pass);
            if ((vaultPassword || hasAnySecretTab) && (typeof CryptoJS === 'undefined' || !QP)) {
                setSaveStatus('error');
                showToast("Encryption engine unavailable — cloud sync paused to protect zero-knowledge privacy.", 'error');
                return;
            }

            const isPane2Active = (multiNoteMode === 2 && document.activeElement === multiPane2Editor);
            const activeEditorForCursor = isPane2Active ? multiPane2Editor : editor;
            const activeTabForCursor = (isPane2Active && multiPaneTabs.pane2) ? multiPaneTabs.pane2 : activeTabId;
            const currentPos = activeEditorForCursor ? activeEditorForCursor.selectionStart || 0 : 0;

            const isCurrentlyTyping = isTyping && (typingTabId === activeTabForCursor);
            const myCursorData = {
                pos: currentPos,
                name: myUsername,
                avatar: myAvatarUrl,
                tabId: activeTabForCursor,
                timestamp: Date.now(),
                pubKey: myPublicKeyJwk,
                deviceInstanceId: myDeviceInstanceId,
                tabInstanceId: myTabInstanceId,
                deviceSig: myDeviceSig,
                isMobile: isMobileDevice,
                typing: isCurrentlyTyping
            };
            if (latestFlare && (Date.now() - latestFlare.timestamp < 3500)) {
                myCursorData.flare = latestFlare;
            }
            if (isVoiceTransmitting) myCursorData.speaking = true;
            if (isLaserActive && localLaser.visible && localLaser.inBounds && localLaser.x !== null) {
                const laserTabId = localLaser.paneTabId || activeTabForCursor;
                const laserTabObj = tabsData[laserTabId];
                if (!laserTabObj || !laserTabObj.is_secret || laserTabObj.secret_pass) {
                    const hasValidNorm = typeof localLaser.nx === 'number' && typeof localLaser.ny === 'number';
                    myCursorData.laser = {
                        active: true,
                        x: hasValidNorm ? +localLaser.nx.toFixed(4) : +(localLaser.x / Math.max(1, laserCssWidth)).toFixed(4),
                        y: hasValidNorm ? +localLaser.ny.toFixed(4) : +(localLaser.y / Math.max(1, laserCssHeight)).toFixed(4),
                        normalized: true,
                        color: getPeerColor(myDeviceId).color,
                        name: myUsername || 'Collaborator',
                        tabId: laserTabId,
                        timestamp: Date.now()
                    };
                }
            }

            // A legacy workspace that is being moved to the live document must
            // write every tab, not only the tab that changed.
            let isInitialSave = !lastSavedTabsJSON || migratingLegacyWorkspace;
            const wasInitialSave = isInitialSave;
            // The first save uses the same content transaction as every other
            // save: it creates the document and merges all tabs in one commit.
            // There is no shell write and no whole-map overwrite fallback.
            if (isInitialSave) {
                isTabOrderDirty = true;
                tabsContentDirty = true;
                for (const firstTid in tabsData) dirtyTabIds.add(firstTid);
            }
            // A brand-new local tab normally has no remote base yet. On a true
            // first save, leave the base undefined so a concurrent first writer
            // is merged against the text the user actually started from.
            if (!wasInitialSave) {
                for (const baseTid in tabsData) {
                    const baseTab = tabsData[baseTid];
                    if (baseTab && lastRemoteTabs[baseTid] === undefined && (!baseTab.is_secret || baseTab.secret_pass)) {
                        lastRemoteTabs[baseTid] = baseTab.content || '';
                        lastRemoteWasOwnSave[baseTid] = true;
                    }
                }
            }
            const lockedTabsNow = {};
            for (const lockTid in tabsData) {
                const lockTab = tabsData[lockTid];
                // Keep a secret tab in locked_tabs even while unlocked in local RAM;
                // only explicitly removing the tab lock deletes its manifest entry.
                if (lockTab && lockTab.is_secret) {
                    lockedTabsNow[lockTid] = Number(lockTab.lock_epoch) || 0;
                }
            }
            const lockManifestDeletes = Object.keys(lastLockManifest).filter(lockTid => !lockedTabsNow[lockTid]);
            const payload = {
                is_encrypted: !!vaultPassword,
                updated_at: Date.now(),
                last_writer: myDeviceId
            };
            const isTabVisibleNow = !document.hidden && document.visibilityState !== 'hidden' && !document.prerendering;
            if (isTabVisibleNow) {
                if (isInitialSave) {
                    payload.cursors = { [myDeviceId]: myCursorData };
                } else {
                    payload[`cursors.${myDeviceId}`] = myCursorData;
                }
                lastFirestoreCursorSync = Date.now();
            }

            broadcastLocalSync({
                type: 'cursor_presence',
                senderId: myDeviceId,
                cursor: myCursorData
            });

            // Snapshot dirty flags BEFORE await — only clear them AFTER Firestore confirms write!
            const wasPollsDirty = isPollsDirty;
            const wasTabOrderDirty = isTabOrderDirty;
            const sentPollsJson = wasPollsDirty ? JSON.stringify(workspacePolls) : null;
            const sentTabOrderJson = wasTabOrderDirty ? JSON.stringify(tabOrder) : null;
            const pendingTimerMins = timerMinutes;
            const wasNoteBurnDirty = noteBurnDirty;
            const sentNoteBurnJson = JSON.stringify(noteBurnAt);

            if (wasPollsDirty || (isInitialSave && Object.keys(workspacePolls).length > 0)) {
                payload.polls = workspacePolls;
            }

            // Tab content and lock fields only. Note metadata is sealed
            // separately so a normal content write can never overwrite a newer
            // pin, color or label.
            async function serializeTabContent(tid) {
                if (!tabsData[tid]) return null;
                const tab = tabsData[tid];
                let contentToSave = tab.content || '';
                if (tab.is_secret && !tab.secret_pass && !tab.encrypted_blob) {
                    // A locked note with no sealed body cannot be saved. Writing an
                    // empty body would delete the only cloud copy of the note.
                    noteSkippedUnreadableTab();
                    return SKIP_UNREADABLE_TAB;
                }
                if (tab.is_secret) {
                    if (!tab.secret_pass && tab.encrypted_blob) {
                        contentToSave = tab.encrypted_blob;
                    } else if (tab.secret_pass) {
                        // QPSEC2 passphrase envelope, even when empty (prevents password hijack)
                        contentToSave = await encryptSecretTabContentAsync(contentToSave, tab.secret_pass);
                        if (!contentToSave) throw new Error('Secret-tab encryption unavailable');
                    }
                } else if (contentToSave.length > 0) {
                    if (QP) {
                        const saveDecision = QP.decideTabSave(contentToSave, dirtyTabIds, tid);
                        if (saveDecision.skip) {
                            // Still ciphertext (wrong key or wrapped by an old client).
                            // Skip this tab so the cloud copy stays intact; never seal
                            // ciphertext again. The shared helper also clears the dirty
                            // flag so this tab is not retried every heartbeat.
                            noteSkippedUnreadableTab();
                            return SKIP_UNREADABLE_TAB;
                        }
                        contentToSave = saveDecision.content;
                    }
                    // Authenticated QPV3 envelope, never plaintext (fails closed if no key)
                    contentToSave = sealWorkspaceContent(contentToSave);
                    if (!contentToSave) throw new Error('Workspace encryption unavailable');
                }
                                                lastWireCiphertext[tid] = contentToSave;
                return {
                    name: sealTabName(tab.name),
                    content: contentToSave,
                    is_secret: !!tab.is_secret,
                    // Travels with the sealed tab so another device can reject a
                    // snapshot written before the current lock, or honour an explicit remove-lock.
                    lock_epoch: tab.is_secret ? (Number(tab.lock_epoch) || 0) : 0,
                    unlock_epoch: !tab.is_secret ? (Number(tab.unlock_epoch) || 0) : 0
                };
            }
            
            const sentTabSnapshots = new Map();
            // Local metadata as it was when this save started. The transaction
            // merges it with the latest cloud copy and then this map decides
            // whether the local tab can take the merged result.
            const metaBeforeByTid = new Map();
            if (needsTabsSave || isTyping || isInitialSave) {
                if (wasTabOrderDirty || isInitialSave) {
                    payload.tab_order = [...tabOrder];
                }
                if (isInitialSave) {
                    payload.tabs = {};
                    for (let tid in tabsData) {
                        const sealedTab = await serializeTabContent(tid);
                        if (sealedTab === SKIP_UNREADABLE_TAB) continue;
                        payload.tabs[tid] = sealedTab;
                        sentTabSnapshots.set(tid, {
                            deleted: false,
                            name: tabsData[tid].name,
                            content: tabsData[tid].content,
                            is_secret: !!tabsData[tid].is_secret
                        });
                        lastSentByMeTabs[tid] = tabsData[tid].content;
                        rememberSentBody(tid, lastSentByMeTabs[tid]);
                    }
                } else {
                    for (let tid of Array.from(dirtyTabIds)) {
                        if (!tabsData[tid]) {
                            if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue) {
                                payload[`tabs.${tid}`] = firebase.firestore.FieldValue.delete();
                            }
                            sentTabSnapshots.set(tid, { deleted: true });
                            delete lastSentByMeTabs[tid];
                        } else {
                            const sealedTab = await serializeTabContent(tid);
                            if (sealedTab === SKIP_UNREADABLE_TAB) continue;
                            // Field-level updates preserve cloud metadata this
                            // client has not seen yet. Replacing the tab map would
                            // delete a newer pin or label from another client.
                            payload[`tabs.${tid}.name`] = sealedTab.name;
                            payload[`tabs.${tid}.content`] = sealedTab.content;
                            payload[`tabs.${tid}.is_secret`] = sealedTab.is_secret;
                            payload[`tabs.${tid}.lock_epoch`] = sealedTab.lock_epoch;
                            payload[`tabs.${tid}.unlock_epoch`] = sealedTab.unlock_epoch;
                            sentTabSnapshots.set(tid, {
                                deleted: false,
                                name: tabsData[tid].name,
                                content: tabsData[tid].content,
                                is_secret: !!tabsData[tid].is_secret
                            });
                            lastSentByMeTabs[tid] = tabsData[tid].content;
                            rememberSentBody(tid, lastSentByMeTabs[tid]);
                        }
                    }
                }
            }
            
            if (pendingTimerMins) {
                payload.expires_at = Date.now() + (pendingTimerMins * 60 * 1000);
            }

            // Per-note burn timers are plaintext metadata on the live document.
            // Send only changed entries, and delete entries whose timer was removed.
            if (noteBurnDirty) {
                if (isInitialSave) {
                    if (Object.keys(noteBurnAt).length > 0) payload.note_burn = { ...noteBurnAt };
                } else if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue) {
                    for (const burnTid of Object.keys(noteBurnAt)) {
                        if (lastSentBurnManifest[burnTid] !== noteBurnAt[burnTid]) {
                            payload[`note_burn.${burnTid}`] = noteBurnAt[burnTid];
                        }
                    }
                    for (const burnTid of Object.keys(lastSentBurnManifest)) {
                        if (!(burnTid in noteBurnAt)) {
                            payload[`note_burn.${burnTid}`] = firebase.firestore.FieldValue.delete();
                        }
                    }
                }
            }

            // Publish locks whose epoch changed, and explicitly clear a lock we
            // removed. A stale client has no entry to clear, so its update cannot
            // erase the manifest another client wrote. The first successful save
            // must also publish locks: a user can lock a tab while the first cloud
            // connection is still pending.
            if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue) {
                if (isInitialSave) {
                    // set(..., { merge: true }) needs a nested map, not dotted paths.
                    payload.locked_tabs = { ...lockedTabsNow };
                } else {
                    for (const lockTid in lockedTabsNow) {
                        if (lastLockManifest[lockTid] !== lockedTabsNow[lockTid]) {
                            payload[`locked_tabs.${lockTid}`] = lockedTabsNow[lockTid];
                        }
                    }
                    for (const lockTid of lockManifestDeletes) {
                        payload[`locked_tabs.${lockTid}`] = firebase.firestore.FieldValue.delete();
                    }
                }
            }
            
            // Serialize content updates through a transaction so two devices
            // cannot overwrite the same note field with stale text. Firestore
            // retries the transaction when the other client writes first.
            let contentMergeResults = null;
            let contentTxSawBurned = false;
            let contentTxTimedOut = false;
            const contentMergeTids = [];
            if (db && dirtyTabIds.size > 0 && vaultPassword && QP) {
                const mergeTids = Array.from(dirtyTabIds).filter(tid => {
                    const tab = tabsData[tid];
                    // Normal notes and unlocked secret notes can be merged. A
                    // locked secret note has no readable text to merge.
                    return tab && (!tab.is_secret || !!tab.secret_pass);
                });
                contentMergeTids.push(...mergeTids);
                if (mergeTids.length > 0) {
                    const workspaceRef = db.collection("workspaces").doc(liveDocId);
                    try {
                        contentMergeResults = await awaitCloudWrite(db.runTransaction(async (txn) => {
                            const snap = await txn.get(workspaceRef);
                            authorizeEdit(txn);
                            let cloudData = {};
                            let cloudTabs = {};
                            if (snap.exists) {
                                cloudData = snap.data() || {};
                                // The burn tombstone wins over an in-flight save. Never
                                // recreate a tab map after the owner burned it.
                                if (cloudData.burned) {
                                    contentTxSawBurned = true;
                                    return null;
                                }
                                cloudTabs = cloudData.tabs || {};
                            } else {
                                // This transaction is also the first write. The
                                // empty shell and every merged tab land together.
                                txn.set(workspaceRef, {
                                    is_encrypted: !!vaultPassword,
                                    updated_at: Date.now(),
                                    last_writer: myDeviceId,
                                    tabs: {},
                                    tab_order: [...tabOrder]
                                }, { merge: true });
                            }
                            const fields = {};
                            const results = [];
                            for (const tid of mergeTids) {
                                const tab = tabsData[tid];
                                if (!tab) continue;
                                const cloudTab = cloudTabs[tid];
                                const localText = tab.content || '';
                                let remoteText = '';
                                if (cloudTab && typeof cloudTab.content === 'string' && cloudTab.content) {
                                    if (tab.is_secret) {
                                        if (isSecretEnvelope(cloudTab.content)) {
                                            const secretRemote = await decryptSecretTabContentAsync(cloudTab.content, tab.secret_pass);
                                            if (!secretRemote.ok) continue;
                                            remoteText = secretRemote.text;
                                        } else if (cloudTab.is_secret) {
                                            // The cloud body is locked and cannot be
                                            // merged as text. Leave it intact.
                                            continue;
                                        } else {
                                            // The note is being converted from normal
                                            // to secret. Read the normal body before
                                            // sealing the merged result.
                                            remoteText = openWorkspaceContent(cloudTab.content);
                                            if (remoteText === null) continue;
                                        }
                                    } else {
                                        remoteText = openWorkspaceContent(cloudTab.content);
                                        // Cannot read the latest cloud copy: leave it alone
                                        // and retry on the next save instead of overwriting it.
                                        if (remoteText === null) continue;
                                    }
                                }
                                const firstStagedWrite = !cloudTab && safeStorageGet('quickpad_promotion_' + saveToken) === '1';
                                const base = firstStagedWrite ? '' : pickMergeBase(tid, localText, remoteText);
                                // A staged note has no remote ancestor; an empty
                                // cloud slot is not a deletion of that first copy.
                                // The cloud body can be an earlier save from this device.
                                // Never merge own history into newer local text: that is
                                // what pasted the last part of the sentence again.
                                const remoteIsOwnHistory = isStaleOwnHistoryBody(tid, localText, remoteText);
                                // No memo inside the retryable transaction. The memo
                                // is updated only after the commit succeeds.
                                const mergedText = firstStagedWrite || remoteIsOwnHistory
                                    ? localText
                                    : mergeConcurrentEdits(base, localText, remoteText, 0).text;
                                const mergeKey = contentFingerprint(base) + '|' + contentFingerprint(remoteText);
                                const cloudNamePlain = (cloudTab && typeof cloudTab.name === 'string') ? openTabName(cloudTab.name) : null;
                                const tabNeedsWrite = !cloudTab
                                    || (!!cloudTab.is_secret !== !!tab.is_secret)
                                    || (tab.is_secret && (Number(cloudTab.lock_epoch) || 0) !== (Number(tab.lock_epoch) || 0))
                                    || (!tab.is_secret && (Number(tab.unlock_epoch) || 0) > (Number(cloudTab.unlock_epoch) || 0))
                                    || (cloudNamePlain !== null && cloudNamePlain !== tab.name);
                                if (!tabNeedsWrite && mergedText === localText && localText === remoteText) {
                                    results.push({ tid, mergedText, localText, mergeKey, wrote: false });
                                    continue;
                                }
                                // Fail closed: never re-seal an unreadable ciphertext payload.
                                if (!tab.is_secret && QP && typeof QP.shouldSkipUnreadableTab === 'function' && QP.shouldSkipUnreadableTab(mergedText)) {
                                    dirtyTabIds.delete(tid);
                                    noteSkippedUnreadableTab();
                                    continue;
                                }
                                let sealed = '';
                                if (tab.is_secret) {
                                    sealed = await encryptSecretTabContentAsync(mergedText, tab.secret_pass);
                                    if (!sealed) throw new Error('Secret-tab encryption unavailable');
                                } else {
                                    sealed = mergedText.length > 0 ? sealWorkspaceContent(mergedText) : '';
                                    if (mergedText.length > 0 && !sealed) throw new Error('Workspace encryption unavailable');
                                }
                                fields[`tabs.${tid}.name`] = sealTabName(tab.name);
                                fields[`tabs.${tid}.content`] = sealed;
                                fields[`tabs.${tid}.is_secret`] = !!tab.is_secret;
                                fields[`tabs.${tid}.lock_epoch`] = tab.is_secret ? (Number(tab.lock_epoch) || 0) : 0;
                                fields[`tabs.${tid}.unlock_epoch`] = !tab.is_secret ? (Number(tab.unlock_epoch) || 0) : 0;
                                results.push({ tid, mergedText, localText, mergeKey, wrote: true, sealed });
                            }
                            if (Object.keys(fields).length > 0) txn.update(workspaceRef, fields);
                            return results.length > 0 ? results : null;
                        }), CLOUD_WRITE_TIMEOUT_MS);
                    } catch (contentTxErr) {
                        console.warn('Content merge transaction skipped', contentTxErr);
                        if (contentTxErr && contentTxErr.code === 'qp/cloud-timeout') {
                            contentTxTimedOut = true;
                        }
                        contentMergeResults = null;
                    }

                    if (contentMergeResults && contentMergeResults.length > 0) {
                        for (const item of contentMergeResults) {
                            const tab = tabsData[item.tid];
                            if (!tab) continue;
                            if ((tab.content || '') !== item.localText) {
                                // Newer text arrived while the transaction ran.
                                // Keep it; the next save writes it.
                                sentTabSnapshots.delete(item.tid);
                                dirtyTabIds.add(item.tid);
                                scheduleWorkspaceSave();
                                if (item.wrote) delete payload[`tabs.${item.tid}.name`];
                                delete payload[`tabs.${item.tid}.content`];
                                delete payload[`tabs.${item.tid}.is_secret`];
                                delete payload[`tabs.${item.tid}.lock_epoch`];
                                delete payload[`tabs.${item.tid}.unlock_epoch`];
                                continue;
                            }
                            tab.content = item.mergedText;
                            if (item.wrote && typeof item.sealed === 'string') {
                                lastWireCiphertext[item.tid] = item.sealed;
                            }
                            if (item.tid === activeTabId && editor && !(multiNoteMode === 2 && document.activeElement === multiPane2Editor)) {
                                if (editor.value !== item.mergedText) {
                                    const selStart = editor.selectionStart || 0;
                                    const selEnd = typeof editor.selectionEnd === 'number' ? editor.selectionEnd : selStart;
                                    const wasFocused = document.activeElement === editor;
                                    editor.value = item.mergedText;
                                    if (wasFocused) {
                                        const start = Math.min(selStart, item.mergedText.length);
                                        const end = Math.min(selEnd, item.mergedText.length);
                                        editor.setSelectionRange(start, Math.max(start, end));
                                    }
                                }
                                updatePreview();
                            }
                            if (multiNoteMode === 2 && multiPaneTabs.pane2 === item.tid && multiPane2Editor) {
                                if (multiPane2Editor.value !== item.mergedText) {
                                    const p2Start = multiPane2Editor.selectionStart || 0;
                                    const p2End = typeof multiPane2Editor.selectionEnd === 'number' ? multiPane2Editor.selectionEnd : p2Start;
                                    const p2Focused = document.activeElement === multiPane2Editor;
                                    multiPane2Editor.value = item.mergedText;
                                    if (p2Focused) {
                                        const s = Math.min(p2Start, item.mergedText.length);
                                        const e = Math.min(p2End, item.mergedText.length);
                                        multiPane2Editor.setSelectionRange(s, Math.max(s, e));
                                    }
                                    if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                                }
                            }
                            // No edit is pending after this save. The next input
                            // captures a fresh base.
                            delete editBaseTabs[item.tid];
                            lastMergedRemoteKeys[item.tid] = item.mergeKey;
                            if (tab.is_secret && item.sealed) tab.encrypted_blob = item.sealed;
                            sentTabSnapshots.set(item.tid, { deleted: false, name: tab.name, content: item.mergedText, is_secret: !!tab.is_secret });
                            lastSentByMeTabs[item.tid] = item.mergedText;
                            rememberSentBody(item.tid, item.mergedText);
                            if (item.wrote) delete payload[`tabs.${item.tid}.name`];
                            delete payload[`tabs.${item.tid}.content`];
                            delete payload[`tabs.${item.tid}.is_secret`];
                            delete payload[`tabs.${item.tid}.lock_epoch`];
                            delete payload[`tabs.${item.tid}.unlock_epoch`];
                        }
                    }
                }
            }
            if (wasInitialSave && contentMergeResults && contentMergeResults.length > 0) {
                // The transaction created the document and wrote every tab.
                isInitialSave = false;
            }
            // A normal tab that used the content transaction must never also be
            // written by the plain field update. Otherwise a stale field value
            // can overwrite the merged value after the transaction commits.
            const mergedByTid = new Map((contentMergeResults || []).map(item => [item.tid, item]));
            const contentMergeIncomplete = contentMergeTids.some(tid => !mergedByTid.has(tid));
            if (contentMergeIncomplete && !contentTxSawBurned) {
                cloudSaveUncertain = true;
                // A failed transaction must not leave the only good text in
                // memory. Keep the tab dirty and retry shortly when online.
                if (contentMergeRetryTimer) clearTimeout(contentMergeRetryTimer);
                if (navigator.onLine && !isBurnMode && !isDuressUnlocked) {
                    contentMergeRetryTimer = setTimeout(() => {
                        contentMergeRetryTimer = null;
                        if (typeof saveWorkspace === 'function' && navigator.onLine && !isBurnMode && !isDuressUnlocked) {
                            saveWorkspace();
                        }
                    }, contentTxTimedOut ? 4000 : 1500);
                }
            }
            for (const tid of contentMergeTids) {
                const mergedItem = mergedByTid.get(tid);
                if (!mergedItem) sentTabSnapshots.delete(tid);
                if (contentTxSawBurned || !mergedItem || mergedItem.wrote) {
                    delete payload[`tabs.${tid}.name`];
                }
                // Leave the name in the plain update only when contentTx succeeded with wrote=false
                // (a pure rename); otherwise contentTx either already wrote it or failed.
                delete payload[`tabs.${tid}.content`];
                delete payload[`tabs.${tid}.is_secret`];
                delete payload[`tabs.${tid}.lock_epoch`];
                delete payload[`tabs.${tid}.unlock_epoch`];
                if (payload.tabs) delete payload.tabs[tid];
            }
            if (payload.tabs && Object.keys(payload.tabs).length === 0) delete payload.tabs;
            if (payload.tabs && !isInitialSave) {
                // Tabs that the transaction did not write (locked or unreadable)
                // must still use per-field paths so they cannot replace the
                // merged tab map.
                for (const tid of Object.keys(payload.tabs)) {
                    payload[`tabs.${tid}`] = payload.tabs[tid];
                }
                delete payload.tabs;
            }

            // A burned workspace must not receive cursors, tab order or names
            // from an in-flight save. The listener will show the burn screen.
            if (contentTxSawBurned) {
                setSaveStatus('stopped');
                return;
            }

            // If contentTx already timed out after 10s, avoid stalling another 10s on .update().
            if (contentTxTimedOut) {
                cloudWriteTimedOut = true;
                cloudSaveUncertain = true;
                setSaveStatus('error');
                if (!hasWarnedCloudTimeout) {
                    hasWarnedCloudTimeout = true;
                    showToast("☁️ Cloud sync is unreachable. Quick-Pad will try again.", "warning", 8000);
                }
                return;
            }

            if (db) {
                setSaveStatus('waiting');
                showLoader();
                try {
                    if (isInitialSave) {
                        await awaitCloudWrite(liveWriter().set(payload, { merge: true }), CLOUD_WRITE_TIMEOUT_MS);
                    } else {
                        try {
                            await awaitCloudWrite(liveWriter().update(payload), CLOUD_WRITE_TIMEOUT_MS);
                        } catch(upErr) {
                            // ONLY run full .set() fallback when the Firestore document does not exist yet!
                            if (upErr && upErr.code === 'not-found') {
                                const fallbackPayload = {
                                    is_encrypted: !!vaultPassword,
                                    updated_at: Date.now(),
                                    last_writer: myDeviceId,
                                    tab_order: [...tabOrder],
                                    tabs: {}
                                };
                                if (isTabVisibleNow) fallbackPayload.cursors = { [myDeviceId]: myCursorData };
                                if (payload.polls) fallbackPayload.polls = payload.polls;
                                if (payload.expires_at) fallbackPayload.expires_at = payload.expires_at;
                                if (Object.keys(lockedTabsNow).length > 0) fallbackPayload.locked_tabs = { ...lockedTabsNow };
                                for (let tid in tabsData) {
                                    const sealedTab = await serializeTabContent(tid);
                                    if (sealedTab === SKIP_UNREADABLE_TAB) continue;
                                    fallbackPayload.tabs[tid] = sealedTab;
                                    sentTabSnapshots.set(tid, {
                                        deleted: false,
                                        name: tabsData[tid].name,
                                        content: tabsData[tid].content,
                                        is_secret: !!tabsData[tid].is_secret
                                    });
                                    lastSentByMeTabs[tid] = tabsData[tid].content;
                                    rememberSentBody(tid, lastSentByMeTabs[tid]);
                                }
                                await awaitCloudWrite(liveWriter().set(fallbackPayload, { merge: true }), CLOUD_WRITE_TIMEOUT_MS);
                            } else {
                                throw upErr;
                            }
                        }
                    }

                    // A sealed metadata record holds the whole note's pin, color
                    // and labels. A plain overwrite would drop a field that
                    // another client saved after this client last read, and wall
                    // clocks cannot order the two. Merge inside a transaction:
                    // Firestore retries it when the document changed, so a pin
                    // and a label changed at the same moment both survive. The
                    // record stays one sealed envelope with the workspace key.
                    let sentMetaByTid = new Map();
                    if (metadataDirtyTabIds.size > 0) {
                        const metaTids = Array.from(metadataDirtyTabIds).filter(tid => !!tabsData[tid]);
                        metaTids.forEach(tid => metaBeforeByTid.set(tid, normalizeNoteMeta(tabsData[tid])));
                        if (metaTids.length > 0) {
                            const workspaceRef = db.collection("workspaces").doc(liveDocId);
                            sentMetaByTid = await awaitCloudWrite(db.runTransaction(async (txn) => {
                                const snap = await txn.get(workspaceRef);
                                if (!snap.exists) throw new Error('Workspace is not ready for metadata yet');
                                const cloudDoc = snap.data() || {};
                                if (cloudDoc.burned) return new Map();
                                const cloudTabs = cloudDoc.tabs || {};
                                const mergedByTid = new Map();
                                const fields = {};
                                for (const tid of metaTids) {
                                    const before = metaBeforeByTid.get(tid);
                                    // A tab deleted locally or remotely must not have
                                    // its cloud map re-created as a zombie tab by a meta write.
                                    const cloudTab = cloudTabs[tid];
                                    if (!before || !tabsData[tid] || !cloudTab) continue;
                                    const cloudMeta = typeof cloudTab.meta === 'string'
                                        ? readSealedNoteMeta(cloudTab.meta)
                                        : null;
                                    const merged = mergeNoteMeta(before, cloudMeta);
                                    const sealed = sealNoteMetaRecord(merged);
                                    if (!sealed) throw new Error('Metadata encryption unavailable');
                                    fields[`tabs.${tid}.meta`] = sealed;
                                    mergedByTid.set(tid, merged);
                                }
                                if (Object.keys(fields).length === 0) return new Map();
                                authorizeEdit(txn);
                                txn.update(workspaceRef, fields);
                                return mergedByTid;
                            }), CLOUD_WRITE_TIMEOUT_MS);
                        }
                    }

                    // Write confirmed — now clear only the snapshotted dirty flags that weren't modified mid-flight
                    if (wasPollsDirty && JSON.stringify(workspacePolls) === sentPollsJson) isPollsDirty = false;
                    if (wasTabOrderDirty && JSON.stringify(tabOrder) === sentTabOrderJson) isTabOrderDirty = false;
                    if (pendingTimerMins && timerMinutes === pendingTimerMins) timerMinutes = null;
                    if (wasNoteBurnDirty && JSON.stringify(noteBurnAt) === sentNoteBurnJson) {
                        noteBurnDirty = false;
                        lastSentBurnManifest = { ...noteBurnAt };
                    }

                    sentTabSnapshots.forEach((snap, tid) => {
                        if (snap.deleted) {
                            delete lastSyncedServerTabs[tid];
                            dirtyTabIds.delete(tid);
                            deletedTabIds.delete(tid);
                            delete editBaseTabs[tid];
                        } else {
                            lastSyncedServerTabs[tid] = { content: snap.content };
                            const cur = tabsData[tid];
                            if (cur && cur.content === snap.content && cur.name === snap.name && !!cur.is_secret === snap.is_secret) {
                                dirtyTabIds.delete(tid);
                                delete editBaseTabs[tid];
                                if (!cur.is_secret) {
                                    if (lastRemoteTabs[tid] !== undefined && lastRemoteTabs[tid] !== snap.content) {
                                        previousOwnSaveBases[tid] = lastRemoteTabs[tid];
                                    }
                                    lastRemoteTabs[tid] = snap.content;
                                    lastRemoteWasOwnSave[tid] = true;
                                }
                            }
                        }
                    });
                    sentMetaByTid.forEach((sentMeta, tid) => {
                        const cur = tabsData[tid];
                        if (!cur) {
                            metadataDirtyTabIds.delete(tid);
                            return;
                        }
                        const before = metaBeforeByTid.get(tid);
                        // Take remote fields this client had not seen yet, unless
                        // the user changed the note again while the write ran.
                        if (before && noteMetaEquals(normalizeNoteMeta(cur), before)) {
                            applyNoteMetaToTab(cur, sentMeta);
                        }
                        if (noteMetaEquals(normalizeNoteMeta(cur), sentMeta)) {
                            metadataDirtyTabIds.delete(tid);
                        }
                    });
                    if (sentMetaByTid.size > 0) {
                        scheduleNotesHomeRender();
                        if (noteMetaPopoverTabId && sentMetaByTid.has(noteMetaPopoverTabId)) {
                            renderNoteMetaPopover();
                        }
                    }
                    metadataDirtyTabIds.forEach(tid => {
                        if (!tabsData[tid]) metadataDirtyTabIds.delete(tid);
                    });
                    for (const lockTid in lockedTabsNow) lastLockManifest[lockTid] = lockedTabsNow[lockTid];
                    for (const lockTid of lockManifestDeletes) delete lastLockManifest[lockTid];
                    lastSavedTabsJSON = currentTabsJSON;
                    if (dirtyTabIds.size === 0 && !isTabOrderDirty) {
                        tabsContentDirty = false;
                    }
                    isCloudQuotaExceeded = false;
                    hasWarnedCloudTimeout = false;
                    if (cloudRetryTimer) { clearTimeout(cloudRetryTimer); cloudRetryTimer = null; }
                    if (contentMergeIncomplete) {
                        setSaveStatus('error');
                        if (!hasWarnedContentMergeFailure) {
                            hasWarnedContentMergeFailure = true;
                            showToast("Cloud merge could not read the latest copy. Quick-Pad will try again.", 'warning', 7000);
                        }
                    } else {
                        const fullyAcknowledged = currentToken === saveToken && revision === saveUiRevision
                            && !pendingSaveAfterCurrent && !debounceTimeout
                            && !tabsContentDirty && !dirtyTabIds.size && !metadataDirtyTabIds.size
                            && !isTabOrderDirty && !isPollsDirty && !timerMinutes && !noteBurnDirty;
                        if (fullyAcknowledged) {
                            cloudSaveCheckpoint = { token: saveToken, revision };
                            safeStorageRemove('quickpad_promotion_' + saveToken);
                            cloudSaveUncertain = false;
                        }
                        setSaveStatus(fullyAcknowledged ? 'settled' : 'waiting');
                        if (viewKey) publishViewSnapshot().catch(() => {});
                        if (Object.keys(noteViews).length) publishNoteViewSnapshots().catch(() => {});
                        if (migratingLegacyWorkspace) {
                            migratingLegacyWorkspace = false;
                            setupRealtimeSync(liveWorkspaceRef());
                        }
                    }
                } catch(netErr) {
                    cloudSaveUncertain = true;
                    if (netErr && netErr.code === 'qp/cloud-timeout') {
                        cloudWriteTimedOut = true;
                        setSaveStatus('error');
                        if (!hasWarnedCloudTimeout) {
                            hasWarnedCloudTimeout = true;
                            showToast("☁️ Cloud sync is unreachable. Quick-Pad will try again.", "warning", 8000);
                        }
                    } else {
                        console.warn("Firestore save error:", netErr);
                        if (netErr && (netErr.code === 'resource-exhausted' || (netErr.message && netErr.message.includes('Quota exceeded')))) {
                            isCloudQuotaExceeded = true;
                            setSaveStatus('quota');
                            if (!hasWarnedQuota) {
                                hasWarnedQuota = true;
                                showToast("⚠️ Cloud write quota reached. Cloud sync is paused.", "warning", 8000);
                            }
                        } else {
                            setSaveStatus('error');
                        }
                    }
                } finally {
                    setTimeout(hideLoader, 200);
                }
            } else {
                dirtyTabIds.clear();
                metadataDirtyTabIds.clear();
                isPollsDirty = false;
                isTabOrderDirty = false;
                noteBurnDirty = false;
                lastSentBurnManifest = { ...noteBurnAt };
                lastSavedTabsJSON = currentTabsJSON;
                tabsContentDirty = false;
                setSaveStatus('local');
            }
        } catch (e) {
            console.error("Error saving workspace:", e);
            hideLoader();
            cloudSaveUncertain = true;
            setSaveStatus('error');
        } finally {
            isSavingWorkspace = false;
            updateHUD();
            if (pendingSaveAfterCurrent) {
                pendingSaveAfterCurrent = false;
                // After a timeout, try once more shortly instead of hammering an
                // unreachable backend; later writes still fall back to the heartbeat.
                if (!cloudWriteTimedOut) {
                    saveWorkspace();
                } else if (!cloudRetryTimer) {
                    cloudRetryTimer = setTimeout(() => {
                        cloudRetryTimer = null;
                        if (navigator.onLine && !isReadOnly && !isBurnMode && !isDuressUnlocked) saveWorkspace();
                    }, 15000);
                }
            }
        }
    }

    // Heartbeat sync - only save if content is dirty (tracked for clean burn teardown)
    let workspaceHeartbeatInterval = setInterval(() => {
        if (!document.hidden && !isBurnMode && !isReadOnly && !isDuressUnlocked && (tabsContentDirty || dirtyTabIds.size > 0 || metadataDirtyTabIds.size > 0 || isPollsDirty || isTabOrderDirty || noteBurnDirty)) {
            saveWorkspace();
        }
    }, 30000);

    // --- Caret Position & Remote Cursors Engine ---
    function getCaretCoordinates(targetTextareaOrPos, maybePos) {
        let targetTextarea = editor;
        let pos = 0;
        if (typeof targetTextareaOrPos === 'number') {
            pos = targetTextareaOrPos;
            targetTextarea = editor;
        } else {
            targetTextarea = targetTextareaOrPos || editor;
            pos = (typeof maybePos === 'number') ? maybePos : 0;
        }

        if (!targetTextarea || !editorMirror || !cursorsContainer) {
            return { top: 0, left: 0, height: 24, visible: true };
        }
        
        if (typeof pos !== 'number' || isNaN(pos)) pos = 0;
        const val = targetTextarea.value || '';
        pos = Math.max(0, Math.min(pos, val.length));

        const style = window.getComputedStyle(targetTextarea);
        const containerRect = cursorsContainer.getBoundingClientRect();
        const textareaRect = targetTextarea.getBoundingClientRect();

        if (editorMirror.style.display === 'none') {
            editorMirror.style.display = 'block';
        }

        // Exact typography & text rendering replication from targetTextarea to mirror
        editorMirror.style.fontFamily = style.fontFamily;
        editorMirror.style.fontSize = style.fontSize;
        editorMirror.style.fontWeight = style.fontWeight;
        editorMirror.style.fontStyle = style.fontStyle;
        editorMirror.style.lineHeight = style.lineHeight;
        editorMirror.style.letterSpacing = style.letterSpacing;
        editorMirror.style.wordSpacing = style.wordSpacing;
        editorMirror.style.tabSize = style.tabSize;
        editorMirror.style.whiteSpace = 'pre-wrap';
        editorMirror.style.wordBreak = 'break-word';
        editorMirror.style.wordWrap = 'break-word';
        editorMirror.style.overflowWrap = 'break-word';

        // Accurately match the inner content wrapping width of the textarea (excluding vertical scrollbars)
        const padLeft = parseFloat(style.paddingLeft) || 0;
        const padRight = parseFloat(style.paddingRight) || 0;
        const padTop = parseFloat(style.paddingTop) || 0;
        const borderLeft = parseFloat(style.borderLeftWidth) || 0;
        const borderTop = parseFloat(style.borderTopWidth) || 0;
        const innerWrapWidth = Math.max(0, targetTextarea.clientWidth - padLeft - padRight);

        editorMirror.style.boxSizing = 'content-box';
        editorMirror.style.setProperty('width', `${innerWrapWidth}px`, 'important');
        editorMirror.style.padding = '0';
        editorMirror.style.border = 'none';
        editorMirror.style.margin = '0';

        editorMirror.innerHTML = '';

        const textBefore = val.substring(0, pos);
        const textNode = document.createTextNode(textBefore);
        editorMirror.appendChild(textNode);

        const marker = document.createElement('span');
        marker.style.display = 'inline-block';
        marker.style.width = '0px';
        marker.style.height = style.lineHeight;
        marker.textContent = '\u200B';
        editorMirror.appendChild(marker);

        // Ensure trailing newline properly advances marker to next line in pre-wrap
        if (pos > 0 && val.charAt(pos - 1) === '\n') {
            marker.innerHTML = '&nbsp;';
        }

        const textAfter = val.substring(pos);
        if (textAfter) {
            editorMirror.appendChild(document.createTextNode(textAfter));
        }

        // Exact offset of textarea relative to cursorsContainer
        const textareaOffsetTop = textareaRect.top - containerRect.top;
        const textareaOffsetLeft = textareaRect.left - containerRect.left;

        // Position of caret inside the textarea's content area
        const caretX = padLeft + borderLeft + marker.offsetLeft - targetTextarea.scrollLeft;
        const caretY = padTop + borderTop + marker.offsetTop - targetTextarea.scrollTop;

        const finalLeft = textareaOffsetLeft + caretX;
        const finalTop = textareaOffsetTop + caretY;
        const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) * 1.7) || 24;

        return {
            top: Math.round(finalTop),
            left: Math.round(finalLeft),
            localTop: Math.round(caretY),
            height: Math.round(lineHeight),
            visible: (caretY >= 0 && caretY <= targetTextarea.clientHeight)
        };
    }

    function renderPeerCursor(peerId, pos, peerName = "Anon", tabId = null) {
        if (!cursorsContainer) return;

        let targetTextarea = null;
        if (tabId) {
            if (tabId === activeTabId && editor && editor.offsetParent !== null) {
                targetTextarea = editor;
            } else if (multiNoteMode === 2 && multiPaneTabs.pane2 === tabId && multiPane2Editor && multiPane2Editor.offsetParent !== null) {
                targetTextarea = multiPane2Editor;
            }
        } else {
            targetTextarea = (editor && editor.offsetParent !== null) ? editor : null;
        }

        let cursor = document.getElementById('cursor-' + peerId);
        if (!targetTextarea) {
            if (cursor) cursor.style.display = 'none';
            return;
        }

        if (!cursor) {
            cursor = document.createElement('div');
            cursor.id = 'cursor-' + peerId;
            cursor.className = 'peer-cursor';
            cursorsContainer.appendChild(cursor);
        }
        cursor.style.display = 'block';
        cursor.setAttribute('data-name', peerName);
        const colorObj = getPeerColor(peerId);
        cursor.style.setProperty('--cursor-color', colorObj.color);
        cursor.style.setProperty('--cursor-text-color', colorObj.text);

        const coords = getCaretCoordinates(targetTextarea, pos);
        cursor.style.top = coords.top + 'px';
        cursor.style.left = coords.left + 'px';
        cursor.style.height = `${coords.height}px`;
        cursor.style.opacity = coords.visible ? '1' : '0';

        // Flip badge below line when near top of the textarea (handles 38px Pane headers in 2-Note View)
        if ((typeof coords.localTop === 'number' ? coords.localTop : coords.top) < 28) {
            cursor.classList.add('tag-below');
        } else {
            cursor.classList.remove('tag-below');
        }

        const containerWidth = cursorsContainer.clientWidth || window.innerWidth;
        const approxBadgeWidth = Math.max(45, (peerName.length * 8) + 16);
        if (coords.left + approxBadgeWidth > containerWidth - 10) {
            cursor.classList.add('tag-flip-x');
        } else {
            cursor.classList.remove('tag-flip-x');
        }
    }

    function updateAllVisiblePeerCursors() {
        if (!cursorsContainer) return;
        for (let cid in peerCursorsData) {
            if (cid === myDeviceId) continue;
            const c = peerCursorsData[cid];
            if (!c) continue;
            const isVisibleInPane1 = (c.tabId === activeTabId);
            const isVisibleInPane2 = (multiNoteMode === 2 && multiPaneTabs.pane2 === c.tabId);
            if (isVisibleInPane1 || isVisibleInPane2) {
                renderPeerCursor(cid, c.pos, c.name, c.tabId);
            } else {
                removePeerCursor(cid);
            }
        }
    }

    function removePeerCursor(peerId) {
        const cursor = document.getElementById('cursor-' + peerId);
        if (cursor) cursor.remove();
    }

    let cursorBroadcastTimeout = null;
    function syncMyCursor(forceCloud = false) {
        if (!currentToken || isBurnMode || isReadOnly || isDuressUnlocked) return;
        
        const isPane2Active = (multiNoteMode === 2 && document.activeElement === multiPane2Editor);
        const activeEditorForCursor = isPane2Active ? multiPane2Editor : editor;
        const activeTabForCursor = (isPane2Active && multiPaneTabs.pane2) ? multiPaneTabs.pane2 : activeTabId;
        const currentPos = activeEditorForCursor ? activeEditorForCursor.selectionStart || 0 : 0;

        const isCurrentlyTyping = isTyping && (typingTabId === activeTabForCursor);
        const cursorData = {
            pos: currentPos,
            name: myUsername,
            avatar: myAvatarUrl,
            tabId: activeTabForCursor,
            timestamp: Date.now(),
            pubKey: myPublicKeyJwk,
            deviceInstanceId: myDeviceInstanceId,
            tabInstanceId: myTabInstanceId,
            deviceSig: myDeviceSig,
            isMobile: isMobileDevice,
            typing: isCurrentlyTyping
        };
        if (latestFlare && (Date.now() - latestFlare.timestamp < 3500)) {
            cursorData.flare = latestFlare;
        }
        if (isVoiceTransmitting) {
            cursorData.speaking = true;
        }
        if (isLaserActive && localLaser.visible && localLaser.inBounds && localLaser.x !== null) {
            const laserTabId = localLaser.paneTabId || activeTabForCursor;
            const laserTabObj = tabsData[laserTabId];
            if (!laserTabObj || !laserTabObj.is_secret || laserTabObj.secret_pass) {
                const hasValidNorm = typeof localLaser.nx === 'number' && typeof localLaser.ny === 'number';
                cursorData.laser = {
                    active: true,
                    x: hasValidNorm ? +localLaser.nx.toFixed(4) : +(localLaser.x / Math.max(1, laserCssWidth)).toFixed(4),
                    y: hasValidNorm ? +localLaser.ny.toFixed(4) : +(localLaser.y / Math.max(1, laserCssHeight)).toFixed(4),
                    normalized: true,
                    color: getPeerColor(myDeviceId).color,
                    name: myUsername || 'Collaborator',
                    tabId: laserTabId,
                    timestamp: Date.now()
                };
            }
        }

        broadcastLocalSync({
            type: 'cursor_presence',
            senderId: myDeviceId,
            cursor: cursorData
        });

        if (document.hidden || document.visibilityState === 'hidden' || document.prerendering) {
            return;
        }

        if (!db || isCloudQuotaExceeded) return;
        const now = Date.now();
        const hasRemotePeers = Object.keys(peerCursorsData).some(id => id !== myDeviceId && peerCursorsData[id] && !peerCursorsData[id].isLocalTab);
        
        const minInterval = hasRemotePeers ? 350 : 2500;
        const elapsed = now - lastFirestoreCursorSync;

        if (!forceCloud && elapsed < minInterval) {
            if (!cursorBroadcastTimeout && hasRemotePeers) {
                cursorBroadcastTimeout = setTimeout(() => {
                    cursorBroadcastTimeout = null;
                    syncMyCursor();
                }, minInterval - elapsed);
            }
            return;
        }

        lastFirestoreCursorSync = now;
        if (cursorBroadcastTimeout) {
            clearTimeout(cursorBroadcastTimeout);
            cursorBroadcastTimeout = null;
        }

        const updatePayload = {};
        updatePayload[`cursors.${myDeviceId}`] = cursorData;
        liveWriter().update(updatePayload).catch(() => {
            if (currentToken && !isBurnMode && !isReadOnly && !isDuressUnlocked && !document.hidden && document.visibilityState !== 'hidden') {
                liveWriter().set({ cursors: { [myDeviceId]: cursorData } }, { merge: true }).catch(() => {});
            }
        });
    }

    function updateHUD(targetEditor = null) {
        const activeEd = targetEditor || (multiNoteMode === 2 && lastFocusedPane === 2 && multiPane2Editor ? multiPane2Editor : editor);
        if (!activeEd) return;
        const text = (activeEd === editor && glitchInterval)
            ? currentGlitchOriginal
            : (activeEd === multiPane2Editor && glitchIntervalPane2 ? currentGlitchOriginalPane2 : activeEd.value) || '';
        if (hudChars) hudChars.innerText = text.length;
        const words = QPSync.countWords(text);
        if (hudWords) hudWords.innerText = words;
        if (hudRead) hudRead.innerText = Math.max(1, Math.ceil(words / 200));
        updateVisibleNoteSizes();
        if (outlinePanelOpen) scheduleOutlineRender();
        updateTaskProgress(activeEd);
    }

    function showLoader() { if (loader) loader.classList.add('visible'); }
    function hideLoader() { if (loader) loader.classList.remove('visible'); }

    // Network status indicators
    window.addEventListener('offline', () => {
        if (loaderText) loaderText.textContent = "Offline";
        if (loader) loader.classList.add('offline', 'visible');
        setSaveStatus(db ? (cloudSaveCheckpoint ? 'settled' : 'waiting') : 'local');
        showToast("You are offline. Check the note’s save status below.", 'info');
    });

    window.addEventListener('online', async () => {
        if (loaderText) loaderText.textContent = "Back Online! Syncing...";
        if (loader) loader.classList.remove('offline');
        if (!isReadOnly && !isBurnMode && !isDuressUnlocked) {
            await saveWorkspace();
            if (!document.hidden && document.visibilityState !== 'hidden') {
                syncMyCursor(true);
            }
            if (!isCloudQuotaExceeded && hudSaveStatus && hudSaveStatus.dataset.saveStatus === 'synced') {
                showToast("Reconnected! Notes synchronized.", 'success');
            }
        }
        setTimeout(() => {
            if (loader) loader.classList.remove('visible');
            if (loaderText) loaderText.textContent = "Syncing...";
        }, 2000);
    });

    // --- Undo-Preserving Tab / Shift+Tab Multi-Line Indentation ---
    function handleTextareaTabIndent(ta, isShift) {
        if (!ta || isReadOnly || isBurnMode || ta.readOnly) return false;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const value = ta.value;

        if (!isShift) {
            if (start === end) {
                insertTextPreservingUndo(ta, start, end, "  ");
                ta.selectionStart = ta.selectionEnd = start + 2;
                return true;
            }
            const lineStart = value.lastIndexOf('\n', start - 1) + 1;
            const selectedBlock = value.substring(lineStart, end);
            const lines = selectedBlock.split('\n');
            const indented = lines.map(l => "  " + l).join('\n');
            insertTextPreservingUndo(ta, lineStart, end, indented);
            ta.selectionStart = start + 2;
            ta.selectionEnd = lineStart + indented.length;
            return true;
        } else {
            const lineStart = value.lastIndexOf('\n', start - 1) + 1;
            if (start === end) {
                if (value.startsWith("  ", lineStart)) {
                    insertTextPreservingUndo(ta, lineStart, lineStart + 2, "");
                    ta.selectionStart = ta.selectionEnd = Math.max(lineStart, start - 2);
                    return true;
                } else if (value.startsWith("\t", lineStart) || value.startsWith(" ", lineStart)) {
                    insertTextPreservingUndo(ta, lineStart, lineStart + 1, "");
                    ta.selectionStart = ta.selectionEnd = Math.max(lineStart, start - 1);
                    return true;
                }
                return false;
            }
            const selectedBlock = value.substring(lineStart, end);
            const lines = selectedBlock.split('\n');
            let firstRemoved = 0;
            let changed = false;
            const unindented = lines.map((l, idx) => {
                if (l.startsWith("  ")) {
                    if (idx === 0) firstRemoved = 2;
                    changed = true;
                    return l.slice(2);
                } else if (l.startsWith("\t") || l.startsWith(" ")) {
                    if (idx === 0) firstRemoved = 1;
                    changed = true;
                    return l.slice(1);
                }
                return l;
            }).join('\n');
            if (!changed) return false;
            insertTextPreservingUndo(ta, lineStart, end, unindented);
            ta.selectionStart = Math.max(lineStart, start - firstRemoved);
            ta.selectionEnd = lineStart + unindented.length;
            return true;
        }
    }

    // Keep per-note editor history in RAM only. Rebase a local reversal over
    // a non-overlapping incoming change; never restore an entire stale snapshot.
    const qpEditorHistory = new Map();
    let qpApplyingHistory = false;
    const qpHistoryLimit = 40;
    const qpHistoryBudget = 2 * 1024 * 1024; // UTF-16 code units across all notes
    function qpTextChange(before, after) {
        let start = 0, end = before.length, nextEnd = after.length;
        while (start < end && start < nextEnd && before[start] === after[start]) start++;
        while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
        return { start, end, text: after.slice(start, nextEnd) };
    }
    function qpRebaseHistory(from, to, current) {
        const edit = qpTextChange(from, to);
        let start = edit.start, end = edit.end;
        if (from !== current) {
            const remote = qpTextChange(from, current);
            // Two common-boundary insertions are ambiguous. Refuse to guess.
            if (remote.start === start && (remote.start === remote.end || start === end)) return null;
            if (remote.end <= start) {
                const shift = remote.text.length - (remote.end - remote.start);
                start += shift; end += shift;
            } else if (remote.start < end) return null;
        }
        if (current.slice(start, end) !== from.slice(edit.start, edit.end)) return null;
        return { value: current.slice(0, start) + edit.text + current.slice(end), caret: start + edit.text.length };
    }
    function qpHistoryTarget(pane) {
        const ed = pane === 2 ? multiPane2Editor : editor;
        const id = pane === 2 ? multiPaneTabs.pane2 : activeTabId;
        const note = id && tabsData[id];
        if (!ed || !note || ed.readOnly || ed.disabled || isReadOnly || isBurnMode || isDuressUnlocked ||
            (pane === 2 && multiNoteMode !== 2) || note.is_secret || note.name?.endsWith('.draw')) return null;
        return { id, ed, note };
    }
    function qpHistoryMenuPane() {
        return multiNoteMode === 2 && lastFocusedPane === 2 && multiPaneTabs.pane2 ? 2 : 1;
    }
    function qpRefreshHistoryButtons() {
        const pane = qpHistoryMenuPane();
        const target = notesHomeOpen ? null : qpHistoryTarget(pane);
        const history = target && qpEditorHistory.get(target.id);
        for (const action of ['undo', 'redo']) {
            const button = document.getElementById('qp-edit-' + action);
            if (!button) continue;
            button.disabled = !history?.[action]?.length;
            button.title = (action === 'undo' ? 'Undo' : 'Redo') + (multiNoteMode === 2 ? ' in pane ' + pane : ' note edit');
        }
    }
    function qpTrimHistory() {
        let size = 0;
        for (const history of qpEditorHistory.values()) {
            for (const stack of [history.undo, history.redo]) {
                if (stack.length > qpHistoryLimit) stack.splice(0, stack.length - qpHistoryLimit);
                for (const item of stack) size += item.from.length + item.to.length;
            }
        }
        while (size > qpHistoryBudget && qpEditorHistory.size) {
            const oldest = qpEditorHistory.keys().next().value;
            const history = qpEditorHistory.get(oldest);
            const removed = history.undo.shift() || history.redo.shift();
            if (removed) size -= removed.from.length + removed.to.length;
            if (!history.undo.length && !history.redo.length) qpEditorHistory.delete(oldest);
        }
    }
    function qpRecordEditorHistory(pane, event) {
        if (qpApplyingHistory) return;
        const target = qpHistoryTarget(pane);
        if (!target) return;
        const { id, ed, note } = target;
        const before = note.content || '', after = ed.value;
        if (before === after) return;
        const history = qpEditorHistory.get(id) || { undo: [], redo: [] };
        const last = history.undo.at(-1), now = Date.now();
        const changed = qpTextChange(before, after);
        const groupable = event?.inputType === 'insertText' && changed.start === changed.end && changed.text.length === 1;
        if (groupable && last && last.groupEnd === changed.start && last.from === before && now - last.time <= 700) {
            last.from = after;
            last.groupEnd = changed.start + 1;
            last.time = now;
        } else {
            history.undo.push({ from: after, to: before, time: now, groupEnd: groupable ? changed.start + 1 : -1 });
        }
        history.redo.length = 0;
        qpEditorHistory.delete(id);
        qpEditorHistory.set(id, history);
        qpTrimHistory();
        qpRefreshHistoryButtons();
    }
    function qpApplyEditorHistory(pane, action) {
        const target = qpHistoryTarget(pane);
        if (!target) return;
        const { id, ed } = target;
        const history = qpEditorHistory.get(id), entry = history?.[action].at(-1);
        if (!entry) return;
        if (pane === 1 && glitchInterval) stopCipherGlitchAnimation();
        if (pane === 2 && glitchIntervalPane2) stopCipherGlitchAnimationPane2();
        const current = ed.value;
        const result = qpRebaseHistory(entry.from, entry.to, current);
        if (!result) {
            qpEditorHistory.delete(id);
            qpRefreshHistoryButtons();
            showToast('Undo history cleared because an overlapping edit changed this note.', 'info');
            return;
        }
        history[action].pop();
        history[action === 'undo' ? 'redo' : 'undo'].push({ from: result.value, to: current });
        qpApplyingHistory = true;
        try {
            ed.focus({ preventScroll: true });
            ed.value = result.value;
            ed.setSelectionRange(result.caret, result.caret);
            ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: action === 'undo' ? 'historyUndo' : 'historyRedo' }));
        } finally { qpApplyingHistory = false; }
        qpTrimHistory();
        qpRefreshHistoryButtons();
    }
    function qpInstallEditorHistory(ed, pane) {
        if (!ed) return;
        ed.addEventListener('keydown', e => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing) return;
            const key = e.key.toLowerCase();
            if (key !== 'z' && key !== 'y') return;
            if (!qpHistoryTarget(pane)) return;
            e.preventDefault();
            qpApplyEditorHistory(pane, key === 'y' || e.shiftKey ? 'redo' : 'undo');
        }, true);
        ed.addEventListener('beforeinput', e => {
            if (!['historyUndo', 'historyRedo'].includes(e.inputType) || !qpHistoryTarget(pane)) return;
            if (!e.cancelable) return;
            e.preventDefault();
            qpApplyEditorHistory(pane, e.inputType === 'historyUndo' ? 'undo' : 'redo');
        }, true);
    }
    qpInstallEditorHistory(editor, 1);
    qpInstallEditorHistory(multiPane2Editor, 2);
    for (const action of ['undo', 'redo']) {
        document.getElementById('qp-edit-' + action)?.addEventListener('click', () => {
            if (!notesHomeOpen) qpApplyEditorHistory(qpHistoryMenuPane(), action);
        });
    }
    window.addEventListener('pagehide', () => qpEditorHistory.clear());

    // --- Editor Event Handlers ---
    if (editor) {
        editor.addEventListener('focus', () => {
            lastFocusedPane = 1;
            qpRefreshHistoryButtons();
            updateHUD(editor);
        });

        editor.addEventListener('input', e => {
            qpRecordEditorHistory(1, e);
            if (isBurnMode || isReadOnly) return;
            if (tabsData[activeTabId] && tabsData[activeTabId].is_secret && !tabsData[activeTabId].secret_pass) return;
            lastFocusedPane = 1;
            if (tabsData[activeTabId] && !dirtyTabIds.has(activeTabId)) {
                editBaseTabs[activeTabId] = tabsData[activeTabId].content;
            }
            if (tabsData[activeTabId]) tabsData[activeTabId].content = editor.value;
            if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor && multiPane2Editor.value !== editor.value) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                multiPane2Editor.value = editor.value;
                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
            }
            tabsContentDirty = true;
            dirtyTabIds.add(activeTabId);
            broadcastLocalSync({
                type: 'tab_content',
                tid: activeTabId,
                content: editor.value,
                senderId: myDeviceId
            });
            isTyping = true;
            typingTabId = activeTabId;
            clearTimeout(typingResetTimeout);
            typingResetTimeout = setTimeout(() => { isTyping = false; typingTabId = null; }, 500);
            updateHUD(editor);
            recordKeystrokeForWpm();
            if (isMarkdown || isSplitMode) updatePreview();
            syncMyCursor();
            if (isFocusMode) scheduleFocusDimmingUpdate();
            if (privacyInspectorModal && !privacyInspectorModal.classList.contains('hidden')) updatePrivacyInspector();
            scheduleWorkspaceSave();
        });

        ['mousedown', 'touchstart', 'beforeinput', 'paste', 'drop'].forEach(evt => {
            editor.addEventListener(evt, () => {
                if (glitchInterval) stopCipherGlitchAnimation();
            });
        });

        editor.addEventListener('keydown', (e) => {
            if (glitchInterval) stopCipherGlitchAnimation();
            lastFocusedPane = 1;
            const keyType = e.key === ' ' ? 'space' : (e.key === 'Enter' ? 'enter' : (e.key === 'Backspace' ? 'backspace' : 'key'));
            playMechanicalSound(keyType);

            const modKey = isMacPlatform ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
            if (modKey && !e.altKey && !e.shiftKey && !isReadOnly && !isBurnMode && !editor.readOnly) {
                const k = e.key.toLowerCase();
                if (k === 'b') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (typeof applyTextFormat === 'function') applyTextFormat('bold', editor);
                    return;
                }
                if (k === 'i') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (typeof applyTextFormat === 'function') applyTextFormat('italic', editor);
                    return;
                }
            }

            // Indent / Unindent with Tab Key (skip if slash command popup is open)
            if (e.key === 'Tab' && !slashActive) {
                if (isReadOnly || isBurnMode || editor.readOnly) return;
                e.preventDefault();
                if (!handleTextareaTabIndent(editor, e.shiftKey)) return;
                if (tabsData[activeTabId]) tabsData[activeTabId].content = editor.value;
                if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor && multiPane2Editor.value !== editor.value) {
                    if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                    multiPane2Editor.value = editor.value;
                    if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                }
                tabsContentDirty = true;
                dirtyTabIds.add(activeTabId);
                broadcastLocalSync({
                    type: 'tab_content',
                    tid: activeTabId,
                    content: editor.value,
                    senderId: myDeviceId
                });
                updateHUD(editor);
                if (isMarkdown || isSplitMode) updatePreview();
                syncMyCursor();
                if (isFocusMode) scheduleFocusDimmingUpdate();
                scheduleWorkspaceSave();
            }
        });

        // Zero-Knowledge Encrypted Image Clipboard Paste
        editor.addEventListener('paste', (e) => {
            if (isReadOnly || isBurnMode || editor.readOnly) return;
            if (e.clipboardData && e.clipboardData.items) {
                for (let i = 0; i < e.clipboardData.items.length; i++) {
                    const item = e.clipboardData.items[i];
                    if (item.type && item.type.indexOf('image') !== -1) {
                        e.preventDefault();
                        const blob = item.getAsFile();
                        if (blob) handleImageFile(blob, editor);
                        return;
                    }
                }
            }
        });

        // Zero-Knowledge Encrypted Image Drag and Drop (supports multiple images)
        editor.addEventListener('drop', (e) => {
            if (isReadOnly || isBurnMode || editor.readOnly) return;
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                const files = Array.from(e.dataTransfer.files);
                const allImages = files.every(f => f.type && f.type.startsWith('image/'));
                if (allImages) {
                    e.preventDefault();
                    e.stopPropagation();
                    files.forEach(file => handleImageFile(file, editor));
                }
            }
        });

        editor.addEventListener('keyup', (e) => {
            if (isBurnMode) return;
            syncMyCursor();
            if (isFocusMode) scheduleFocusDimmingUpdate();
        });

        editor.addEventListener('click', () => {
            if (isBurnMode) return;
            lastFocusedPane = 1;
            syncMyCursor();
            if (isFocusMode) scheduleFocusDimmingUpdate();
        });

        editor.addEventListener('touchend', () => {
            if (isBurnMode) return;
            lastFocusedPane = 1;
            setTimeout(() => {
                syncMyCursor();
                if (isFocusMode) scheduleFocusDimmingUpdate();
            }, 30);
        }, { passive: true });

        editor.addEventListener('scroll', () => {
            updateAllVisiblePeerCursors();
            if (isFocusMode) scheduleFocusDimmingUpdate();
        });
    }

    document.addEventListener('selectionchange', () => {
        if ((document.activeElement === editor || document.activeElement === multiPane2Editor) && !isBurnMode) {
            syncMyCursor();
            if (isFocusMode && document.activeElement === editor) scheduleFocusDimmingUpdate();
        }
    });

    window.addEventListener('resize', () => {
        if (typeof updateAllVisiblePeerCursors === 'function') {
            updateAllVisiblePeerCursors();
        }
        if (isFocusMode) scheduleFocusDimmingUpdate();
    });

    // --- Markdown & Split View Toggles ---
    if (mdToggleBtn) {
        mdToggleBtn.addEventListener('click', () => {
            if (notesHomeOpen) setNotesHome(false);
            if (multiNoteMode > 1) {
                setMultiNoteLayout(1);
            }
            if (isSplitMode) {
                if (typeof showToast === 'function') showToast("Markdown preview is active in Split View", "info", 2000);
                return;
            }
            isMarkdown = !isMarkdown;
            updateViewVisibility();
            if (isMarkdown) {
                mdToggleBtn.innerHTML = `<span>✏️ Edit View</span><kbd>${isMacPlatform ? '⌥M' : 'Alt+M'}</kbd>`;
                if (typeof showToast === 'function') showToast("👁️ Markdown Preview Active", "info", 1500);
            } else {
                mdToggleBtn.innerHTML = `<span>👁️ Markdown Preview</span><kbd>${isMacPlatform ? '⌥M' : 'Alt+M'}</kbd>`;
                if (editor) editor.focus();
                if (typeof showToast === 'function') showToast("✏️ Note Editor Active", "info", 1500);
            }
        });
    }

    if (splitToggleBtn) {
        splitToggleBtn.addEventListener('click', () => {
            if (notesHomeOpen) setNotesHome(false);
            if (multiNoteMode > 1) {
                setMultiNoteLayout(1);
            }
            isSplitMode = !isSplitMode;
            if (isSplitMode) {
                splitToggleBtn.innerHTML = `<span>💻 Single View</span><kbd>${isMacPlatform ? '⌥S' : 'Alt+S'}</kbd>`;
                if (mdToggleBtn) {
                    mdToggleBtn.style.opacity = '0.4';
                    mdToggleBtn.style.pointerEvents = 'none';
                }
                if (typeof showToast === 'function') showToast("🌗 Split View Active", "info", 1500);
            } else {
                splitToggleBtn.innerHTML = `<span>🌗 Split View</span><kbd>${isMacPlatform ? '⌥S' : 'Alt+S'}</kbd>`;
                if (mdToggleBtn) {
                    mdToggleBtn.style.opacity = '1';
                    mdToggleBtn.style.pointerEvents = 'auto';
                }
                if (typeof showToast === 'function') showToast("💻 Single View Active", "info", 1500);
            }
            updateViewVisibility();
        });
    }

    // --- Quick Copy Button ---
    if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
            const usePane2 = multiNoteMode === 2 && lastFocusedPane === 2 && multiPane2Editor && multiPaneTabs.pane2;
            const targetTid = usePane2 ? multiPaneTabs.pane2 : activeTabId;
            const targetTab = tabsData[targetTid];
            if (targetTab && targetTab.is_secret && !targetTab.secret_pass) {
                showToast("Unlock this secret tab before copying.", "warning");
                return;
            }
            if (targetTab && targetTab.name && targetTab.name.endsWith('.draw')) {
                showToast("Whiteboards cannot be copied as text — use Export PNG instead.", "info");
                return;
            }
            if (usePane2) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                await copyToClipboard(multiPane2Editor.value, "Note content copied to clipboard!");
            } else {
                if (glitchInterval) stopCipherGlitchAnimation();
                if (editor) await copyToClipboard(editor.value, "Note content copied to clipboard!");
            }
        });
    }

    // --- Direct Share Modal Trigger ---
    if (shareBtn) {
        shareBtn.addEventListener('click', () => {
            if (typeof closeAllDropdowns === 'function') closeAllDropdowns();
            if (isBurnMode || isDuressUnlocked) {
                showToast("Sharing is disabled in this mode.", "warning");
                return;
            }
            if (isPrivateWorkspace()) {
                showPrivateSyncOptions();
                return;
            }
            syncShareExpirySelectFromState();
            updateShareLinks();
            if (shareModal) shareModal.classList.remove('hidden');
        });
    }

    if (copyEditLink) copyEditLink.addEventListener('click', () => {
        if (isReadOnly) return;
        if (shareEditLink && shareEditLink.value) copyToClipboard(shareEditLink.value, "Full Access link copied!");
    });
    if (copyViewLink) copyViewLink.addEventListener('click', () => shareViewLink && shareViewLink.value && copyToClipboard(shareViewLink.value, "Read-Only link copied!"));

    // --- Self-Destruct Burn Notes ---
    const burnLinkModal = document.getElementById('burn-link-modal');
    const closeBurnModal = document.getElementById('close-burn-modal');
    const burnNoteUrlInput = document.getElementById('burn-note-url-input');
    const copyBurnUrlBtn = document.getElementById('copy-burn-url-btn');
    const burnCopyFeedback = document.getElementById('burn-copy-feedback');
    const burnClearNoteBtn = document.getElementById('burn-clear-note-btn');
    const doneBurnModalBtn = document.getElementById('done-burn-modal-btn');

    function openBurnLinkModal(url, isWholeNote, copiedOk = true) {
        if (!burnLinkModal) return;
        if (burnNoteUrlInput) {
            burnNoteUrlInput.value = url;
        }
        if (burnCopyFeedback) {
            burnCopyFeedback.innerText = copiedOk ? "🔥 Link copied to your clipboard!" : "Click Copy or press Ctrl+C / Cmd+C to copy";
            burnCopyFeedback.style.color = copiedOk ? "#00fff9" : "#ffb000";
        }
        if (burnClearNoteBtn) {
            burnClearNoteBtn.style.display = (isWholeNote && !isReadOnly && !isBurnMode && !isDuressUnlocked) ? 'inline-block' : 'none';
        }
        burnLinkModal.classList.remove('hidden');
        if (burnNoteUrlInput) {
            burnNoteUrlInput.focus();
            burnNoteUrlInput.select();
        }
    }

    if (closeBurnModal) closeBurnModal.addEventListener('click', () => burnLinkModal && burnLinkModal.classList.add('hidden'));
    if (doneBurnModalBtn) doneBurnModalBtn.addEventListener('click', () => burnLinkModal && burnLinkModal.classList.add('hidden'));

    if (copyBurnUrlBtn) {
        copyBurnUrlBtn.addEventListener('click', async () => {
            if (!burnNoteUrlInput || !burnNoteUrlInput.value) return;
            const success = await copyToClipboard(burnNoteUrlInput.value, "🔥 Burn Link Copied!");
            if (burnCopyFeedback) {
                burnCopyFeedback.innerText = success ? "✅ Copied to clipboard!" : "Press Ctrl+C / Cmd+C to copy";
                burnCopyFeedback.style.color = success ? "#00ff66" : "#ffb000";
            }
        });
    }

    if (burnClearNoteBtn) {
        burnClearNoteBtn.addEventListener('click', () => {
            if (isReadOnly || isBurnMode || isDuressUnlocked) return;
            if (tabsData[activeTabId] && tabsData[activeTabId].is_secret && !tabsData[activeTabId].secret_pass) return;
            if (glitchInterval) stopCipherGlitchAnimation();
            if (editor) editor.value = '';
            if (activeTabId && tabsData[activeTabId]) {
                tabsData[activeTabId].content = '';
                if (tabsData[activeTabId].name && tabsData[activeTabId].name.endsWith('.draw')) {
                    loadWhiteboardFromTab('');
                }
                dirtyTabIds.add(activeTabId);
                tabsContentDirty = true;
            }
            if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                multiPane2Editor.value = '';
                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
            }
            if (isMarkdown || isSplitMode) updatePreview();
            updateHUD(editor);
            broadcastLocalSync({
                type: 'tab_content',
                tid: activeTabId,
                content: '',
                senderId: myDeviceId
            });
            if (typeof saveWorkspace === 'function') saveWorkspace();
            showToast("Note content erased from active tab.", "info");
            if (burnLinkModal) burnLinkModal.classList.add('hidden');
        });
    }

    if (burnBtn) {
        burnBtn.addEventListener('click', async () => {
            if (isBurnMode || isDuressUnlocked) {
                showToast("Burn notes cannot be created in this mode.", "warning");
                return;
            }
            if (tabsData[activeTabId] && tabsData[activeTabId].is_secret && !tabsData[activeTabId].secret_pass) {
                showToast("Unlock this secret tab before creating a burn note.", "warning");
                return;
            }
            if (glitchInterval) stopCipherGlitchAnimation();
            if (isPrivateWorkspace()) {
                showToast("Burn links require a synced workspace. No link was created.", 'info');
                return;
            }
            connectCloud();
            if (!db || !navigator.onLine) {
                showToast("Burn Notes require an active internet connection.", "error");
                return;
            }
            if (typeof CryptoJS === 'undefined' || !QP) {
                showToast("Encryption engine unavailable. Refusing to send unencrypted burn note.", "error", 5000);
                return;
            }
            let content = '';
            let selection = '';
            let start = 0;
            let end = 0;

            if (tabsData[activeTabId] && tabsData[activeTabId].name && tabsData[activeTabId].name.endsWith('.draw')) {
                content = tabsData[activeTabId].content || '';
            } else if (editor) {
                start = editor.selectionStart;
                end = editor.selectionEnd;
                selection = (start !== undefined && end !== undefined && start !== end) ? editor.value.substring(start, end) : '';
                content = selection || editor.value;
            }
            
            if (!content || !content.trim()) {
                showToast("Nothing to burn! Write something first.", 'error');
                return;
            }

            try {
                showToast("🔥 Creating self-destruct note...", "info", 1500);
                const burnId = 'b2' + generateCryptoRandom(24);
                const burnKey = generateCryptoRandom(32);
                const encryptedContent = QP.sealFast('QPBRN1:' + content, burnKey, 'burn');
                if (!encryptedContent) throw new Error('Could not encrypt note');
                const secret = writeCredential('burn',burnId,burnKey);
                const id = 'burn_' + commitment(secret);
                const burnWrite = db.batch();
                addReceipt(burnWrite,id,secret);
                burnWrite.set(db.collection('burn_notes').doc(id),{
                    content: encryptedContent,
                    created_at: firebase.firestore.FieldValue.serverTimestamp()
                });
                await burnWrite.commit();
                const burnUrl = `${getAppBaseUrl()}?burn=${encodeURIComponent(burnId)}#${burnKey}`;
                
                const copiedOk = await copyToClipboard(burnUrl, "Burn link copied. It expires in 24 hours or on first opening.");
                
                if (selection && editor && !isReadOnly && !isBurnMode && !isDuressUnlocked) {
                    insertTextPreservingUndo(editor, start, end, '');
                    if (activeTabId && tabsData[activeTabId]) {
                        tabsData[activeTabId].content = editor.value;
                        dirtyTabIds.add(activeTabId);
                        tabsContentDirty = true;
                    }
                    if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor) {
                        if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                        multiPane2Editor.value = editor.value;
                        if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                    }
                    if (isMarkdown || isSplitMode) updatePreview();
                    updateHUD(editor);
                    broadcastLocalSync({
                        type: 'tab_content',
                        tid: activeTabId,
                        content: editor.value,
                        senderId: myDeviceId
                    });
                    if (typeof saveWorkspace === 'function') saveWorkspace();
                }

                // Display the Burn Note Modal with the URL, copy button, and clear options
                openBurnLinkModal(burnUrl, !selection && !isReadOnly, copiedOk);
            } catch (e) {
                console.error("Burn note link generation error:", e);
                showToast("Failed to create burn link.", 'error');
            }
        });
    }

    // --- Instant Burn Workspace Right Away ---
    async function instantBurnWorkspace() {
        if (!currentToken || isBurnMode || isReadOnly || isDuressUnlocked) return;

        const confirmed = await showCustomConfirm(
            "💥 Burn Workspace Right Away?",
            "This removes the workspace from this browser and attempts to remove live relay data for synced workspaces. Copies, downloads, and retained backups may remain. You cannot undo this in Quick-Pad."
        );
        if (!confirmed) return;

        showToast("🔥 Shredding workspace data...", "warning", 2000);

        try {
            const tokenToBurn = currentToken;
            if (isPrivateWorkspace()) broadcastLocalSync({ type: 'private_workspace_burned' });
            if (db && tokenToBurn) {
                const complete = await purgeWorkspaceCloudData();
                if (!complete) {
                    showToast("Burn incomplete: some cloud data could not be removed. Keep this tab open and try again.", 'error', 8000);
                    return;
                }
            }
            teardownBurnedWorkspace(
                tokenToBurn,
                "This workspace was burned. Its live tabs, strokes, and keys were removed from the workspace. Host backups may keep older copies for their retention period."
            );
        } catch (err) {
            console.error("Instant burn error:", err);
            showToast("Failed to burn workspace.", "error");
        }
    }

    if (instantBurnBtn) {
        instantBurnBtn.addEventListener('click', instantBurnWorkspace);
    }

    async function fetchBurnNote(tokenKey) {
        try {
            connectCloud();
            if (!db) {
                if (editor) editor.value = "Database connection unavailable. Please check your internet connection.";
                return;
            }

            const key = window.location.hash.slice(1);
            if (!/^b2[A-Za-z0-9]{24}$/.test(tokenKey) || !/^[A-Za-z0-9]{32}$/.test(key)) {
                editor.value = 'This burn link is incomplete or retired. Ask the sender for a new link.';
                return;
            }
            if (!QP || typeof CryptoJS === 'undefined') {
                editor.value = 'Encryption unavailable. Reconnect and reload.';
                return;
            }
            const secret = writeCredential('burn',tokenKey,key);
            const id = 'burn_' + commitment(secret);
            const docRef = db.collection('burn_notes').doc(id);
            const result = await db.runTransaction(async tx => {
                const snap = await tx.get(docRef);
                if (!snap.exists) return {status:'missing'};
                const dec = QP.openFast(snap.data().content,key,'burn');
                if (!dec || !dec.startsWith('QPBRN1:')) return {status:'bad_key'};
                addReceipt(tx,id,secret);
                tx.set(docRef,{consumed:true});
                return {status:'ok',content:dec.slice(7)};
            });

            if (result.status === 'ok') {
                if (editor) {
                    editor.value = result.content;
                    editor.style.color = '';
                }
                showToast("Burn note opened. The live copy was removed.", 'error', 7000);
            } else if (result.status === 'missing_key' || result.status === 'bad_key') {
                if (editor) {
                    editor.value = "🔒 Missing or invalid decryption key.\n\nThis self-destruct note was NOT destroyed because the full decryption link (#key fragment) was missing or invalid. Please reopen the complete URL.";
                    editor.style.color = "#ffb000";
                }
                showToast("Invalid or missing decryption key — note was preserved.", "warning", 6000);
            } else if (result.status === 'no_crypto') {
                if (editor) {
                    editor.value = "⚠️ Decryption engine unavailable. Reload the page with an active connection — the note was NOT destroyed.";
                    editor.style.color = "#ffb000";
                }
                showToast("Encryption library failed to load — note was preserved.", "error", 6000);
            } else {
                if (editor) {
                    editor.value = "🔥 Note not found or already burned.\n\nThis self-destruct note has already been opened and permanently destroyed from the server.";
                    editor.style.color = "#ff4d6d";
                }
                showToast("This burn note has already been opened and destroyed.", "error", 6000);
            }
            updatePreview();
        } catch (e) {
            console.error("Error retrieving burn note:", e);
            if (editor) editor.value = "This burn link may be expired, already opened or unavailable. Check the complete link and connection.";
        }
    }

    // --- Action Bar Triggers ---
    if (newBtn) {
        newBtn.addEventListener('click', createNewWorkspace);
    }

    if (timerBtn) {
        timerBtn.addEventListener('click', async () => {
            if (isPrivateWorkspace()) {
                showToast('Timed burn is only available in synced workspaces.', 'info');
                return;
            }
            if (isReadOnly || isBurnMode || isDuressUnlocked) {
                showToast("Cannot change auto-destruct timer in this mode.", "warning");
                return;
            }
            const mins = await showCustomPrompt("Auto-Destruct Timer", "Enter minutes (1–43200, or 0 to disable). Cleanup needs an open Quick-Pad tab and a connection for synced spaces. It cannot erase copies or backups.", "15");
            if (mins === null) return;
            const trimmed = String(mins).trim();
            if (!/^\d+$/.test(trimmed)) {
                showToast("Please enter a whole number of minutes (0 to disable).", "error");
                return;
            }
            const parsed = parseInt(trimmed, 10);
            if (parsed > 43200) {
                showToast("Maximum timer duration is 43,200 minutes (30 days).", "warning");
                return;
            }
            if (parsed > 0) {
                timerMinutes = parsed;
                timerBtn.innerHTML = `⏳ ${parsed}m`;
                saveWorkspace();
                showToast(`Auto-destruct set for ${parsed} minutes`, 'info');
            } else {
                timerMinutes = null;
                if (countdownInterval) {
                    clearInterval(countdownInterval);
                    countdownInterval = null;
                }
                try {
                    if (db && currentToken) {
                        await liveWriter().set({ expires_at: null }, { merge: true });
                    }
                } catch (e) {
                    showToast("Failed to clear cloud timer.", "error");
                    return;
                }
                timerBtn.innerHTML = '⏳ Set Self-Destruct Timer';
                if (hudTimerBadge) hudTimerBadge.classList.add('hidden');
                showToast("Auto-destruct timer disabled", 'info');
            }
        });
    }


    if (infoBtn) infoBtn.addEventListener('click', () => {
        if (typeof closeAllDropdowns === 'function') closeAllDropdowns();
        if (infoModal) infoModal.classList.remove('hidden');
    });

    // Zen Mode
    if (zenBtn) zenBtn.addEventListener('click', () => {
        if (notesHomeOpen) setNotesHome(false);
        document.body.classList.add('zen-mode');
        requestAnimationFrame(() => {
            if (typeof updateAllVisiblePeerCursors === 'function') updateAllVisiblePeerCursors();
            if (isFocusMode) scheduleFocusDimmingUpdate();
        });
    });
    if (zenExitBtn) zenExitBtn.addEventListener('click', () => {
        document.body.classList.remove('zen-mode');
        requestAnimationFrame(() => {
            if (typeof updateAllVisiblePeerCursors === 'function') updateAllVisiblePeerCursors();
            if (isFocusMode) scheduleFocusDimmingUpdate();
        });
    });

    // --- Merge Conflict Resolution ---
    if (closeMerge) closeMerge.addEventListener('click', () => {
        if (mergeModal) mergeModal.classList.add('hidden');
        activeMergeTabId = null;
    });

    function showMergeModal(tid, serverText, localText) {
        activeMergeTabId = tid;
        if (mergeServerText) mergeServerText.value = serverText;
        if (mergeLocalText) mergeLocalText.value = localText;
        if (mergeFinalText) mergeFinalText.value = localText;
        if (mergeModal) mergeModal.classList.remove('hidden');
    }

    if (btnMergeApprove) {
        btnMergeApprove.addEventListener('click', () => {
            if (!activeMergeTabId || !tabsData[activeMergeTabId] || !mergeFinalText) return;
            const mergedContent = mergeFinalText.value;
            tabsData[activeMergeTabId].content = mergedContent;
            lastSyncedServerTabs[activeMergeTabId] = { content: mergedContent };
            dirtyTabIds.add(activeMergeTabId);
            tabsContentDirty = true;
            
            if (activeMergeTabId === activeTabId && editor) {
                if (glitchInterval) stopCipherGlitchAnimation();
                editor.value = mergedContent;
                if (isMarkdown || isSplitMode) updatePreview();
                updateHUD(editor);
            }
            if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeMergeTabId && multiPane2Editor) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                multiPane2Editor.value = mergedContent;
                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                if (lastFocusedPane === 2) updateHUD(multiPane2Editor);
            }
            broadcastLocalSync({
                type: 'tab_content',
                tid: activeMergeTabId,
                content: mergedContent,
                senderId: myDeviceId
            });
            saveWorkspace();
            if (mergeModal) mergeModal.classList.add('hidden');
            activeMergeTabId = null;
            showToast("Conflict merged successfully", 'success');
        });
    }

    // --- Zero-Knowledge & Privacy Inspector Engine ---
    function updatePrivacyInspector() {
        if (!privacyInspectorModal || privacyInspectorModal.classList.contains('hidden')) return;
        const activeTab = tabsData[activeTabId];
        const isDraw = !!(activeTab && activeTab.name && activeTab.name.endsWith('.draw'));
        const isLockedSecret = !!(activeTab && activeTab.is_secret && !activeTab.secret_pass);
        const isUnlockedSecret = !!(activeTab && activeTab.is_secret && activeTab.secret_pass);

        // 1. Get current active note plaintext (never inspect scrambled glitch animation text)
        let plain = '';
        let plainDisplay = '';
        if (isLockedSecret) {
            plainDisplay = '[🔒 Locked Secret Tab — Encrypted in RAM & Cloud. Unlock with tab password to inspect plaintext.]';
        } else if (isDraw) {
            const drawLen = (activeTab && activeTab.content) ? activeTab.content.length : 0;
            plain = activeTab && activeTab.content ? activeTab.content : '';
            plainDisplay = drawLen > 0
                ? `[HTML5 Canvas Drawing: Base64 Encrypted Image (${drawLen} characters)]`
                : '[Blank Neon Whiteboard Canvas]';
        } else {
            plain = glitchInterval
                ? (currentGlitchOriginal || '')
                : ((editor ? editor.value : '') || (activeTab ? activeTab.content : '') || '');
            plainDisplay = plain.trim()
                ? (plain.length > 8000 ? plain.slice(0, 8000) + '\n... [truncated for display]' : plain)
                : '(Note is currently empty - start typing to see live AES encryption)';
        }

        if (inspectorPlaintextView) inspectorPlaintextView.innerText = plainDisplay;
        if (inspectorPlainLength) {
            inspectorPlainLength.innerText = isLockedSecret ? 'Locked' : `${plain.length} chars`;
        }

        // 2. Extract actual last wire ciphertext or compute real AES-256 ciphertext (never fabricate fake ciphertext/salt)
        let ciphertext = '';
        let cipherNote = '';
        const cachedWire = (activeTabId && lastWireCiphertext && lastWireCiphertext[activeTabId]) ? lastWireCiphertext[activeTabId] : '';
        if (isLockedSecret) {
            ciphertext = cachedWire || (activeTab && activeTab.encrypted_blob) || '';
            if (!ciphertext) cipherNote = '(Locked secret tab ciphertext awaiting cloud sync)';
        } else if (cachedWire && !dirtyTabIds.has(activeTabId)) {
            ciphertext = cachedWire;
        } else if (vaultPassword && typeof CryptoJS !== 'undefined' && QP) {
            try {
                if (isUnlockedSecret) {
                    // Secret tabs travel directly as QPSEC2:QPV3P (passphrase-derived), never double-wrapped in the vault key.
                    ciphertext = encryptSecretTabContent(plain, activeTab.secret_pass) || (activeTab && activeTab.encrypted_blob) || '';
                    if (!ciphertext) cipherNote = '(Secret tab ciphertext pending next encrypted save)';
                } else {
                    const innerPayload = plain.trim() ? plain : 'QuickPad Zero-Knowledge Handshake Verification';
                    ciphertext = sealWorkspaceContent(innerPayload) || '';
                }
            } catch (e) {
                cipherNote = '[Error generating AES-256 cipher stream]';
            }
        } else {
            cipherNote = '(Encryption engine unavailable or no active vault key)';
        }

        const cipherDisplay = ciphertext
            ? (ciphertext.length > 8000 ? ciphertext.slice(0, 8000) + '\n... [truncated for display]' : ciphertext)
            : cipherNote;

        if (inspectorCiphertextView) inspectorCiphertextView.innerText = cipherDisplay;
        if (inspectorCipherLength) {
            inspectorCipherLength.innerText = ciphertext
                ? `${ciphertext.length} bytes${isUnlockedSecret ? ' (QPV3P Secret)' : ''}`
                : 'N/A';
        }

        // 3. Real envelope parameters from the actual ciphertext on the wire
        let saltHex = 'Unavailable (no active ciphertext)';
        let cipherSampleHex = 'Unavailable';
        let cipherFormat = 'None';
        const hexBytes = (u8) => Array.from(u8).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' 0x');

        if (ciphertext && typeof ciphertext === 'string') {
            try {
                let body = ciphertext;
                let nested = false;
                if (body.startsWith('QPSEC2:')) { body = body.slice(7); nested = true; }
                if (body.startsWith('QPV3S:') || body.startsWith('QPV3P:')) {
                    const isPass = body.startsWith('QPV3P:');
                    const parts = body.slice(6).split(':');
                    const offset = isPass ? 1 : 0;
                    const saltBytes = new Uint8Array(base64ToArrayBuffer(parts[offset]));
                    const ivBytes = new Uint8Array(base64ToArrayBuffer(parts[offset + 1]));
                    const ctBytes = new Uint8Array(base64ToArrayBuffer(parts[offset + 2]));
                    cipherFormat = isPass
                        ? `QPV3P — PBKDF2-SHA256 (${parts[0]} iterations) + AES-256-CBC + HMAC-SHA256`
                        : 'QPV3S — SHA-512 key schedule + AES-256-CBC + HMAC-SHA256';
                    if (nested) cipherFormat = 'Nested ' + cipherFormat;
                    saltHex = '0x' + hexBytes(saltBytes);
                    cipherSampleHex = 'IV 0x' + hexBytes(ivBytes) + ` · ${ctBytes.length} byte payload`;
                } else if (ciphertext.startsWith('U2FsdGVkX1')) {
                    const binStr = atob(ciphertext);
                    const bytes = new Uint8Array(binStr.length);
                    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
                    cipherFormat = 'Legacy OpenSSL — EVP_BytesToKey(MD5, 1 iteration)';
                    if (bytes.length >= 16) saltHex = '0x' + hexBytes(bytes.slice(8, 16));
                    if (bytes.length > 16) {
                        cipherSampleHex = '0x' + hexBytes(bytes.slice(16, Math.min(28, bytes.length))) + `... (${bytes.length - 16} bytes payload)`;
                    }
                }
            } catch (err) {
                saltHex = 'Unavailable';
                cipherSampleHex = 'Unable to parse bytes';
            }
        }

        if (inspectorSaltHex) inspectorSaltHex.innerText = saltHex;
        if (inspectorCipherHex) inspectorCipherHex.innerText = cipherSampleHex;
        lastCipherFormat = cipherFormat;
        if (inspectorFormatLabel) inspectorFormatLabel.innerText = cipherFormat;
    }

    function openPrivacyInspector() {
        if (!privacyInspectorModal) return;
        if (typeof closeAllDropdowns === 'function') closeAllDropdowns();
        if (typeof closeVoiceMaskModal === 'function' && voiceMaskModal && !voiceMaskModal.classList.contains('hidden')) {
            closeVoiceMaskModal();
        }
        allModals.forEach(m => m && m.classList.add('hidden'));

        privacyInspectorModal.classList.remove('hidden');
        updatePrivacyInspector();
    }

    if (privacyInspectorBtn) {
        privacyInspectorBtn.addEventListener('click', openPrivacyInspector);
        privacyInspectorBtn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openPrivacyInspector();
            }
        });
    }
    if (closePrivacyInspector) closePrivacyInspector.addEventListener('click', () => privacyInspectorModal && privacyInspectorModal.classList.add('hidden'));

    const brandBadgeEl = document.querySelector('.brand-badge');
    if (brandBadgeEl && brandBadgeEl !== privacyInspectorBtn) {
        brandBadgeEl.style.cursor = 'pointer';
        brandBadgeEl.addEventListener('click', openPrivacyInspector);
    }

    if (copyInspectionLogBtn) {
        copyInspectionLogBtn.addEventListener('click', async () => {
            const activeTab = tabsData[activeTabId];
            const isDraw = !!(activeTab && activeTab.name && activeTab.name.endsWith('.draw'));
            const isLockedSecret = !!(activeTab && activeTab.is_secret && !activeTab.secret_pass);
            const isUnlockedSecret = !!(activeTab && activeTab.is_secret && activeTab.secret_pass);
            const plainLen = isLockedSecret
                ? 0
                : (isDraw ? ((activeTab && activeTab.content) ? activeTab.content.length : 0) : ((glitchInterval ? currentGlitchOriginal : (editor ? editor.value : '')) || '').length);

            let ciphertext = (activeTabId && lastWireCiphertext && lastWireCiphertext[activeTabId]) ? lastWireCiphertext[activeTabId] : '';
            if (!ciphertext && isLockedSecret && activeTab && activeTab.encrypted_blob) {
                ciphertext = activeTab.encrypted_blob;
            } else if (!ciphertext && vaultPassword && typeof CryptoJS !== 'undefined' && QP) {
                try {
                    const plain = isDraw ? (activeTab.content || '') : ((glitchInterval ? currentGlitchOriginal : (editor ? editor.value : '')) || 'QuickPad Audit');
                    ciphertext = isUnlockedSecret
                        ? (encryptSecretTabContent(plain, activeTab.secret_pass) || (activeTab && activeTab.encrypted_blob) || '')
                        : (sealWorkspaceContent(plain) || '');
                } catch (e) {}
            }

            const salt = inspectorSaltHex ? inspectorSaltHex.innerText : 'Unavailable';
            const timestamp = new Date().toISOString();
            const hashLen = window.location.hash ? Math.max(0, window.location.hash.length - 1) : 0;
            const redactedFragment = hashLen > 0
                ? `#[REDACTED — ${hashLen} chars, kept strictly in client browser URL hash]`
                : '#[No hash key in URL]';

            const logReport = `=====================================================
QUICKPAD ZERO-KNOWLEDGE CRYPTOGRAPHIC AUDIT REPORT
=====================================================
Timestamp: ${timestamp}
Workspace Token: ${currentToken}
Decryption Key Storage: Client URL Hash (${redactedFragment})
Key Isolation Standard: RFC 3986 §3.5 (Never sent across HTTP/WS)
Encryption Standard: ${isUnlockedSecret || isLockedSecret ? 'QPSEC2 / QPV3P (PBKDF2-SHA256 + AES-256-CBC + HMAC-SHA256)' : 'QPV3S (SHA-512 + AES-256-CBC + HMAC-SHA256)'}
Envelope: ${lastCipherFormat}
Random Derivation Salt: ${salt}
Active Document Type: ${isDraw ? 'Neon Whiteboard Canvas (.draw)' : (activeTab ? activeTab.name : 'Text Note')}

[PLAIN-TEXT METADATA (REDACTED FOR SAFETY)]
Local RAM Payload Length: ${isLockedSecret ? 'Locked (0 bytes decrypted)' : `${plainLen} characters (omitted from exported log)`}

[ACTUAL WIRE CIPHERTEXT SENT TO SERVER]
${ciphertext ? (ciphertext.substring(0, 200) + (ciphertext.length > 200 ? '...' : '')) : '(No ciphertext generated yet)'}

[SECURITY AUDIT VERIFICATION]
1. Note bodies and tab names sent to relay: ciphertext only (0 plaintext bytes)
2. Integrity: HMAC-SHA256 verified before every decryption
3. Key Access: Client-Side Only (Redacted from Audit Export)
4. Metadata still visible to the relay: workspace id, timestamps, tab count,
   collaborator display name, avatar and cursor position.
=====================================================`;

            await copyToClipboard(logReport, "Redacted Cryptographic Audit Log copied to clipboard!");
        });
    }

    // --- Universal Modal Backdrop & Escape Dismissal ---
    const allModals = [infoModal, shareModal, profileModal, mergeModal, cmdPaletteModal, customDialogModal, collaboratorsModal, duressModal, stegModal, wormholeModal, privacyInspectorModal, cardExportModal, voiceMaskModal, burnLinkModal, shortcutsModal, noteShareModal];

    allModals.forEach(modal => {
        if (!modal) return;
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                modal.classList.add('hidden');
                if (modal === mergeModal) activeMergeTabId = null;
                if (modal === voiceMaskModal && typeof closeVoiceMaskModal === 'function') {
                    closeVoiceMaskModal();
                }
                if (modal === stegModal && typeof closeStegModalClean === 'function') {
                    closeStegModalClean();
                }
                if (modal === noteShareModal && typeof closeNoteShareModal === 'function') {
                    closeNoteShareModal();
                }
                if (modal === customDialogModal && customDialogResolve) {
                    if (dialogInput?.type === 'password') dialogInput.value = '';
                    customDialogResolve(null);
                    customDialogResolve = null;
                }
            }
        });
    });

    if (closeInfo) closeInfo.addEventListener('click', () => infoModal && infoModal.classList.add('hidden'));
    if (closeShare) closeShare.addEventListener('click', () => shareModal && shareModal.classList.add('hidden'));
    if (closeProfile) closeProfile.addEventListener('click', () => profileModal && profileModal.classList.add('hidden'));
    if (closeCollaborators) closeCollaborators.addEventListener('click', () => collaboratorsModal && collaboratorsModal.classList.add('hidden'));
    if (closeCardModal) closeCardModal.addEventListener('click', () => cardExportModal && cardExportModal.classList.add('hidden'));
    if (closeVoiceMask) closeVoiceMask.addEventListener('click', () => { if (typeof closeVoiceMaskModal === 'function') closeVoiceMaskModal(); });
    const closeCmdPaletteBtn = document.getElementById('close-cmd-palette');
    if (closeCmdPaletteBtn) closeCmdPaletteBtn.addEventListener('click', () => { if (typeof closeCmdPalette === 'function') closeCmdPalette(); else if (cmdPaletteModal) cmdPaletteModal.classList.add('hidden'); });

    // --- Find & Replace Engine ---
    let currentFindMatches = [];
    let currentMatchIndex = -1;

    function isActiveTabSearchable() {
        const activeTab = tabsData[activeTabId];
        if (!activeTab) return true;
        if (activeTab.is_secret && !activeTab.secret_pass) return false;
        if (activeTab.name && activeTab.name.endsWith('.draw')) return false;
        return true;
    }

    // Match the original text. Lowercasing it first can change UTF-16 offsets.
    function literalSearchPattern(query) {
        const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(escapedQuery, 'giu');
    }

    function findTextRanges(text, query) {
        if (!query) return [];
        return Array.from(text.matchAll(literalSearchPattern(query)), match => ({
            start: match.index, end: match.index + match[0].length
        }));
    }

    function executeFind(jumpToNext = true, options = {}) {
        const { resetIndex = false, stealFocus = false } = options;
        if (!findInput || !editor) return;
        if (!isActiveTabSearchable()) {
            currentFindMatches = [];
            currentMatchIndex = -1;
            if (findMatchCount) findMatchCount.innerText = "0/0";
            return;
        }
        if (glitchInterval) stopCipherGlitchAnimation();
        const query = findInput.value;
        if (!query) {
            currentFindMatches = [];
            currentMatchIndex = -1;
            if (findMatchCount) findMatchCount.innerText = "0/0";
            return;
        }

        currentFindMatches = findTextRanges(editor.value, query);
        if (currentFindMatches.length === 0) {
            currentMatchIndex = -1;
            if (findMatchCount) findMatchCount.innerText = "0/0";
        } else {
            if (resetIndex || currentMatchIndex < 0 || currentMatchIndex >= currentFindMatches.length) {
                currentMatchIndex = 0;
            } else if (jumpToNext) {
                currentMatchIndex = (currentMatchIndex + 1) % currentFindMatches.length;
            } else {
                currentMatchIndex = (currentMatchIndex - 1 + currentFindMatches.length) % currentFindMatches.length;
            }
            highlightCurrentMatch(stealFocus);
        }
    }

    function highlightCurrentMatch(stealFocus = false) {
        if (currentMatchIndex < 0 || currentMatchIndex >= currentFindMatches.length || !editor) return;
        const match = currentFindMatches[currentMatchIndex];
        if (findMatchCount) findMatchCount.innerText = `${currentMatchIndex + 1}/${currentFindMatches.length}`;
        const prevActive = document.activeElement;
        const prevSelStart = (prevActive && (prevActive === findInput || prevActive === replaceInput)) ? prevActive.selectionStart : null;
        const prevSelEnd = (prevActive && (prevActive === findInput || prevActive === replaceInput)) ? prevActive.selectionEnd : null;

        try {
            editor.setSelectionRange(match.start, match.end);
            // Scroll editor so the matched line is centered without stealing focus from find/replace inputs
            if (typeof getCaretCoordinates === 'function') {
                const coords = getCaretCoordinates(editor, match.start);
                if (coords && typeof coords.localTop === 'number') {
                    const targetScroll = Math.max(0, coords.localTop - Math.floor(editor.clientHeight * 0.35));
                    editor.scrollTop = targetScroll;
                }
            }
        } catch (e) {}

        if (stealFocus) {
            editor.focus();
        } else if (prevActive && (prevActive === findInput || prevActive === replaceInput) && document.activeElement !== prevActive) {
            prevActive.focus({ preventScroll: true });
            if (prevSelStart !== null && prevSelEnd !== null) {
                try { prevActive.setSelectionRange(prevSelStart, prevSelEnd); } catch (e) {}
            }
        }
    }

    function toggleFindBar() {
        if (!findReplaceBar || !editor) return;
        if (glitchInterval) stopCipherGlitchAnimation();
        const opening = findReplaceBar.classList.contains('hidden');
        if (opening && !isActiveTabSearchable()) {
            showToast("Find & Replace is only available for unlocked text notes.", "info");
            return;
        }
        findReplaceBar.classList.toggle('hidden');
        if (!findReplaceBar.classList.contains('hidden')) {
            const selected = editor.value.substring(editor.selectionStart, editor.selectionEnd);
            if (selected && !selected.includes('\n') && findInput) findInput.value = selected;
            if (findInput) {
                findInput.focus();
                findInput.select();
            }
            executeFind(true, { resetIndex: true, stealFocus: false });
        } else {
            editor.focus();
        }
    }

    if (findToggleBtn) findToggleBtn.addEventListener('click', toggleFindBar);
    if (findCloseBtn) findCloseBtn.addEventListener('click', () => {
        if (findReplaceBar) findReplaceBar.classList.add('hidden');
        if (editor) editor.focus();
    });

    if (findInput) {
        findInput.addEventListener('input', () => executeFind(true, { resetIndex: true, stealFocus: false }));
        findInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                executeFind(!e.shiftKey, { resetIndex: false, stealFocus: false });
            }
        });
    }

    if (findNextBtn) findNextBtn.addEventListener('click', () => executeFind(true, { resetIndex: false, stealFocus: false }));
    if (findPrevBtn) findPrevBtn.addEventListener('click', () => executeFind(false, { resetIndex: false, stealFocus: false }));

    if (replaceBtn) {
        replaceBtn.addEventListener('click', () => {
            if (isReadOnly || isBurnMode || !editor || editor.readOnly || !isActiveTabSearchable()) return;
            if (glitchInterval) stopCipherGlitchAnimation();
            const query = findInput ? findInput.value : '';
            if (!query || !replaceInput) return;

            if (currentMatchIndex < 0 || currentMatchIndex >= currentFindMatches.length) {
                executeFind(true, { resetIndex: true, stealFocus: false });
                if (currentMatchIndex < 0 || currentMatchIndex >= currentFindMatches.length) return;
            }

            let match = currentFindMatches[currentMatchIndex];
            // Guard against stale match ranges if editor was edited while Find bar stayed open
            if (match.end - match.start !== query.length || !literalSearchPattern(query).test(editor.value.slice(match.start, match.end))) {
                executeFind(true, { resetIndex: true, stealFocus: false });
                if (currentMatchIndex < 0 || currentMatchIndex >= currentFindMatches.length) return;
                match = currentFindMatches[currentMatchIndex];
            }

            const repl = replaceInput.value;
            insertTextPreservingUndo(editor, match.start, match.end, repl);
            const nextSearchPos = match.start + repl.length;
            if (tabsData[activeTabId]) {
                tabsData[activeTabId].content = editor.value;
                dirtyTabIds.add(activeTabId);
                tabsContentDirty = true;
            }
            if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor && multiPane2Editor.value !== editor.value) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                multiPane2Editor.value = editor.value;
                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
            }
            if (isMarkdown || isSplitMode) updatePreview();
            updateHUD(editor);
            broadcastLocalSync({
                type: 'tab_content',
                tid: activeTabId,
                content: editor.value,
                senderId: myDeviceId
            });
            // Recompute matches and select the first match at or after nextSearchPos
            currentFindMatches = findTextRanges(editor.value, query);
            if (currentFindMatches.length === 0) {
                currentMatchIndex = -1;
                if (findMatchCount) findMatchCount.innerText = "0/0";
            } else {
                const nextIdx = currentFindMatches.findIndex(m => m.start >= nextSearchPos);
                currentMatchIndex = nextIdx !== -1 ? nextIdx : 0;
                highlightCurrentMatch(false);
            }
            saveWorkspace();
        });
    }

    if (replaceAllBtn) {
        replaceAllBtn.addEventListener('click', () => {
            if (isReadOnly || isBurnMode || !findInput || !editor || editor.readOnly || !replaceInput || !isActiveTabSearchable()) return;
            if (glitchInterval) stopCipherGlitchAnimation();
            const query = findInput.value;
            if (!query) return;
            const repl = replaceInput.value;
            const regex = literalSearchPattern(query);
            let count = 0;
            const newValue = editor.value.replace(regex, () => {
                count++;
                return repl;
            });
            if (count === 0) {
                showToast("No matches found to replace.", "info");
                return;
            }
            insertTextPreservingUndo(editor, 0, editor.value.length, newValue);
            if (tabsData[activeTabId]) {
                tabsData[activeTabId].content = editor.value;
                dirtyTabIds.add(activeTabId);
                tabsContentDirty = true;
            }
            if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor && multiPane2Editor.value !== editor.value) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                multiPane2Editor.value = editor.value;
                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
            }
            if (isMarkdown || isSplitMode) updatePreview();
            updateHUD(editor);
            broadcastLocalSync({
                type: 'tab_content',
                tid: activeTabId,
                content: editor.value,
                senderId: myDeviceId
            });
            executeFind(true, { resetIndex: true, stealFocus: false });
            saveWorkspace();
            showToast(`Replaced ${count} occurrence${count === 1 ? '' : 's'}`, 'success');
        });
    }

    // --- File Export & Import Engine ---
    function downloadFile(filename, content, type = 'text/plain') {
        const blob = new Blob([content], { type: `${type};charset=utf-8` });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => {
            try { URL.revokeObjectURL(url); } catch (e) {}
        }, 4000);
        showToast(`Downloaded ${filename}`, 'success');
    }

    if (exportMdBtn) {
        exportMdBtn.addEventListener('click', () => {
            if (glitchInterval) stopCipherGlitchAnimation();
            const tab = tabsData[activeTabId] || { name: 'note.md' };
            if (tab.is_secret && !tab.secret_pass) {
                showToast("Unlock this secret tab before exporting.", "warning");
                return;
            }
            if (tab.name && tab.name.endsWith('.draw')) {
                showToast("Use the Whiteboard PNG export or PNG Card exporter for .draw canvases.", "info");
                return;
            }
            const fname = tab.name.endsWith('.md') ? tab.name : `${tab.name.replace(/\.[^/.]+$/, "")}.md`;
            if (editor) downloadFile(fname, editor.value, 'text/markdown');
        });
    }

    if (exportTxtBtn) {
        exportTxtBtn.addEventListener('click', () => {
            if (glitchInterval) stopCipherGlitchAnimation();
            const tab = tabsData[activeTabId] || { name: 'note.txt' };
            if (tab.is_secret && !tab.secret_pass) {
                showToast("Unlock this secret tab before exporting.", "warning");
                return;
            }
            if (tab.name && tab.name.endsWith('.draw')) {
                showToast("Use the Whiteboard PNG export or PNG Card exporter for .draw canvases.", "info");
                return;
            }
            const fname = tab.name.endsWith('.txt') ? tab.name : `${tab.name.replace(/\.[^/.]+$/, "")}.txt`;
            if (editor) downloadFile(fname, editor.value, 'text/plain');
        });
    }

    let backupExportBusy = false;
    async function downloadWorkspaceBackup(encrypted, versionOnly = false) {
        if (backupExportBusy || isBurnMode || isReadOnly || isDuressUnlocked) return;
        backupExportBusy = true;
        const token = currentToken;
        try {
            let pass = null;
            if (encrypted) {
                pass = await showCustomPrompt(versionOnly ? 'Save encrypted version' : 'Encrypted workspace backup',
                    'Use a strong passphrase and keep it somewhere safe. It cannot be recovered. Notes with burn timers are excluded.', '', { password: true });
                if (pass == null) return;
                if (pass.trim().length < 12) return showToast('Use a passphrase of at least 12 characters.', 'warning');
                const verify = await showCustomPrompt('Confirm backup passphrase', 'Enter the same passphrase again.', '', { password: true });
                if (verify == null) return;
                if (verify !== pass) return showToast('Passphrases did not match. No backup was downloaded.', 'warning');
            } else if (!await showCustomConfirm('Download unencrypted backup?',
                'Anyone with the file can read ordinary notes and note titles. Locked note bodies stay sealed. Notes with burn timers are excluded.')) return;
            if (!canRestoreBackup(token)) return;
            captureActiveEditorState();
            const selected = Object.fromEntries(Object.entries(tabsData).filter(([id]) => !noteBurnAt[id]));
            if (!Object.keys(selected).length) return showToast('No notes eligible for backup.', 'warning');
            let stale = false;
            const tabs = await buildSanitizedTabsSnapshot(selected, () => { stale = true; });
            if (stale || Object.values(tabs).some(t => t.is_secret && !looksLikeSecretBody(t.encrypted_blob))) {
                return showToast('A protected note could not be backed up. No file was downloaded.', 'error');
            }
            const backup = {
                format: 'quickpad-workspace', version: '5.0', exported_at: new Date().toISOString(),
                encrypted: false, tab_order: tabOrder.filter(id => Object.hasOwn(tabs,id)), tabs
            };
            const versionRows = versionOnly ? backupNoteRows(backup) : null;
            if (versionOnly && (!versionRows || versionRows.some(row => row.reason))) {
                return showToast('Version not saved. Some entries cannot be restored. Check note sizes and download a backup.', 'warning', 8000);
            }
            const result = encrypted ? {
                format: 'quickpad-workspace', version: '5.0', encrypted: true,
                payload: await QP.sealPass(JSON.stringify(backup), pass)
            } : backup;
            if (!canRestoreBackup(token)) return;
            if (encrypted && !result.payload) throw new Error('Could not encrypt backup');
            const file = JSON.stringify(result, null, 2);
            if (new Blob([file]).size > BACKUP_FILE_LIMIT || Object.keys(tabs).length > BACKUP_NOTE_COUNT_LIMIT) {
                return showToast('Backup exceeds the restore limit. No file was downloaded.', 'error');
            }
            if (versionOnly) {
                if (timerMinutes || countdownInterval || Object.keys(tabs).some(id => noteBurnAt[id])) throw new Error();
                const item = {id:generateCryptoRandom(),time:Date.now(),backup:result};
                await changeVersions(token, items => nextVersions(items,item));
                if (canRestoreBackup(token)) openPrivacyCenter();
                return;
            }
            downloadFile('quickpad-backup-' + Date.now() + (encrypted ? '-encrypted.json' : '-plain.json'), file, 'application/json');
            if (encrypted) safeStorageSet('quickpad_backup_' + token, String(Date.now()));
        } catch (e) {
            showToast('Backup could not be prepared.', 'error');
        } finally { backupExportBusy = false; }
    }
    exportJsonBtn?.addEventListener('click', () => downloadWorkspaceBackup(false));
    document.getElementById('export-encrypted-backup-btn')?.addEventListener('click', () => downloadWorkspaceBackup(true));

    // --- Document Importer (Word .docx, PDF, RTF, Markdown, Code, Text, Backups) ---
    async function extractTextFromPdf(file) {
        if (!window.pdfjsLib) {
            try { await loadScriptOnce('vendor/pdf.min.js'); } catch (e) {}
        }
        if (!window.pdfjsLib) {
            throw new Error("PDF processing engine not available");
        }
        try {
            pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
        } catch(e) {}
        const arrayBuffer = await file.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
        const pdf = await loadingTask.promise;
        let fullText = '';
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
            const page = await pdf.getPage(pageNum);
            const content = await page.getTextContent();
            let lastY, pageText = '';
            for (let item of content.items) {
                if (lastY !== undefined && Math.abs(item.transform[5] - lastY) > 5) {
                    pageText += '\n';
                } else if (pageText.length > 0 && !pageText.endsWith(' ') && !pageText.endsWith('\n')) {
                    pageText += ' ';
                }
                pageText += item.str;
                lastY = item.transform[5];
            }
            if (pdf.numPages > 1) {
                fullText += `### Page ${pageNum}\n\n` + pageText.trim() + '\n\n';
            } else {
                fullText += pageText.trim();
            }
        }
        return fullText.trim() || "(No readable text found in PDF)";
    }

    function extractTextFromRtf(rtfString) {
        if (!rtfString) return '';
        const ignoredDestinations = new Set([
            'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object',
            'header', 'footer', 'headerl', 'headerr', 'footerl', 'footerr',
            'fldinst', 'listtable', 'listoverridetable', 'revtbl', 'rsidtbl',
            'themedata', 'colorschememapping', 'datastore', 'latentstyles'
        ]);
        const stack = [];
        let skipGroup = false;
        let ucSkip = 1;
        let out = '';
        let i = 0;
        const len = rtfString.length;

        while (i < len) {
            const ch = rtfString[i];
            if (ch === '{') {
                stack.push({ skip: skipGroup, uc: ucSkip });
                i++;
            } else if (ch === '}') {
                const prev = stack.pop();
                if (prev) {
                    skipGroup = prev.skip;
                    ucSkip = prev.uc;
                }
                i++;
            } else if (ch === '\\') {
                i++;
                if (i >= len) break;
                const next = rtfString[i];
                if (next === '\\' || next === '{' || next === '}') {
                    if (!skipGroup) out += next;
                    i++;
                } else if (next === '*') {
                    skipGroup = true;
                    i++;
                } else if (next === '~') {
                    if (!skipGroup) out += ' ';
                    i++;
                } else if (next === '-' || next === '_') {
                    if (!skipGroup) out += '-';
                    i++;
                } else if (next === '\n' || next === '\r') {
                    if (!skipGroup) out += '\n';
                    i++;
                } else if (next === "'") {
                    const hex = rtfString.slice(i + 1, i + 3);
                    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                        if (!skipGroup) out += String.fromCharCode(parseInt(hex, 16));
                        i += 3;
                    } else {
                        i++;
                    }
                } else if (/[a-zA-Z]/.test(next)) {
                    let word = '';
                    while (i < len && /[a-zA-Z]/.test(rtfString[i])) {
                        word += rtfString[i++];
                    }
                    let paramStr = '';
                    if (i < len && (rtfString[i] === '-' || /[0-9]/.test(rtfString[i]))) {
                        if (rtfString[i] === '-') paramStr += rtfString[i++];
                        while (i < len && /[0-9]/.test(rtfString[i])) {
                            paramStr += rtfString[i++];
                        }
                    }
                    if (i < len && rtfString[i] === ' ') i++;

                    if (ignoredDestinations.has(word)) {
                        skipGroup = true;
                    } else if (word === 'uc' && paramStr !== '') {
                        ucSkip = Math.max(0, parseInt(paramStr, 10) || 0);
                    } else if (word === 'u' && paramStr !== '') {
                        let code = parseInt(paramStr, 10);
                        if (code < 0) code += 65536;
                        if (!skipGroup && !isNaN(code)) out += String.fromCharCode(code);
                        // Skip replacement fallback characters after \uN
                        for (let s = 0; s < ucSkip && i < len; s++) {
                            if (rtfString[i] === '\\' && rtfString[i + 1] === "'") {
                                i += 4;
                            } else if (rtfString[i] !== '{' && rtfString[i] !== '}') {
                                i++;
                            }
                        }
                    } else if (!skipGroup) {
                        if (word === 'par' || word === 'line') out += '\n';
                        else if (word === 'tab') out += '\t';
                        else if (word === 'emdash') out += '—';
                        else if (word === 'endash') out += '–';
                        else if (word === 'lquote') out += '‘';
                        else if (word === 'rquote') out += '’';
                        else if (word === 'ldblquote') out += '“';
                        else if (word === 'rdblquote') out += '”';
                        else if (word === 'bullet') out += '•';
                    }
                } else {
                    i++;
                }
            } else if (ch === '\r' || ch === '\n') {
                i++;
            } else {
                if (!skipGroup) out += ch;
                i++;
            }
        }
        return out.replace(/\n{3,}/g, '\n\n').trim();
    }

    const BACKUP_FILE_LIMIT = 5 * 1024 * 1024;
    const BACKUP_NOTE_LIMIT = 512000;
    const BACKUP_NOTE_COUNT_LIMIT = 500;
    const blockedBackupIds = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty']);
    const backupRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);

    function looksLikeQuickPadBackup(value) {
        if (!backupRecord(value)) return false;
        if (value.format === 'quickpad-workspace') return true;
        return value.format === undefined && typeof value.version === 'string' &&
            /^\d+(?:\.\d+)+$/.test(value.version) && typeof value.exported_at === 'string' &&
            Number.isFinite(Date.parse(value.exported_at)) && Array.isArray(value.tab_order) &&
            backupRecord(value.tabs) && Object.values(value.tabs).some(t =>
                backupRecord(t) && typeof t.name === 'string' &&
                (typeof t.content === 'string' || t.is_secret === true));
    }

    function backupDate(value) {
        const milliseconds = typeof value === 'number' ? value :
            typeof value === 'string' ? (Number(value) || Date.parse(value)) : 0;
        const date = new Date(milliseconds);
        return milliseconds > 0 && Number.isFinite(date.getTime()) ? date : null;
    }

    function backupNoteRows(parsed) {
        if (!backupRecord(parsed.tabs) || parsed.encrypted === true) return null;
        const keys = Object.keys(parsed.tabs);
        if (!keys.length || keys.length > BACKUP_NOTE_COUNT_LIMIT) return null;
        const order = Array.isArray(parsed.tab_order) ? parsed.tab_order
            .filter(k => typeof k === 'string' && Object.hasOwn(parsed.tabs, k)) : [];
        return [...new Set([...order, ...keys])].map((key, i) => {
            const raw = parsed.tabs[key];
            const fallback = 'Note ' + (i + 1);
            if (!backupRecord(raw)) return { name: fallback, type: 'Unreadable', reason: 'Invalid entry' };
            const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 64) : 'Untitled';
            const date = backupDate(raw.updated_at);
            const content = raw.content;
            const sealed = raw.is_secret || raw.locked || raw.is_locked || raw.is_sealed || raw.encrypted_blob ||
                (typeof content === 'string' && (looksLikeSecretBody(content) || isEnvelopeContent(content))) ||
                name.startsWith(TAB_NAME_ENVELOPE_PREFIX) || looksLikeSecretBody(name) || isEnvelopeContent(name);
            if (sealed) {
                const protectedLabel = 'Protected note ' + (i + 1);
                const blob = raw.encrypted_blob;
                if (raw.is_secret !== true || typeof blob !== 'string' || !looksLikeSecretBody(blob) ||
                    blockedBackupIds.has(key) || !key || key.length > 80 ||
                    new Blob([blob]).size > BACKUP_NOTE_LIMIT * 1.5 ||
                    name.startsWith(TAB_NAME_ENVELOPE_PREFIX)) {
                    return { name: protectedLabel, date, type: 'Locked / sealed', reason: 'Skipped: unsupported protected entry' };
                }
                return { name: protectedLabel, restoreName: name, date, type: 'Locked / sealed', content: '',
                    protectedBlob: blob, meta: { pinned: raw.pinned === true, color: normalizeNoteColor(raw.color), labels: normalizeNoteLabels(raw.labels) } };
            }
            const draw = name.endsWith('.draw');
            const type = draw ? 'Whiteboard' : /\.m(?:d|arkdown)$/i.test(name) ? 'Markdown' :
                /\.txt$/i.test(name) ? 'Text' : 'Document';
            if (blockedBackupIds.has(key) || !key || key.length > 80 || typeof content !== 'string')
                return { name, date, type, reason: 'Skipped: invalid entry' };
            if (new Blob([content]).size > BACKUP_NOTE_LIMIT)
                return { name, date, type, reason: 'Skipped: note exceeds the 512 KB limit' };
            if (draw && content && !/^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/i.test(content))
                return { name, date, type, reason: 'Skipped: unsupported whiteboard data' };
            return { name, date, type, content, meta: {
                pinned: raw.pinned === true, color: normalizeNoteColor(raw.color), labels: normalizeNoteLabels(raw.labels)
            } };
        });
    }

    function canRestoreBackup(token) {
        return currentToken === token && !isReadOnly && !isBurnMode && !isDuressUnlocked;
    }

    function chooseBackupNotes(filename, parsed, rows, copiesOnly) {
        const dialog = document.getElementById('restore-backup-dialog');
        const list = document.getElementById('restore-backup-list');
        const all = document.getElementById('restore-backup-all');
        const copies = document.getElementById('restore-backup-copies');
        const replace = document.getElementById('restore-backup-replace');
        const cancel = document.getElementById('restore-backup-cancel');
        const summary = document.getElementById('restore-backup-summary');
        const count = document.getElementById('restore-backup-count');
        const unavailable = document.getElementById('restore-backup-replace-note');
        if (!dialog || dialog.open) return Promise.resolve(null);
        const available = rows.filter(row => !row.reason);
        const skipped = rows.length - available.length;
        const date = backupDate(parsed.exported_at);
        summary.textContent = filename + ' · ' + rows.length + ' ' + (rows.length === 1 ? 'note' : 'notes') +
            (skipped ? ' · ' + skipped + ' skipped' : '') + (date ? ' · Backup ' + date.toLocaleDateString() : '');
        replace.disabled = copiesOnly || skipped > 0 || !available.length;
        replace.hidden = !!copiesOnly;
        unavailable.hidden = !!copiesOnly || !replace.disabled;
        list.replaceChildren();
        const selections = new Map();
        function update() {
            const n = [...selections.keys()].filter(box => box.checked).length;
            all.checked = n > 0 && n === selections.size;
            all.indeterminate = n > 0 && n < selections.size;
            copies.disabled = n === 0;
            count.textContent = n + ' of ' + selections.size + ' available selected';
        }
        for (const row of rows) {
            const li = document.createElement('li');
            li.className = 'restore-backup-row';
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.disabled = !!row.reason;
            const info = document.createElement('span');
            const name = document.createElement('strong');
            name.textContent = row.name;
            const detail = document.createElement('small');
            detail.textContent = row.type + ' · ' + (row.date ? 'Edited ' + row.date.toLocaleDateString() : 'Edit date unavailable') +
                (row.reason ? ' · ' + row.reason : '');
            info.append(name, detail);
            label.append(box, info);
            li.append(label);
            list.append(li);
            if (!row.reason) {
                selections.set(box, row);
                box.addEventListener('change', update);
            }
        }
        all.disabled = !available.length;
        update();
        return new Promise(resolve => {
            let choice = null;
            all.onchange = () => {
                for (const box of selections.keys()) box.checked = all.checked;
                update();
            };
            copies.onclick = () => {
                const picked = [...selections].filter(([box]) => box.checked).map(([, row]) => row);
                if (!picked.length) return;
                choice = { replace: false, rows: picked };
                dialog.close();
            };
            replace.onclick = () => {
                if (replace.disabled) return;
                choice = { replace: true, rows: available };
                dialog.close();
            };
            cancel.onclick = () => dialog.close();
            dialog.addEventListener('close', () => {
                all.onchange = copies.onclick = replace.onclick = cancel.onclick = null;
                list.replaceChildren();
                summary.textContent = count.textContent = '';
                resolve(choice);
            }, { once: true });
            dialog.showModal();
            document.getElementById('restore-backup-title').focus();
        });
    }

    async function restoreQuickPadBackup(parsed, filename, token, copiesOnly = false, verifyOnly = false) {
        if (!canRestoreBackup(token)) return;
        if (parsed.encrypted === true) {
            try {
                if (!QP?.isPassphraseEnvelope(parsed.payload) || !QP.isEnvelopeShape(parsed.payload)) throw new Error('Invalid backup');
                const pass = await showCustomPrompt('Unlock encrypted backup', 'Enter the backup passphrase. Locked notes will keep their original passwords.', '', { password: true });
                if (pass == null || !canRestoreBackup(token)) return;
                const plain = await QP.openPass(parsed.payload, pass);
                if (typeof plain !== 'string' || !plain) throw new Error('Could not open backup');
                parsed = JSON.parse(plain);
                if (!looksLikeQuickPadBackup(parsed) || parsed.encrypted !== false) throw new Error('Invalid backup');
            } catch {
                showToast('Wrong backup passphrase or invalid backup. No notes were changed.', 'error', 7000);
                return;
            }
        }
        if (!canRestoreBackup(token)) return;
        const rows = backupNoteRows(parsed);
        if (!rows) {
            showToast('Invalid or unsupported Quick-Pad backup. Try an unencrypted workspace backup with up to 500 notes.', 'error', 6500);
            return;
        }
        if (verifyOnly) {
            const skipped = rows.filter(row => row.reason).length;
            showToast('Backup opened. ' + (rows.length - skipped) + ' readable entries, ' + skipped + ' skipped. Locked passwords were not tested. No notes changed.', skipped ? 'warning' : 'success', 9000);
            return;
        }
        const choice = await chooseBackupNotes(filename, parsed, rows, copiesOnly);
        if (!choice || (copiesOnly && choice.replace) || !canRestoreBackup(token)) return;
        if (choice.replace) {
            const existingCount = Object.keys(tabsData).length;
            const overwrite = await showCustomConfirm('Replace Workspace?',
                'This will replace all ' + existingCount + ' current notes, including locked notes, with ' + choice.rows.length +
                ' backup notes. Nothing will be merged. Back up your current notes first if you need them. Continue?');
            if (!overwrite || !canRestoreBackup(token)) {
                showToast('Workspace restore canceled.', 'info');
                return;
            }
        }
        // Capture pending input after the user commits, before any note is added or replaced.
        captureActiveEditorState();
        const usedIds = new Set([...Object.keys(tabsData), ...deletedTabIds]);
        const usedNames = new Set(choice.replace ? [] : Object.values(tabsData)
            .filter(t => typeof t?.name === 'string').map(t => t.name.trim().toLowerCase()));
        const staged = [];
        for (const row of choice.rows) {
            let tid;
            do { tid = generateToken(); } while (usedIds.has(tid));
            usedIds.add(tid);
            let name = row.restoreName || row.name;
            const ext = name.match(/\.[^/.]+$/)?.[0] || '';
            const base = ext ? name.slice(0, -ext.length) : name;
            for (let n = 2; usedNames.has(name.toLowerCase()); n++) {
                const tail = '-' + n + ext;
                name = base.slice(0, Math.max(1, 64 - tail.length)) + tail;
            }
            usedNames.add(name.toLowerCase());
            staged.push([tid, {
                name, content: row.content, is_encrypted: !!row.protectedBlob, is_secret: !!row.protectedBlob,
                ...(row.protectedBlob ? { encrypted_blob: row.protectedBlob, lock_epoch: Date.now() } : {}),
                updated_at: row.date?.getTime() || Date.now(), ...row.meta
            }]);
        }
        const nextTabs = Object.assign(choice.replace ? {} : { ...tabsData }, Object.fromEntries(staged));
        const projectedSize = isPrivateWorkspace() ? new Blob([JSON.stringify(nextTabs)]).size : estimateWorkspaceStorage(nextTabs).total;
        const maxRestoreBytes = isPrivateWorkspace() ? BACKUP_FILE_LIMIT : MAX_WORKSPACE_BYTES;
        if (projectedSize > maxRestoreBytes) {
            showToast('Nothing was imported. These notes exceed the workspace size limit. Select fewer notes or restore to an empty workspace.', 'error', 8000);
            return;
        }
        // Stage the encrypted recovery copy before mutating notes or announcing
        // success. In particular, an unsuccessful replacement must keep the
        // previous workspace both on screen and in local recovery storage.
        try {
            const snapshot = buildTabsSnapshotCore(nextTabs, false);
            if (Object.values(snapshot).some(tab => tab.is_secret && !tab.encrypted_blob)) throw new Error('Missing protected note');
            const cache = sealWorkspaceContent(JSON.stringify(snapshot));
            if (!cache || !safeStorageSet('quickpad_cached_tabs_' + token, 'QP_LC_ENC1:' + cache)) throw new Error('Storage unavailable');
            ++tabsCacheWriteGeneration;
        } catch (_) {
            showToast('Nothing was imported. Quick-Pad could not save the restore safely on this device.', 'error', 8000);
            return;
        }
        if (choice.replace) {
            qpEditorHistory.clear();
            for (const oldTid of Object.keys(tabsData)) {
                deletedTabIds.add(oldTid);
                dirtyTabIds.delete(oldTid);
                metadataDirtyTabIds.delete(oldTid);
            }
            tabOrder = [];
            activeTabId = staged[0][0];
            // A replaced pane must never carry a stale tab ID into later saves.
            if (multiNoteMode === 2) multiPaneTabs.pane2 = null;
        }
        tabsData = nextTabs;
        for (const [tid, restored] of staged) {
            tabOrder.push(tid);
            dirtyTabIds.add(tid);
            if (restored.pinned || restored.color || restored.labels.length) metadataDirtyTabIds.add(tid);
        }
        ensureTabOrder();
        tabsContentDirty = true;
        isTabOrderDirty = true;
        await switchTab(staged[0][0], true);
        if (multiNoteMode === 2) {
            updateMultiPaneSelectors();
            loadMultiPaneContent(2);
        }
        broadcastLocalSync({ type: 'tabs_structure', tabs: tabsData, tab_order: tabOrder, senderId: myDeviceId });
        saveWorkspace();
        const n = staged.length;
        showToast(choice.replace ? 'Workspace notes replaced from backup.' :
            'Imported ' + n + ' ' + (n === 1 ? 'copy' : 'copies') + '. Existing notes were kept.', 'success');
    }

    const restoreBackupBtn = document.getElementById('restore-backup-btn');
    const restoreBackupInput = document.getElementById('restore-backup-input');
    restoreBackupBtn?.addEventListener('click', () => restoreBackupInput?.click());
    restoreBackupInput?.addEventListener('change', async () => {
        const file = restoreBackupInput.files?.[0];
        restoreBackupInput.value = '';
        if (file) await processAndImportFile(file, true);
    });

    async function processAndImportFile(file, backupOnly = false) {
        if (!file) return;
        if (isReadOnly || isBurnMode || isDuressUnlocked) {
            showToast('Cannot import files in this mode.', 'error');
            return;
        }
        const importToken = currentToken;
        const filename = file.name;
        const lowerName = filename.toLowerCase();
        if (backupOnly && !lowerName.endsWith('.json')) {
            showToast('Choose a Quick-Pad .json backup.', 'error');
            return;
        }

        // Images use the existing image import path, not the backup picker.
        if (!backupOnly && file.type && file.type.startsWith('image/')) {
            await handleImageFile(file);
            return;
        }

        const maxRawBytes = (lowerName.endsWith('.pdf') || lowerName.endsWith('.docx') || lowerName.endsWith('.json'))
            ? BACKUP_FILE_LIMIT
            : 1024 * 1024;
        if (file.size > maxRawBytes) {
            showToast(`"${filename}" exceeds the ${Math.round(maxRawBytes / (1024 * 1024))} MB import limit.`, 'error', 5000);
            return;
        }

        try {
            let content = '';
            if (lowerName.endsWith('.json')) {
                const text = await file.text();
                let parsed = null;
                try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) {}
                if (looksLikeQuickPadBackup(parsed)) {
                    await restoreQuickPadBackup(parsed, filename, importToken);
                    return;
                }
                if (backupOnly) {
                    showToast('This file is not a valid Quick-Pad backup. No notes were changed.', 'error', 6500);
                    return;
                }
                content = text;
            }
            // 2. Microsoft Word Document (.docx)
            else if (lowerName.endsWith('.docx')) {
                if (!window.mammoth) {
                    try { await loadScriptOnce('vendor/mammoth.browser.min.js'); } catch (e) {}
                }
                if (window.mammoth) {
                    showToast(`Extracting Word document "${filename}"...`, 'info', 2000);
                    const arrayBuffer = await file.arrayBuffer();
                    const result = await mammoth.convertToMarkdown({ arrayBuffer });
                    content = result.value || "(Empty Word Document)";
                } else {
                    throw new Error("Word document processor not loaded");
                }
            }
            // 3. PDF Document (.pdf)
            else if (lowerName.endsWith('.pdf')) {
                showToast(`Extracting text from PDF "${filename}"...`, 'info', 2000);
                content = await extractTextFromPdf(file);
            }
            // 4. Rich Text Format (.rtf)
            else if (lowerName.endsWith('.rtf')) {
                const text = await file.text();
                content = extractTextFromRtf(text);
            }
            // 5. All text, code, markdown, csv, and data formats
            else {
                content = await file.text();
            }

            if (!canRestoreBackup(importToken)) return;
            const textBytes = new Blob([content]).size;
            if (textBytes > BACKUP_NOTE_LIMIT) {
                showToast(`"${filename}" extracted text (${Math.ceil(textBytes / 1000)} KB) exceeds the 512 KB note sync limit.`, 'error', 5000);
                return;
            }

            // Check if current tab is blank, unlocked, non-drawing, and unedited
            const activeTab = tabsData[activeTabId];
            const isCurrentTabEmpty = activeTab &&
                !activeTab.is_secret &&
                !(activeTab.name && activeTab.name.endsWith('.draw')) &&
                (!activeTab.content || !activeTab.content.trim()) &&
                (activeTab.name === 'main.txt' || activeTab.name === 'main' || activeTab.name === 'Untitled');

            const tid = isCurrentTabEmpty ? activeTabId : generateToken();
            const uniqueName = makeUniqueTabName(filename, isCurrentTabEmpty ? tid : null);
            const imported = { ...(isCurrentTabEmpty ? activeTab : {}), name: uniqueName, content, is_encrypted: false, is_secret: false };
            const projected = { tabs: { ...tabsData, [tid]: imported }, polls: workspacePolls, dms: globalDms };
            if (new Blob([JSON.stringify(projected)]).size > MAX_WORKSPACE_BYTES) {
                showToast('This file would exceed the workspace size limit. Try an empty workspace.', 'error', 6500);
                return;
            }
            tabsData[tid] = imported;
            ensureTabOrder();
            await switchTab(tid, true);
            tabsContentDirty = true;
            dirtyTabIds.add(tid);
            isTabOrderDirty = true;
            broadcastLocalSync({ type: 'tabs_structure', tabs: tabsData, tab_order: tabOrder, senderId: myDeviceId });
            saveWorkspace();
            showToast('Imported "' + uniqueName + '"', 'success');
        } catch (err) {
            console.error("Document import error:", err);
            showToast(`Could not import "${filename}": ${err.message || 'Unsupported format'}`, 'error', 5000);
        }
    }

    async function importFileBatch(files) {
        const token = currentToken;
        showLoader();
        try {
            for (const file of files) {
                if (!canRestoreBackup(token)) break;
                await processAndImportFile(file);
            }
        } finally {
            hideLoader();
        }
    }

    if (importFileBtn && fileImportInput) {
        importFileBtn.addEventListener('click', () => fileImportInput.click());
        fileImportInput.addEventListener('change', async (e) => {
            const files = Array.from(e.target.files || []);
            if (files.length === 0) return;
            fileImportInput.value = '';
            await importFileBatch(files);
        });
    }

    // Drag & Drop File Import onto Workspace
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', async (e) => {
        e.preventDefault();
        if (isReadOnly || isBurnMode) return;
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            await importFileBatch(Array.from(e.dataTransfer.files));
        }
    });

    // --- Automatic Guide Upgrader (v5.0 Pro — Non-Destructive) ---
    async function upgradeExistingGuideTabs() {
        if (!tabsData || typeof tabsData !== 'object' || isReadOnly || isBurnMode || isDuressUnlocked) return false;
        let upgraded = false;
        for (let tid in tabsData) {
            const tab = tabsData[tid];
            if (!tab || typeof tab.content !== 'string' || tab.is_secret || (tab.name && tab.name.endsWith('.draw'))) continue;
            if (!tab.content.trim() || !/^Guide ⚡(?:-\d+)?$/.test(tab.name || '')) continue;

            const hasOlderGuideHeader = /^#\s*⚡?\s*Welcome to QuickPad v[0-9]+(\.[0-9]+)?(\s*Pro)?/i.test(tab.content);
            const hasCurrentGuide = /^# ⚡ Welcome to QuickPad v5\.(0|1) Pro(?:\r?\n|$)/.test(tab.content);

            // Only update the header version line non-destructively so user edits/checklists are never wiped
            if (hasOlderGuideHeader && !hasCurrentGuide) {
                tab.content = tab.content.replace(/^#\s*⚡?\s*Welcome to QuickPad v[0-9]+(\.[0-9]+)?(\s*Pro)?/i, '# ⚡ Welcome to QuickPad v5.0 Pro');
                dirtyTabIds.add(tid);
                upgraded = true;
            }
        }

        if (upgraded) {
            tabsContentDirty = true;
            if (editor && tabsData[activeTabId] && !(tabsData[activeTabId].name && tabsData[activeTabId].name.endsWith('.draw')) && !tabsData[activeTabId].is_secret) {
                editor.value = tabsData[activeTabId].content || '';
                if (typeof updatePreview === 'function') updatePreview();
                if (typeof updateHUD === 'function') updateHUD(editor);
            }
            if (multiNoteMode === 2 && multiPaneTabs && multiPaneTabs.pane2 && tabsData[multiPaneTabs.pane2] && multiPane2Editor) {
                loadMultiPaneContent(2);
            }
            if (currentToken) {
                await persistTabsCache(currentToken);
            }
        }
        return upgraded;
    }

    // --- Interactive Example Note & Guide Loader ---
    function loadExampleGuide() {
        if (isReadOnly || isBurnMode) {
            showToast("Cannot load Example Guide in Read-Only mode.", "warning");
            return;
        }
        if (glitchInterval) stopCipherGlitchAnimation();
        const activeTab = tabsData[activeTabId];
        // If active tab is clean, unlocked, non-drawing, and empty, load right into active tab
        if (activeTab && !activeTab.is_secret && !(activeTab.name && activeTab.name.endsWith('.draw')) && (!activeTab.content || !activeTab.content.trim()) && (activeTab.name === 'main.txt' || activeTab.name === 'main' || activeTab.name === 'Untitled')) {
            activeTab.name = makeUniqueTabName('Guide ⚡', activeTabId);
            activeTab.content = WELCOME_CHECKLIST_TEMPLATE;
            if (notesHomeOpen) setNotesHome(false);
            syncNotesHomeNav();
            if (editor) editor.value = WELCOME_CHECKLIST_TEMPLATE;
            triggerCipherGlitchAnimation(WELCOME_CHECKLIST_TEMPLATE);
            dirtyTabIds.add(activeTabId);
            isTabOrderDirty = true;
            updateHUD(editor);
            updatePreview();
            tabsContentDirty = true;
            broadcastLocalSync({
                type: 'tabs_structure',
                tabs: tabsData,
                tab_order: tabOrder,
                senderId: myDeviceId
            });
            saveWorkspace();
            showToast("Example Guide (v5.2 Pro) loaded into workspace", "success");
        } else {
            // Only match an explicit non-secret Guide tab (never clobber user notes that merely mention QuickPad)
            let existingGuideTid = null;
            for (let tid in tabsData) {
                const t = tabsData[tid];
                if (t && !t.is_secret && (t.name === 'Guide ⚡' || t.name === 'Guide')) {
                    existingGuideTid = tid;
                    break;
                }
            }
            if (existingGuideTid) {
                tabsData[existingGuideTid].name = 'Guide ⚡';
                tabsData[existingGuideTid].content = WELCOME_CHECKLIST_TEMPLATE;
                dirtyTabIds.add(existingGuideTid);
                tabsContentDirty = true;
                isTabOrderDirty = true;
                switchTab(existingGuideTid, true);
                updatePreview();
                updateHUD(editor);
                broadcastLocalSync({
                    type: 'tabs_structure',
                    tabs: tabsData,
                    tab_order: tabOrder,
                    senderId: myDeviceId
                });
                saveWorkspace();
                showToast("Updated and switched to Example Guide (v5.2 Pro)", "success");
            } else {
                const guideTid = 'guide_' + Date.now();
                tabsData[guideTid] = {
                    name: makeUniqueTabName('Guide ⚡'),
                    content: WELCOME_CHECKLIST_TEMPLATE,
                    is_encrypted: false,
                    is_secret: false
                };
                ensureTabOrder();
                switchTab(guideTid, true);
                tabsContentDirty = true;
                dirtyTabIds.add(guideTid);
                isTabOrderDirty = true;
                broadcastLocalSync({
                    type: 'tabs_structure',
                    tabs: tabsData,
                    tab_order: tabOrder,
                    senderId: myDeviceId
                });
                saveWorkspace();
                showToast("Opened Example Guide (v5.2 Pro) in a new tab", "success");
            }
        }
    }

    if (exampleGuideBtn) exampleGuideBtn.addEventListener('click', loadExampleGuide);
    if (fileExampleGuideBtn) fileExampleGuideBtn.addEventListener('click', loadExampleGuide);
    if (aboutOpenGuideBtn) {
        aboutOpenGuideBtn.addEventListener('click', () => {
            if (infoModal) infoModal.classList.add('hidden');
            loadExampleGuide();
        });
    }

    // --- Crypto & Encrypted Direct Messaging ---
    async function initCrypto() {
        if (!window.crypto || !window.crypto.subtle) {
            console.warn("Web Crypto API is unavailable in this origin. AES-256 workspace encryption remains fully operational.");
            return;
        }
        try {
            const vaultId = 'dm_' + currentToken;
            let stored = null;
            try { stored = await vaultGet(vaultId); } catch (e) { stored = null; }
            if (stored && stored.priv && stored.pub) {
                myPrivateKey = stored.priv;
                myPublicKeyJwk = stored.pub;
                safeStorageSet('quickpad_pub_' + currentToken, JSON.stringify(myPublicKeyJwk));
                safeStorageRemove('quickpad_priv_' + currentToken);
                return;
            }
            // Migrate a legacy extractable JWK once, then remove the plaintext key.
            const savedPriv = safeStorageGet('quickpad_priv_' + currentToken, null);
            const savedPub = safeStorageGet('quickpad_pub_' + currentToken, null);
            if (savedPriv && savedPub) {
                try {
                    myPrivateKey = await withLocalTimeout(window.crypto.subtle.importKey("jwk", JSON.parse(savedPriv), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["decrypt"]));
                    myPublicKeyJwk = JSON.parse(savedPub);
                    await vaultPut(vaultId, { priv: myPrivateKey, pub: myPublicKeyJwk });
                    safeStorageRemove('quickpad_priv_' + currentToken);
                    return;
                } catch (e) { myPrivateKey = null; }
            }
            const keyPair = await withLocalTimeout(window.crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, false, ["encrypt", "decrypt"]));
            myPrivateKey = keyPair.privateKey;
            myPublicKeyJwk = await withLocalTimeout(window.crypto.subtle.exportKey("jwk", keyPair.publicKey));
            await vaultPut(vaultId, { priv: myPrivateKey, pub: myPublicKeyJwk });
            safeStorageSet('quickpad_pub_' + currentToken, JSON.stringify(myPublicKeyJwk));
            safeStorageRemove('quickpad_priv_' + currentToken);
        } catch(err) {
            console.warn("RSA key generation skipped:", err);
        }
    }

    async function encryptDM(text, receiverPubJwk) {
        if (!receiverPubJwk) throw new Error("Receiver has no public key");
        if (!myPublicKeyJwk) throw new Error("Local RSA key not initialized");
        if (typeof CryptoJS === 'undefined' || !QP) throw new Error("AES engine unavailable");
        const randomPass = generateCryptoRandom(32);
        const textCipher = QP.sealFast(text, randomPass, 'dm');
        const passBuffer = new TextEncoder().encode(randomPass);
        const receiverPubKey = await window.crypto.subtle.importKey("jwk", receiverPubJwk, { name: "RSA-OAEP", hash: "SHA-256" }, true, ["encrypt"]);
        const encPassReceiverBuf = await window.crypto.subtle.encrypt({ name: "RSA-OAEP" }, receiverPubKey, passBuffer);
        const senderPubKey = await window.crypto.subtle.importKey("jwk", myPublicKeyJwk, { name: "RSA-OAEP", hash: "SHA-256" }, true, ["encrypt"]);
        const encPassSenderBuf = await window.crypto.subtle.encrypt({ name: "RSA-OAEP" }, senderPubKey, passBuffer);
        return { textCipher, encPassReceiver: arrayBufferToBase64(encPassReceiverBuf), encPassSender: arrayBufferToBase64(encPassSenderBuf) };
    }

    async function decryptDM(dmObj, isSender) {
        try {
            if (!myPrivateKey || typeof CryptoJS === 'undefined') return "[Decryption Unavailable]";
            const encPassBase64 = isSender ? dmObj.encPassSender : dmObj.encPassReceiver;
            const passBuffer = base64ToArrayBuffer(encPassBase64);
            const decPassBuf = await window.crypto.subtle.decrypt({ name: "RSA-OAEP" }, myPrivateKey, passBuffer);
            const randomPass = new TextDecoder().decode(decPassBuf);
            if (QP && QP.isEnvelope(dmObj.textCipher)) {
                const dec = QP.openFast(dmObj.textCipher, randomPass, 'dm');
                return dec === null ? "[Decryption Failed]" : dec;
            }
            return CryptoJS.AES.decrypt(dmObj.textCipher, randomPass).toString(CryptoJS.enc.Utf8);
        } catch (e) { return "[Decryption Failed]"; }
    }

    function playMessageNotificationSound() {
        if (isPanicActive) return;
        try {
            const ctx = getAudioContext();
            if (!ctx) return;
            if (ctx.state === 'suspended') {
                ctx.resume().catch(() => {});
            }
            const now = ctx.currentTime;

            // Tone 1: Crisp pleasant chime at 880Hz (A5)
            const osc1 = ctx.createOscillator();
            const gain1 = ctx.createGain();
            osc1.type = 'sine';
            osc1.frequency.setValueAtTime(880, now);
            gain1.gain.setValueAtTime(0.2, now);
            gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
            osc1.connect(gain1);
            gain1.connect(ctx.destination);
            osc1.start(now);
            osc1.stop(now + 0.16);

            // Tone 2: Ascending harmonious chime at 1318.5Hz (E6)
            const osc2 = ctx.createOscillator();
            const gain2 = ctx.createGain();
            osc2.type = 'sine';
            osc2.frequency.setValueAtTime(1318.5, now + 0.08);
            gain2.gain.setValueAtTime(0, now);
            gain2.gain.setValueAtTime(0.25, now + 0.08);
            gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
            osc2.connect(gain2);
            gain2.connect(ctx.destination);
            osc2.start(now + 0.08);
            osc2.stop(now + 0.32);
        } catch(e) {}
    }

    window.openChat = function(cid, name) {
        if (!window.crypto || !window.crypto.subtle) {
            showToast("Peer DMs require HTTPS or Localhost for RSA encryption.", 'error');
            return;
        }
        if (isBurnMode || isDuressUnlocked) {
            showToast("Direct messages are disabled in this mode.", 'warning');
            return;
        }
        activeChatId = cid;
        unreadMessages[cid] = 0;
        const chatKey = [myDeviceId, activeChatId].sort().join('_');
        const msgs = (globalDms && globalDms[chatKey]) ? globalDms[chatKey] : [];
        if (msgs.length > 0) {
            safeStorageSet('quickpad_read_' + chatKey, String(msgs[msgs.length - 1].timestamp));
        }
        if (dmTitle) dmTitle.innerText = name; 
        if (dmWindow) {
            dmWindow.classList.remove('hidden');
            dmWindow.style.zIndex = '500';
        }
        if (collaboratorsModal) collaboratorsModal.classList.add('hidden');
        renderChat();
        updatePresenceUI();
        if (dmInput) {
            setTimeout(() => {
                dmInput.focus();
                if (dmMessages) dmMessages.scrollTop = dmMessages.scrollHeight;
            }, 120);
        }
    };

    function renderCollaboratorsModal() {
        if (!collaboratorsList) return;
        collaboratorsList.innerHTML = '';
        if (!currentActiveUsers || currentActiveUsers.size === 0 || (currentActiveUsers.size === 1 && currentActiveUsers.has(myDeviceId))) {
            collaboratorsList.innerHTML = `
                <div style="text-align:center;padding:24px 12px;color:var(--text-muted);">
                    <div style="font-size:2rem;margin-bottom:8px;">🏝️</div>
                    <div style="font-weight:600;color:var(--text-color);margin-bottom:4px;">Solo Session</div>
                    <p style="font-size:0.8rem;margin:0;">Share your QuickPad link using the <b>🔗 Share</b> button above to invite collaborators.</p>
                </div>
            `;
            return;
        }

        currentActiveUsers.forEach((user, cid) => {
            const isMe = cid === myDeviceId;
            const colorObj = getPeerColor(cid);
            const unreadCount = unreadMessages[cid] || 0;

            const item = document.createElement('div');
            item.className = 'collaborator-item';

            const info = document.createElement('div');
            info.className = 'collaborator-info';

            const avDiv = document.createElement('div');
            avDiv.className = 'collaborator-avatar';
            avDiv.style.borderColor = colorObj.color;
            renderAvatarIntoElement(avDiv, user.avatar, user.name);
            info.appendChild(avDiv);

            const metaDiv = document.createElement('div');
            const nameDiv = document.createElement('div');
            nameDiv.className = 'collaborator-name';
            nameDiv.style.color = colorObj.color;
            nameDiv.textContent = `${user.name}${isMe ? ' (You)' : ''}`;
            if (unreadCount > 0) {
                const dot = document.createElement('span');
                dot.className = 'peer-unread-dot';
                dot.style.position = 'relative';
                dot.style.display = 'inline-block';
                dot.style.marginLeft = '6px';
                dot.style.verticalAlign = 'middle';
                nameDiv.appendChild(dot);
            }
            const statusDiv = document.createElement('div');
            statusDiv.className = 'collaborator-status';
            statusDiv.textContent = '🟢 Active in workspace';
            metaDiv.appendChild(nameDiv);
            metaDiv.appendChild(statusDiv);
            info.appendChild(metaDiv);
            item.appendChild(info);

            if (!isMe) {
                const dmBtn = document.createElement('button');
                dmBtn.className = 'btn-dm-user';
                dmBtn.type = 'button';
                dmBtn.textContent = `💬 Chat${unreadCount > 0 ? ` (${unreadCount})` : ''}`;
                if (unreadCount > 0) {
                    dmBtn.style.borderColor = '#ff0055';
                    dmBtn.style.color = '#ff0055';
                    dmBtn.style.fontWeight = '700';
                }
                dmBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    window.openChat(cid, user.name);
                });
                item.appendChild(dmBtn);
            } else {
                const span = document.createElement('span');
                span.style.fontSize = '0.75rem';
                span.style.color = 'var(--text-muted)';
                span.textContent = 'Current User';
                item.appendChild(span);
            }

            collaboratorsList.appendChild(item);
        });
    }

    if (onlineCountBadge) {
        onlineCountBadge.addEventListener('click', (e) => {
            e.stopPropagation();
            renderCollaboratorsModal();
            if (collaboratorsModal) collaboratorsModal.classList.remove('hidden');
        });
    }

    if (closeDm) closeDm.addEventListener('click', () => {
        if (dmWindow) dmWindow.classList.add('hidden');
        activeChatId = null;
        updatePresenceUI();
    });

    async function sendDM() {
        if (!activeChatId || !dmInput || !dmInput.value.trim() || !db || isBurnMode || isDuressUnlocked) return;
        const text = dmInput.value.trim();
        const chatKeyForLimit = [myDeviceId, activeChatId].sort().join('_');
        if ((globalDms[chatKeyForLimit] || []).length >= 250) {
            showToast('This chat reached its 250-message limit. Start a new workspace to continue.', 'error', 6000);
            return;
        }
        const receiverPubKey = peerCursorsData[activeChatId]?.pubKey;
        if (!receiverPubKey || !myPublicKeyJwk) {
            showToast("Recipient is initializing secure key exchange...", 'error');
            return;
        }
        dmInput.value = '';
        
        try {
            const encData = await encryptDM(text, receiverPubKey);
            const chatKey = [myDeviceId, activeChatId].sort().join('_');
            const dmObj = { id: Date.now().toString() + '_' + generateCryptoRandom(12), sender: myDeviceId, timestamp: Date.now(), ...encData };
            
            // Broadcast instantly to local open tabs
            broadcastLocalSync({
                type: 'dm_message',
                chatKey: chatKey,
                dmObj: dmObj
            });

            // Optimistic render for current sender
            if (!globalDms[chatKey]) globalDms[chatKey] = [];
            if (!globalDms[chatKey].some(m => m.id === dmObj.id)) {
                globalDms[chatKey].push(dmObj);
            }
            decryptedCache[dmObj.id] = text;
            renderChat();

            // Persist to Firestore
            await liveWriter().set({ dms: { [chatKey]: firebase.firestore.FieldValue.arrayUnion(dmObj) } }, { merge: true });
        } catch (e) {
            if (dmInput && !dmInput.value) dmInput.value = text;
            showToast("Failed to encrypt and send DM.", 'error');
        }
    }

    if (dmSend) dmSend.addEventListener('click', sendDM);
    if (dmInput) dmInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendDM(); } });

    let knownNotifiedMessageIds = new Set();
    let isInitialDmSync = true;
    let chatRenderSeq = 0;

    function calculateUnread(dmsObj) {
        let hasNewIncomingMessage = false;
        let newestSenderCid = null;

        for (let key in dmsObj) {
            if (key.includes(myDeviceId)) {
                let otherCid = null;
                if (key.startsWith(myDeviceId + '_')) {
                    otherCid = key.substring(myDeviceId.length + 1);
                } else if (key.endsWith('_' + myDeviceId)) {
                    otherCid = key.substring(0, key.length - myDeviceId.length - 1);
                }
                if (!otherCid) continue;

                const msgs = dmsObj[key] || [];
                const isChatActiveAndVisible = (activeChatId === otherCid && dmWindow && !dmWindow.classList.contains('hidden'));

                if (isChatActiveAndVisible) {
                    if (msgs.length > 0) {
                        safeStorageSet('quickpad_read_' + key, String(msgs[msgs.length - 1].timestamp));
                    }
                    unreadMessages[otherCid] = 0;
                } else {
                    const lastRead = parseInt(safeStorageGet('quickpad_read_' + key, '0'), 10) || 0;
                    unreadMessages[otherCid] = msgs.filter(m => m.timestamp > lastRead && m.sender !== myDeviceId).length;
                }

                // Detect un-notified incoming messages
                for (let m of msgs) {
                    if (m && m.id) {
                        if (m.sender !== myDeviceId) {
                            if (!knownNotifiedMessageIds.has(m.id)) {
                                knownNotifiedMessageIds.add(m.id);
                                if (!isInitialDmSync && (Date.now() - m.timestamp < 60000)) {
                                    hasNewIncomingMessage = true;
                                    newestSenderCid = otherCid;
                                }
                            }
                        } else {
                            knownNotifiedMessageIds.add(m.id);
                        }
                    }
                }
            }
        }

        if (isInitialDmSync) {
            isInitialDmSync = false;
        } else if (hasNewIncomingMessage && newestSenderCid && !isPanicActive) {
            // Play notification chime and show toast
            playMessageNotificationSound();
            const senderName = peerCursorsData[newestSenderCid]?.name || 'Collaborator';
            showToast(`💬 New message from ${senderName}`, 'info', 4000);
        }

        if (typeof updatePresenceUI === 'function') {
            updatePresenceUI();
        }
        if (typeof renderCollaboratorsModal === 'function' && collaboratorsModal && !collaboratorsModal.classList.contains('hidden')) {
            renderCollaboratorsModal();
        }
    }

    async function renderChat() {
        if (!activeChatId || !dmMessages) return;
        const seq = ++chatRenderSeq;
        const targetChatId = activeChatId;
        const chatKey = [myDeviceId, targetChatId].sort().join('_');
        const msgs = (globalDms[chatKey] || []).slice();
        if (msgs.length > 0) safeStorageSet('quickpad_read_' + chatKey, String(msgs[msgs.length - 1].timestamp));
        
        let html = '';
        for (let msg of msgs) {
            let decText = decryptedCache[msg.id];
            if (!decText) {
                const isSender = msg.sender === myDeviceId;
                decText = await decryptDM(msg, isSender);
                if (seq !== chatRenderSeq || activeChatId !== targetChatId) return;
                if (decText && decText !== "[Decryption Failed]" && decText !== "[Decryption Unavailable]") {
                    decryptedCache[msg.id] = decText;
                }
            }
            const cls = msg.sender === myDeviceId ? 'sent' : 'received';
            html += `<div class="dm-msg ${cls}">${escapeHtml(decText || "[Decryption Failed]")}</div>`;
        }
        if (seq !== chatRenderSeq || activeChatId !== targetChatId) return;
        if (dmMessages.innerHTML !== html) {
            dmMessages.innerHTML = html;
            dmMessages.scrollTop = dmMessages.scrollHeight;
        }
    }

    // --- Matrix Screensaver Engine ---
    let matrixCtx = matrixCanvas ? matrixCanvas.getContext('2d') : null;
    let matrixIntervalId = null;
    let matrixStopTimer = null;
    let isScreensaverActive = false;
    let idleTimer = null;
    let matrixDrops = [];
    let lastMouseIdleReset = 0;

    ssMenuBtns.forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.time, 10) === screensaverTimeoutMins);
        btn.addEventListener('click', (e) => {
            screensaverTimeoutMins = parseInt(e.target.dataset.time, 10);
            safeStorageSet('quickpad_screensaver_time', String(screensaverTimeoutMins));
            ssMenuBtns.forEach(b => b.classList.toggle('active', parseInt(b.dataset.time, 10) === screensaverTimeoutMins));
            resetIdleTimer();
            showToast(screensaverTimeoutMins === 0 ? "Screensaver disabled" : `Screensaver set to ${screensaverTimeoutMins}m`, 'info');
        });
    });

    function resizeMatrixCanvas() {
        if (!matrixCanvas || !isScreensaverActive) return;
        const fontSize = 16;
        matrixCanvas.width = window.innerWidth;
        matrixCanvas.height = window.innerHeight;
        const columns = Math.max(1, Math.ceil(matrixCanvas.width / fontSize));
        matrixDrops = new Array(columns).fill(1);
    }

    function startScreensaver() {
        if (screensaverTimeoutMins === 0 || !matrixCanvas || !matrixCtx || isPanicActive || document.hidden || reduceMotionEnabled) return;
        if (matrixStopTimer) {
            clearTimeout(matrixStopTimer);
            matrixStopTimer = null;
        }
        isScreensaverActive = true;
        resizeMatrixCanvas();
        matrixCanvas.classList.add('active');
        matrixCanvas.style.opacity = '1';
        
        const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ@#$%^&*'.split('');
        const fontSize = 16;
        const color = getComputedStyle(document.body).getPropertyValue('--primary-color').trim() || '#00fff9';
        
        if (matrixIntervalId) clearInterval(matrixIntervalId);
        matrixIntervalId = setInterval(() => {
            if (!isScreensaverActive || document.hidden) return;
            matrixCtx.fillStyle = 'rgba(5, 8, 16, 0.06)';
            matrixCtx.fillRect(0, 0, matrixCanvas.width, matrixCanvas.height);
            matrixCtx.fillStyle = color;
            matrixCtx.font = fontSize + 'px monospace';
            for (let i = 0; i < matrixDrops.length; i++) {
                const text = chars[Math.floor(Math.random() * chars.length)];
                matrixCtx.fillText(text, i * fontSize, matrixDrops[i] * fontSize);
                if (matrixDrops[i] * fontSize > matrixCanvas.height && Math.random() > 0.975) matrixDrops[i] = 0;
                matrixDrops[i]++;
            }
        }, 33);
    }

    function stopScreensaver() {
        isScreensaverActive = false;
        if (matrixCanvas) {
            matrixCanvas.style.opacity = '0';
        }
        if (matrixStopTimer) clearTimeout(matrixStopTimer);
        if (matrixIntervalId) {
            matrixStopTimer = setTimeout(() => {
                matrixStopTimer = null;
                if (!isScreensaverActive) {
                    if (matrixIntervalId) { clearInterval(matrixIntervalId); matrixIntervalId = null; }
                    if (matrixCanvas) matrixCanvas.classList.remove('active');
                }
            }, 1500);
        } else if (matrixCanvas) {
            matrixCanvas.classList.remove('active');
        }
    }

    function resetIdleTimer(evt) {
        if (evt && evt.type === 'mousemove' && !isScreensaverActive) {
            const now = Date.now();
            if (now - lastMouseIdleReset < 1000) return;
            lastMouseIdleReset = now;
        }
        if (isScreensaverActive) stopScreensaver();
        clearTimeout(idleTimer);
        if (screensaverTimeoutMins > 0) idleTimer = setTimeout(startScreensaver, screensaverTimeoutMins * 60000);
    }

    window.addEventListener('resize', resizeMatrixCanvas);
    ['mousemove', 'keydown', 'touchstart', 'scroll', 'click'].forEach(evt => window.addEventListener(evt, resetIdleTimer, { passive: true }));
    resetIdleTimer();

    // =========================================================================
    // 1. COLLABORATOR LASER POINTER & PRESENTER SPOTLIGHT ENGINE
    // =========================================================================
    let laserCssWidth = 1;
    let laserCssHeight = 1;

    function getLaserPaneBox(tabId) {
        const w = Math.max(1, laserCssWidth);
        const h = Math.max(1, laserCssHeight);
        if (multiNoteMode === 2) {
            const mainEl = document.getElementById('workspace-main');
            const mainRect = mainEl ? mainEl.getBoundingClientRect() : null;
            const isPane2Target = (tabId && multiPaneTabs.pane2 === tabId && multiPaneTabs.pane2 !== activeTabId);
            const targetEl = isPane2Target
                ? ((multiPanePreviews.pane2 && multiPane2Preview && !multiPane2Preview.classList.contains('hidden')) ? multiPane2Preview : multiPane2Editor)
                : ((isMarkdown && preview && !preview.classList.contains('hidden')) ? preview : editor);
            if (mainRect && targetEl) {
                const r = targetEl.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) {
                    return {
                        left: r.left - mainRect.left,
                        top: r.top - mainRect.top,
                        width: r.width,
                        height: r.height
                    };
                }
            }
            const isMobile = window.innerWidth <= 900;
            if (isMobile) {
                const halfH = Math.max(1, h / 2);
                return isPane2Target
                    ? { left: 0, top: halfH, width: w, height: halfH }
                    : { left: 0, top: 0, width: w, height: halfH };
            }
            const halfW = Math.max(1, w / 2);
            return isPane2Target
                ? { left: halfW, top: 38, width: halfW, height: Math.max(1, h - 38) }
                : { left: 0, top: 38, width: halfW, height: Math.max(1, h - 38) };
        }
        return { left: 0, top: 0, width: w, height: h };
    }

    function initLaserCanvas() {
        if (!laserCanvas) return;
        laserCtx = laserCanvas.getContext('2d');
        const resizeLaser = () => {
            if (laserCanvas && laserCanvas.parentElement && laserCtx) {
                const dpr = Math.min(window.devicePixelRatio || 1, 2);
                laserCssWidth = Math.max(1, laserCanvas.parentElement.clientWidth);
                laserCssHeight = Math.max(1, laserCanvas.parentElement.clientHeight);
                laserCanvas.width = Math.round(laserCssWidth * dpr);
                laserCanvas.height = Math.round(laserCssHeight * dpr);
                laserCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
            }
        };
        resizeLaser();
        window.addEventListener('resize', resizeLaser);
        if (window.ResizeObserver && laserCanvas.parentElement) {
            new ResizeObserver(resizeLaser).observe(laserCanvas.parentElement);
        }

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                laserTrail = [];
                if (laserAnimId) {
                    cancelAnimationFrame(laserAnimId);
                    laserAnimId = null;
                }
            } else if (isLaserActive || Object.keys(remoteLasers).length > 0) {
                startLaserLoop();
            }
        });

        const main = document.getElementById('workspace-main');
        if (main) {
            main.addEventListener('mousemove', handleLaserMouseMove);
            main.addEventListener('mouseenter', (e) => {
                if (isLaserActive) {
                    localLaser.inBounds = true;
                    handleLaserMouseMove(e);
                }
            });
            main.addEventListener('mouseleave', () => {
                if (isLaserActive) {
                    localLaser.inBounds = false;
                    broadcastLaser(true);
                }
            });

            // Touch support for both Collaborator Laser and Presenter Spotlight
            main.addEventListener('touchstart', (e) => {
                if ((!isLaserActive && !isSpotlightMode) || !e.touches || !e.touches[0]) return;
                handleLaserTouch(e);
            }, { passive: true });
            main.addEventListener('touchmove', (e) => {
                if ((!isLaserActive && !isSpotlightMode) || !e.touches || !e.touches[0]) return;
                handleLaserTouch(e);
            }, { passive: true });
            const endTouchLaser = () => {
                if (isLaserActive) {
                    localLaser.inBounds = false;
                    broadcastLaser(true);
                }
            };
            main.addEventListener('touchend', endTouchLaser, { passive: true });
            main.addEventListener('touchcancel', endTouchLaser, { passive: true });
        }

        if (hudLaserBtn) {
            hudLaserBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleLaserPointer();
            });
        }
        if (spotlightToggleBtn) {
            spotlightToggleBtn.addEventListener('click', () => togglePresenterSpotlight());
        }
    }

    function toggleLaserPointer(forcedState) {
        const nextLaserState = typeof forcedState === 'boolean' ? forcedState : !isLaserActive;
        if (nextLaserState && reduceMotionEnabled) {
            showToast("Laser pointer is off while Reduce Motion is on.", 'info');
            return;
        }
        isLaserActive = nextLaserState;
        const main = document.getElementById('workspace-main');
        if (main) main.classList.toggle('laser-active', isLaserActive);
        if (hudLaserBtn) hudLaserBtn.classList.toggle('active', isLaserActive);

        if (isLaserActive) {
            if (localLaser.x === null && laserCanvas) {
                localLaser.x = laserCssWidth / 2;
                localLaser.y = laserCssHeight / 2;
                localLaser.nx = 0.5;
                localLaser.ny = 0.5;
                localLaser.paneTabId = activeTabId;
            }
            localLaser.visible = true;
            localLaser.inBounds = true;
            startLaserLoop();
            broadcastLaser(true);
            showToast("🔦 Laser Pointer Active! Click or move to point", 'info');
        } else {
            localLaser.visible = false;
            localLaser.inBounds = false;
            laserTrail = [];
            broadcastLaser(true);
        }
    }

    function handleLaserTouch(e) {
        if (!laserCanvas || !e.touches || !e.touches[0]) return;
        const touch = e.touches[0];
        handleLaserPointerMove(touch.clientX, touch.clientY);
    }

    function handleLaserMouseMove(e) {
        handleLaserPointerMove(e.clientX, e.clientY);
    }

    function handleLaserPointerMove(clientX, clientY) {
        if (!laserCanvas) return;
        const rect = laserCanvas.getBoundingClientRect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;
        const inBounds = (x >= 0 && x <= rect.width && y >= 0 && y <= rect.height);

        if (isSpotlightMode) {
            const main = document.getElementById('workspace-main');
            if (main) {
                main.style.setProperty('--spotlight-x', `${x}px`);
                main.style.setProperty('--spotlight-y', `${y}px`);
            }
        }

        if (!isLaserActive) return;

        localLaser.x = x;
        localLaser.y = y;
        localLaser.visible = true;
        localLaser.inBounds = inBounds;

        // Hit-test Pane 1 vs Pane 2 in 2-Note Split View and normalize coordinates to [0..1]
        let targetTabId = activeTabId;
        if (multiNoteMode === 2 && multiPaneTabs.pane2 && multiPaneTabs.pane2 !== activeTabId) {
            const p2Box = getLaserPaneBox(multiPaneTabs.pane2);
            if (x >= p2Box.left && x <= p2Box.left + p2Box.width && y >= p2Box.top && y <= p2Box.top + p2Box.height) {
                targetTabId = multiPaneTabs.pane2;
            }
        }
        const box = getLaserPaneBox(targetTabId);
        localLaser.paneTabId = targetTabId;
        localLaser.nx = Math.max(0, Math.min(1, (x - box.left) / Math.max(1, box.width)));
        localLaser.ny = Math.max(0, Math.min(1, (y - box.top) / Math.max(1, box.height)));

        const now = Date.now();
        const lastPt = laserTrail[laserTrail.length - 1];
        if (!lastPt || Math.hypot(x - lastPt.x, y - lastPt.y) > 2) {
            laserTrail.push({ x, y, time: now });
            if (laserTrail.length > 35) laserTrail.shift();
        }

        startLaserLoop();
        broadcastLaser();
    }

    let laserSyncTimeout = null;
    let lastLaserBroadcast = 0;
    function broadcastLaser(immediate = false) {
        if (!currentToken || isBurnMode || isReadOnly || isDuressUnlocked) return;
        const now = Date.now();

        const activeTabForLaser = localLaser.paneTabId || ((multiNoteMode === 2 && lastFocusedPane === 2 && multiPaneTabs.pane2) ? multiPaneTabs.pane2 : activeTabId);
        const tabObj = tabsData[activeTabForLaser];
        if (tabObj && tabObj.is_secret && !tabObj.secret_pass) return;

        const hasValidNorm = typeof localLaser.nx === 'number' && typeof localLaser.ny === 'number';
        const laserData = (isLaserActive && localLaser.visible && localLaser.inBounds && localLaser.x !== null) ? {
            active: true,
            x: hasValidNorm ? +localLaser.nx.toFixed(4) : +(localLaser.x / Math.max(1, laserCssWidth)).toFixed(4),
            y: hasValidNorm ? +localLaser.ny.toFixed(4) : +(localLaser.y / Math.max(1, laserCssHeight)).toFixed(4),
            normalized: true,
            color: getPeerColor(myDeviceId).color,
            name: myUsername || 'Collaborator',
            tabId: activeTabForLaser,
            timestamp: now
        } : {
            active: false,
            tabId: activeTabForLaser,
            timestamp: now
        };

        // Broadcast to local tabs instantly
        broadcastLocalSync({
            type: 'laser_presence',
            senderId: myDeviceId,
            laser: laserData
        });

        if (!db || isCloudQuotaExceeded) return;
        const hasRemotePeers = Object.keys(peerCursorsData).some(id => id !== myDeviceId && peerCursorsData[id] && !peerCursorsData[id].isLocalTab);
        if (!hasRemotePeers) return; // Zero Firestore writes if alone or only local tabs are open
        const laserInterval = 120;
        if (!immediate && now - lastLaserBroadcast < laserInterval) {
            if (!laserSyncTimeout) {
                laserSyncTimeout = setTimeout(() => {
                    laserSyncTimeout = null;
                    broadcastLaser(true);
                }, laserInterval - (now - lastLaserBroadcast));
            }
            return;
        }
        lastLaserBroadcast = now;
        clearTimeout(laserSyncTimeout);
        laserSyncTimeout = null;

        const updatePayload = {};
        updatePayload[`cursors.${myDeviceId}.laser`] = laserData;
        liveWriter().update(updatePayload).catch(() => {});
    }

    function startLaserLoop() {
        if (laserAnimId || document.hidden) return;
        function renderLaserFrame() {
            if (document.hidden) {
                laserAnimId = null;
                return;
            }
            let keepAnimating = false;

            if (laserCtx && laserCanvas) {
                laserCtx.clearRect(0, 0, laserCssWidth, laserCssHeight);
                const now = Date.now();

                // 1. Draw local laser pointer
                if (isLaserActive || localLaser.opacity > 0.01 || laserTrail.length > 0) {
                    const targetOp = (isLaserActive && localLaser.visible && localLaser.inBounds && localLaser.x !== null) ? 1 : 0;
                    localLaser.opacity += (targetOp - localLaser.opacity) * 0.25;
                    if (localLaser.opacity < 0.008 && targetOp === 0) localLaser.opacity = 0;

                    while (laserTrail.length > 0 && (now - laserTrail[0].time > 650)) {
                        laserTrail.shift();
                    }

                    if (isLaserActive || localLaser.opacity > 0.01 || laserTrail.length > 0) {
                        keepAnimating = true;
                    }

                    if (localLaser.opacity > 0.01 && localLaser.x !== null && localLaser.y !== null) {
                        const myColor = getPeerColor(myDeviceId).color;

                        if (laserTrail.length > 1) {
                            laserCtx.save();
                            laserCtx.lineCap = 'round';
                            laserCtx.lineJoin = 'round';
                            for (let i = 1; i < laserTrail.length; i++) {
                                const p1 = laserTrail[i - 1];
                                const p2 = laserTrail[i];
                                const age = now - p2.time;
                                if (age > 650) continue;
                                const factor = 1 - (age / 650);
                                const alpha = factor * localLaser.opacity * 0.85;

                                laserCtx.strokeStyle = myColor;
                                laserCtx.globalAlpha = alpha;
                                laserCtx.lineWidth = Math.max(1.2, 4.8 * factor);
                                laserCtx.shadowColor = myColor;
                                laserCtx.shadowBlur = 12 * factor;

                                laserCtx.beginPath();
                                laserCtx.moveTo(p1.x, p1.y);
                                laserCtx.lineTo(p2.x, p2.y);
                                laserCtx.stroke();
                            }
                            laserCtx.restore();
                        }

                        drawLaserHead(localLaser.x, localLaser.y, myColor, localLaser.opacity, now);
                    }
                }

                // 2. Draw remote collaborator lasers
                for (let cid in remoteLasers) {
                    const rLaser = remoteLasers[cid];
                    if (rLaser && rLaser.active && (now - rLaser.lastUpdate < 8000)) {
                        keepAnimating = true;
                        const laserTabId = rLaser.tabId || (peerCursorsData[cid] ? peerCursorsData[cid].tabId : 'main');
                        const targetTab = tabsData[laserTabId];
                        if (targetTab && targetTab.is_secret && !targetTab.secret_pass) continue;

                        const isVisibleInPane1 = (laserTabId === activeTabId);
                        const isVisibleInPane2 = (multiNoteMode === 2 && multiPaneTabs.pane2 === laserTabId);
                        if (!isVisibleInPane1 && !isVisibleInPane2) {
                            continue;
                        }

                        // Interpolate in source space, then map normalized coords into target pane pixels
                        rLaser.x += (rLaser.targetX - rLaser.x) * 0.35;
                        rLaser.y += (rLaser.targetY - rLaser.y) * 0.35;

                        let drawX = rLaser.x;
                        let drawY = rLaser.y;
                        if (rLaser.normalized) {
                            const box = getLaserPaneBox(laserTabId);
                            drawX = box.left + (Math.max(0, Math.min(1, rLaser.x)) * box.width);
                            drawY = box.top + (Math.max(0, Math.min(1, rLaser.y)) * box.height);
                        }

                        if (!rLaser.trail) rLaser.trail = [];
                        const lastPt = rLaser.trail[rLaser.trail.length - 1];
                        if (!lastPt || Math.hypot(drawX - lastPt.x, drawY - lastPt.y) > 2) {
                            rLaser.trail.push({ x: drawX, y: drawY, time: now });
                            if (rLaser.trail.length > 35) rLaser.trail.shift();
                        }

                        if (rLaser.trail && rLaser.trail.length > 0) {
                            while (rLaser.trail.length > 0 && (now - rLaser.trail[0].time > 650)) {
                                rLaser.trail.shift();
                            }
                            if (rLaser.trail.length > 1) {
                                laserCtx.save();
                                laserCtx.lineCap = 'round';
                                laserCtx.lineJoin = 'round';
                                for (let i = 1; i < rLaser.trail.length; i++) {
                                    const p1 = rLaser.trail[i - 1];
                                    const p2 = rLaser.trail[i];
                                    const age = now - p2.time;
                                    if (age > 650) continue;
                                    const factor = 1 - (age / 650);
                                    laserCtx.strokeStyle = rLaser.color;
                                    laserCtx.globalAlpha = factor * 0.8;
                                    laserCtx.lineWidth = Math.max(1.2, 4.2 * factor);
                                    laserCtx.shadowColor = rLaser.color;
                                    laserCtx.shadowBlur = 10 * factor;
                                    laserCtx.beginPath();
                                    laserCtx.moveTo(p1.x, p1.y);
                                    laserCtx.lineTo(p2.x, p2.y);
                                    laserCtx.stroke();
                                }
                                laserCtx.restore();
                            }
                        }

                        drawLaserHead(drawX, drawY, rLaser.color, 1, now);
                        drawLaserBadge(drawX, drawY, rLaser.name, rLaser.color);
                    } else if (rLaser && (now - rLaser.lastUpdate >= 8000)) {
                        delete remoteLasers[cid];
                    }
                }
            }

            if (keepAnimating) {
                laserAnimId = requestAnimationFrame(renderLaserFrame);
            } else {
                laserAnimId = null;
            }
        }
        laserAnimId = requestAnimationFrame(renderLaserFrame);
    }

    function drawLaserHead(x, y, color, opacity, now) {
        if (!laserCtx || reduceMotionEnabled) return;
        const pulse = (Math.sin(now / 140) + 1) * 0.5; // 0 to 1
        const pulseR = 7 + (pulse * 3.5);

        laserCtx.save();

        // 1. Concentric breathing aura ring
        laserCtx.beginPath();
        laserCtx.arc(x, y, pulseR, 0, Math.PI * 2);
        laserCtx.strokeStyle = color;
        laserCtx.lineWidth = 1.6;
        laserCtx.globalAlpha = (0.35 + (pulse * 0.35)) * opacity;
        laserCtx.shadowColor = color;
        laserCtx.shadowBlur = 12;
        laserCtx.stroke();

        // 2. High-intensity saturated glow sphere
        laserCtx.beginPath();
        laserCtx.arc(x, y, 4.8, 0, Math.PI * 2);
        laserCtx.fillStyle = color;
        laserCtx.globalAlpha = 0.9 * opacity;
        laserCtx.shadowColor = color;
        laserCtx.shadowBlur = 22;
        laserCtx.fill();

        // 3. Incandescent white center diode core
        laserCtx.beginPath();
        laserCtx.arc(x, y, 2.4, 0, Math.PI * 2);
        laserCtx.fillStyle = '#ffffff';
        laserCtx.globalAlpha = opacity;
        laserCtx.shadowColor = '#ffffff';
        laserCtx.shadowBlur = 8;
        laserCtx.fill();

        // 4. Subtle optical flare crosshair
        laserCtx.beginPath();
        laserCtx.moveTo(x - 6, y);
        laserCtx.lineTo(x + 6, y);
        laserCtx.moveTo(x, y - 6);
        laserCtx.lineTo(x, y + 6);
        laserCtx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
        laserCtx.lineWidth = 0.9;
        laserCtx.globalAlpha = 0.75 * opacity;
        laserCtx.stroke();

        laserCtx.restore();
    }

    function drawLaserBadge(x, y, name, color) {
        if (!laserCtx || !name) return;
        const label = `${name} 🔦`;
        laserCtx.save();
        laserCtx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        const textWidth = laserCtx.measureText(label).width;
        const padX = 8;
        const badgeW = textWidth + (padX * 2);
        const badgeH = 20;
        const badgeX = Math.max(4, Math.min(laserCssWidth - badgeW - 4, x - (badgeW / 2)));
        const badgeY = Math.max(4, y - 28);

        // Rounded badge background
        laserCtx.fillStyle = 'rgba(10, 15, 29, 0.92)';
        laserCtx.strokeStyle = color;
        laserCtx.lineWidth = 1;
        laserCtx.shadowColor = 'rgba(0, 0, 0, 0.6)';
        laserCtx.shadowBlur = 6;

        laserCtx.beginPath();
        if (laserCtx.roundRect) {
            laserCtx.roundRect(badgeX, badgeY, badgeW, badgeH, 5);
        } else {
            laserCtx.rect(badgeX, badgeY, badgeW, badgeH);
        }
        laserCtx.fill();
        laserCtx.stroke();

        // Badge text
        laserCtx.shadowBlur = 0;
        laserCtx.fillStyle = '#ffffff';
        laserCtx.textBaseline = 'middle';
        laserCtx.fillText(label, badgeX + padX, badgeY + (badgeH / 2));
        laserCtx.restore();
    }

    function togglePresenterSpotlight() {
        isSpotlightMode = !isSpotlightMode;
        document.body.classList.toggle('spotlight-active', isSpotlightMode);
        if (spotlightToggleBtn) spotlightToggleBtn.classList.toggle('active', isSpotlightMode);
        if (isSpotlightMode) {
            showToast("🔦 Presenter Spotlight Active", 'info');
        } else {
            showToast("Spotlight deactivated", 'info');
        }
    }

    // =========================================================================
    // 2. LIVE SANDBOXED CODE RUNNER ENGINE
    // =========================================================================
    function initCodeRunner() {
        if (hudRunnerBtn) hudRunnerBtn.addEventListener('click', () => toggleCodeRunner());
        if (codeRunnerToggleBtn) codeRunnerToggleBtn.addEventListener('click', () => toggleCodeRunner());
        if (runCodeBtn) runCodeBtn.addEventListener('click', () => runCodeSandbox());
        if (clearConsoleBtn) clearConsoleBtn.addEventListener('click', () => {
            if (consoleOutput) consoleOutput.innerHTML = '';
        });
        if (closeRunnerBtn) closeRunnerBtn.addEventListener('click', () => toggleCodeRunner(false));
    }

    let activeJsSandboxFrame = null;
    let activeJsSandboxTimer = null;
    let jsSandboxMsgCount = 0;
    const ALLOWED_CONSOLE_LEVELS = new Set(['log', 'info', 'warn', 'error', 'return']);

    function teardownCodeSandboxes() {
        if (activeJsSandboxTimer) {
            clearTimeout(activeJsSandboxTimer);
            activeJsSandboxTimer = null;
        }
        if (activeJsSandboxFrame) {
            try { activeJsSandboxFrame.remove(); } catch (e) {}
            activeJsSandboxFrame = null;
        }
        if (sandboxIframe) {
            try {
                sandboxIframe.removeAttribute('srcdoc');
                sandboxIframe.src = 'about:blank';
            } catch (e) {}
        }
    }

    function getActiveCodeRunnerTarget() {
        const usePane2 = multiNoteMode === 2 && lastFocusedPane === 2 && multiPaneTabs.pane2 && tabsData[multiPaneTabs.pane2] && multiPane2Editor;
        const tid = usePane2 ? multiPaneTabs.pane2 : activeTabId;
        const tab = tabsData[tid];
        const ed = usePane2 ? multiPane2Editor : editor;
        return { tid, tab, ed, usePane2 };
    }

    function toggleCodeRunner(forceState) {
        if (!codeRunnerDrawer) return;
        const willShow = typeof forceState === 'boolean' ? forceState : codeRunnerDrawer.classList.contains('hidden');
        if (willShow) {
            const { tab } = getActiveCodeRunnerTarget();
            if (tab && tab.is_secret && !tab.secret_pass) {
                showToast("Unlock this secret tab before running code.", "warning");
                return;
            }
            if (tab && tab.name && tab.name.endsWith('.draw')) {
                showToast("Code Runner cannot execute whiteboard (.draw) tabs.", "info");
                return;
            }
            codeRunnerDrawer.classList.remove('hidden');
            updateCodeRunnerBadge();
            runCodeSandbox();
        } else {
            codeRunnerDrawer.classList.add('hidden');
            teardownCodeSandboxes();
        }
    }

    function updateCodeRunnerBadge() {
        const { tab } = getActiveCodeRunnerTarget();
        if (!runnerModeBadge || !tab) return;
        const name = (tab.name || '').toLowerCase();
        if (name.endsWith('.js')) {
            runnerModeBadge.innerText = 'JavaScript';
            if (sandboxIframeContainer) sandboxIframeContainer.classList.add('hidden');
            if (consoleOutput) consoleOutput.classList.remove('hidden');
        } else if (name.endsWith('.html') || name.endsWith('.svg')) {
            runnerModeBadge.innerText = name.endsWith('.html') ? 'HTML Sandbox' : 'SVG Sandbox';
            if (sandboxIframeContainer) sandboxIframeContainer.classList.remove('hidden');
            if (consoleOutput) consoleOutput.classList.add('hidden');
        } else {
            runnerModeBadge.innerText = 'JS Eval';
            if (sandboxIframeContainer) sandboxIframeContainer.classList.add('hidden');
            if (consoleOutput) consoleOutput.classList.remove('hidden');
        }
    }

    function appendConsoleEntry(level, text) {
        if (!consoleOutput) return;
        const safeLevel = ALLOWED_CONSOLE_LEVELS.has(level) ? level : 'log';
        const rawStr = String(text ?? '');
        const safeText = rawStr.length > 4000 ? rawStr.slice(0, 4000) + '... [truncated]' : rawStr;

        const entry = document.createElement('div');
        entry.className = `console-log-entry console-${safeLevel}`;
        const timeSpan = document.createElement('span');
        timeSpan.className = 'console-time';
        timeSpan.textContent = `[${new Date().toLocaleTimeString()}]`;
        const msgSpan = document.createElement('span');
        msgSpan.className = 'console-msg';
        msgSpan.textContent = safeText;
        entry.appendChild(timeSpan);
        entry.appendChild(document.createTextNode(' '));
        entry.appendChild(msgSpan);
        consoleOutput.appendChild(entry);

        while (consoleOutput.childNodes.length > 200) {
            consoleOutput.removeChild(consoleOutput.firstChild);
        }
        consoleOutput.scrollTop = consoleOutput.scrollHeight;
    }

    // Isolated runner lives in its own document so the app can keep a strict
    // script-src 'self' CSP (srcdoc/blob iframes would inherit it).
    let sandboxRunSeq = 0;
    function bootSandboxFrame(frame) {
        return new Promise((resolve) => {
            if (!frame) { resolve(false); return; }
            let settled = false;
            const onMsg = (e) => {
                if (e.source !== frame.contentWindow) return;
                if (e.data && e.data.qpType === 'ready') {
                    settled = true;
                    window.removeEventListener('message', onMsg);
                    resolve(true);
                }
            };
            window.addEventListener('message', onMsg);
            frame.src = 'sandbox.html?r=' + generateCryptoRandom(8);
            setTimeout(() => {
                if (!settled) { window.removeEventListener('message', onMsg); resolve(false); }
            }, 2000);
        });
    }

    function runCodeSandbox() {
        const { tab, ed, usePane2 } = getActiveCodeRunnerTarget();
        if (!ed || !tab) return;
        if (tab.is_secret && !tab.secret_pass) {
            showToast("Unlock this secret tab before running code.", "warning");
            return;
        }
        if (tab.name && tab.name.endsWith('.draw')) {
            showToast("Code Runner cannot execute whiteboard (.draw) tabs.", "info");
            return;
        }
        if (usePane2) {
            if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
        } else {
            if (glitchInterval) stopCipherGlitchAnimation();
        }
        const code = ed.value || '';
        const name = (tab.name || '').toLowerCase();
        updateCodeRunnerBadge();

        if (name.endsWith('.html') || name.endsWith('.svg')) {
            teardownCodeSandboxes();
            if (sandboxIframe) {
                jsSandboxMsgCount = 0;
                const styleTag = '<style>html,body{margin:0;padding:12px;background:#0b0f19;color:#e2e8f0;font:13px/1.5 ui-monospace,monospace;}svg{max-width:100%;height:auto;}</style>';
                let docHtml = code;
                if (name.endsWith('.svg')) {
                    docHtml = `<!DOCTYPE html><html><head>${styleTag}</head><body style="display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box;">${code}</body></html>`;
                } else if (!/<html[\s>]/i.test(code)) {
                    docHtml = `<!DOCTYPE html><html><head>${styleTag}</head><body>${code}</body></html>`;
                }
                const seq = ++sandboxRunSeq;
                appendConsoleEntry('info', `Rendering ${tab.name} in isolated sandbox...`);
                bootSandboxFrame(sandboxIframe).then((ready) => {
                    if (seq !== sandboxRunSeq) return;
                    if (!ready) { appendConsoleEntry('error', 'Sandbox unavailable. Check your connection and run again.'); return; }
                    try { sandboxIframe.contentWindow.postMessage({ qpType: 'html', html: docHtml }, '*'); } catch (e) {}
                    appendConsoleEntry('info', `Rendered ${tab.name} in isolated sandbox.`);
                });
            }
            return;
        }

        appendConsoleEntry('info', `▶ Executing JavaScript (${tab.name})...`);
        teardownCodeSandboxes();
        jsSandboxMsgCount = 0;

        const frame = document.createElement('iframe');
        frame.style.display = 'none';
        frame.sandbox = 'allow-scripts';
        document.body.appendChild(frame);
        activeJsSandboxFrame = frame;

        bootSandboxFrame(frame).then((ready) => {
            if (activeJsSandboxFrame !== frame) return;
            if (!ready) {
                appendConsoleEntry('error', 'Sandbox unavailable. Check your connection and run again.');
                teardownCodeSandboxes();
                return;
            }
            try { frame.contentWindow.postMessage({ qpType: 'js', code: String(code) }, '*'); } catch (e) {}
            clearTimeout(activeJsSandboxTimer);
            activeJsSandboxTimer = setTimeout(() => {
                try { frame.remove(); } catch (e) {}
                if (activeJsSandboxFrame === frame) activeJsSandboxFrame = null;
                activeJsSandboxTimer = null;
            }, 3000);
        });
        activeJsSandboxTimer = setTimeout(() => {
            try { frame.remove(); } catch (e) {}
            if (activeJsSandboxFrame === frame) activeJsSandboxFrame = null;
            activeJsSandboxTimer = null;
        }, 3000);
    }

    window.addEventListener('message', (e) => {
        const validJs = activeJsSandboxFrame && e.source === activeJsSandboxFrame.contentWindow;
        const validHtml = sandboxIframe && e.source === sandboxIframe.contentWindow;
        if (!validJs && !validHtml) return;
        if (e.data && e.data.type === 'qp-console') {
            if (jsSandboxMsgCount > 155) return;
            jsSandboxMsgCount++;
            appendConsoleEntry(e.data.level, e.data.text);
        }
    });

    // =========================================================================
    // 3. TYPEWRITER SCROLL & FOCUS DIMMING ("HEMINGWAY MODE")
    // =========================================================================
    function initTypewriterAndFocus() {
        if (typewriterToggleBtn) typewriterToggleBtn.addEventListener('click', toggleTypewriterMode);
        if (focusToggleBtn) focusToggleBtn.addEventListener('click', toggleFocusMode);
    }

    function toggleTypewriterMode() {
        isTypewriterMode = !isTypewriterMode;
        document.body.classList.toggle('typewriter-mode', isTypewriterMode);
        if (typewriterToggleBtn) typewriterToggleBtn.classList.toggle('active', isTypewriterMode);
        if (isTypewriterMode) {
            centerCurrentEditorLine(false);
            showToast("📜 Typewriter Scroll Active", 'info');
        } else {
            showToast("Typewriter Scroll off", 'info');
        }
    }

    let focusDimmingRaf = null;
    function scheduleFocusDimmingUpdate() {
        if (!isFocusMode) return;
        if (focusDimmingRaf) cancelAnimationFrame(focusDimmingRaf);
        focusDimmingRaf = requestAnimationFrame(updateFocusDimming);
    }

    function getParagraphBounds() {
        if (!editor || !editorMirror) return { top: 24, height: 32, paddingLeft: 36 };
        const val = editor.value || '';
        const selStart = Math.min(editor.selectionStart || 0, editor.selectionEnd || 0);
        const selEnd = Math.max(editor.selectionStart || 0, editor.selectionEnd || 0);

        const style = window.getComputedStyle(editor);
        editorMirror.style.display = 'block';
        editorMirror.style.fontFamily = style.fontFamily;
        editorMirror.style.fontSize = style.fontSize;
        editorMirror.style.fontWeight = style.fontWeight;
        editorMirror.style.lineHeight = style.lineHeight;
        editorMirror.style.letterSpacing = style.letterSpacing;
        editorMirror.style.wordSpacing = style.wordSpacing;
        editorMirror.style.tabSize = style.tabSize;
        editorMirror.style.paddingTop = style.paddingTop;
        editorMirror.style.paddingRight = style.paddingRight;
        editorMirror.style.paddingBottom = style.paddingBottom;
        editorMirror.style.paddingLeft = style.paddingLeft;
        editorMirror.style.borderStyle = 'solid';
        editorMirror.style.borderTopWidth = style.borderTopWidth;
        editorMirror.style.borderRightWidth = style.borderRightWidth;
        editorMirror.style.borderBottomWidth = style.borderBottomWidth;
        editorMirror.style.borderLeftWidth = style.borderLeftWidth;
        editorMirror.style.setProperty('width', `${editor.clientWidth}px`, 'important');
        editorMirror.style.boxSizing = 'border-box';
        editorMirror.style.whiteSpace = 'pre-wrap';
        editorMirror.style.wordBreak = 'break-word';
        editorMirror.style.wordWrap = 'break-word';
        editorMirror.style.overflowWrap = 'break-word';

        editorMirror.innerHTML = '';

        const textBefore = val.substring(0, selStart);
        if (textBefore) {
            editorMirror.appendChild(document.createTextNode(textBefore));
        }

        // Zero-width start marker avoids duplicating the first selected character
        const startMarker = document.createElement('span');
        startMarker.textContent = '\u200B';
        editorMirror.appendChild(startMarker);

        let endMarker = startMarker;
        if (selEnd > selStart) {
            const middle = val.substring(selStart, selEnd);
            if (middle) editorMirror.appendChild(document.createTextNode(middle));
            endMarker = document.createElement('span');
            endMarker.textContent = '\u200B';
            editorMirror.appendChild(endMarker);
        }

        const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) * 1.7) || 28;
        const top = startMarker.offsetTop - editor.scrollTop;
        const endTop = (selEnd > selStart) ? (endMarker.offsetTop - editor.scrollTop) : top;
        const height = Math.max(lineHeight, (endTop - top) + lineHeight);

        return { top, height, paddingLeft: parseFloat(style.paddingLeft) || 36 };
    }

    function updateFocusDimming() {
        const activeTab = tabsData[activeTabId];
        const isEditorHidden = !editor ||
            editor.style.display === 'none' ||
            (isMarkdown && !isSplitMode) ||
            (activeTab && ((activeTab.name && activeTab.name.endsWith('.draw')) || (activeTab.is_secret && !activeTab.secret_pass)));

        if (!isFocusMode || isEditorHidden) {
            if (focusLineIndicator) focusLineIndicator.style.opacity = '0';
            return;
        }
        const { top, height, paddingLeft } = getParagraphBounds();

        editor.style.setProperty('--focus-top', `${top}px`);
        editor.style.setProperty('--focus-height', `${height}px`);

        if (focusLineIndicator) {
            const isInViewport = (top + height > 0) && (top < editor.clientHeight);
            if (!isInViewport) {
                focusLineIndicator.style.opacity = '0';
            } else {
                const clampedTop = Math.max(0, top);
                const clampedHeight = Math.max(0, Math.min(top + height, editor.clientHeight) - clampedTop);
                focusLineIndicator.style.opacity = '1';
                focusLineIndicator.style.top = `${clampedTop + (editor.offsetTop || 0)}px`;
                focusLineIndicator.style.height = `${clampedHeight}px`;
                focusLineIndicator.style.left = `${Math.max(8, paddingLeft - 18)}px`;
            }
        }
    }

    function toggleFocusMode() {
        isFocusMode = !isFocusMode;
        document.body.classList.toggle('focus-mode', isFocusMode);
        if (focusToggleBtn) focusToggleBtn.classList.toggle('active', isFocusMode);
        if (isFocusMode) {
            if (editor && editor.style.display !== 'none' && !isMarkdown) {
                editor.focus();
            }
            updateFocusDimming();
            showToast("🎯 Focus Dimming Active", 'info');
        } else {
            if (editor) {
                editor.style.removeProperty('--focus-top');
                editor.style.removeProperty('--focus-height');
            }
            if (focusLineIndicator) focusLineIndicator.style.opacity = '0';
            showToast("Focus Dimming off", 'info');
        }
    }

    function centerCurrentEditorLine(instant = false) {
        if (!isTypewriterMode || !editor || editor.style.display === 'none') return;
        // Do not fight the user while selecting a range of text
        if (editor.selectionStart !== editor.selectionEnd) return;
        const coords = getCaretCoordinates(editor, editor.selectionStart || 0);
        if (!coords || typeof coords.localTop !== 'number') return;
        const targetScroll = Math.max(0, coords.localTop - (editor.clientHeight / 2));
        if (instant) {
            editor.scrollTop = targetScroll;
        } else {
            editor.scrollTo({ top: targetScroll, behavior: 'smooth' });
        }
    }

    // =========================================================================
    // 4. INLINE SLASH COMMAND SNIPPET EXPANDER
    // =========================================================================
    const SLASH_TEMPLATES = [
        {
            key: 'poll',
            label: 'Interactive Poll',
            hint: '[poll: ...]',
            icon: '📊',
            snippet: '\n[poll: What should we prioritize next? | Feature A | Feature B | Bug Fixes | Docs]\n\n'
        },
        {
            key: 'table',
            label: 'Markdown Table',
            hint: '3x3 Grid',
            icon: '📋',
            snippet: '\n| Metric | Q3 Target | Actual |\n| :--- | :--- | :--- |\n| Users | 10,000 | 14,250 |\n| Latency | < 50ms | 32ms |\n| Uptime | 99.9% | 99.99% |\n\n'
        },
        {
            key: 'date',
            label: 'Current Date & Time',
            hint: 'Timestamp',
            icon: '📅',
            snippet: () => `**${new Date().toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}** `
        },
        {
            key: 'meeting',
            label: 'Meeting Agenda',
            hint: 'Template',
            icon: '📝',
            snippet: () => '\n# 🗓️ Meeting Notes - ' + new Date().toLocaleDateString() + '\n**Attendees:** Anon\n\n## 🎯 Objectives\n- [ ] Align on release deliverables\n- [ ] Review pending PRs\n\n## 💬 Discussion Notes\n- \n\n## ⚡ Action Items\n- [ ] \n\n'
        },
        {
            key: 'mermaid',
            label: 'Mermaid Diagram',
            hint: 'Flowchart',
            icon: '📐',
            snippet: '\n```mermaid\ngraph TD\n    A[Client Browser] -->|E2EE Ciphertext| B(Zero-Knowledge Relay)\n    B --> C[(Firestore Storage)]\n    A -->|Direct P2P DataChannel| D[Collaborator Peer]\n```\n\n'
        },
        {
            key: 'math',
            label: 'KaTeX Math Formula',
            hint: 'Equation',
            icon: '🧮',
            snippet: '\n$$\\int_{-\\infty}^{\\infty} e^{-x^2} dx = \\sqrt{\\pi}$$\n\n'
        },
        {
            key: 'code',
            label: 'Code Block',
            hint: 'JavaScript',
            icon: '💻',
            snippet: '\n```javascript\nfunction calculateMomentum(velocity, mass) {\n    return velocity * mass;\n}\n```\n\n'
        },
        {
            key: 'task',
            label: 'Task Checkbox',
            hint: '- [ ]',
            icon: '☑️',
            snippet: '\n- [ ] '
        },
        {
            key: 'lorem',
            label: 'Lorem Ipsum',
            hint: 'Placeholder',
            icon: '📜',
            snippet: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. '
        }
    ];

    function initSlashCommands() {
        if (!editor) return;

        editor.addEventListener('input', (e) => {
            handleEditorSlashInput(e);
            if (isTypewriterMode) centerCurrentEditorLine(true);
        });

        editor.addEventListener('click', () => {
            if (isTypewriterMode) centerCurrentEditorLine(false);
            if (slashActive) closeSlashPopup();
        });

        editor.addEventListener('blur', () => {
            if (slashActive) {
                setTimeout(() => {
                    if (slashActive && document.activeElement !== editor) closeSlashPopup();
                }, 120);
            }
        });

        editor.addEventListener('keyup', (e) => {
            if (isTypewriterMode && (e.key.startsWith('Arrow') || e.key === 'Enter')) centerCurrentEditorLine(false);
            if (slashActive && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End')) {
                const pos = editor.selectionStart;
                if (pos <= slashStartIndex || editor.value.charAt(slashStartIndex) !== '/') {
                    closeSlashPopup();
                }
            }
        });

        editor.addEventListener('keydown', (e) => {
            if (slashActive) {
                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (slashFilteredTemplates.length > 0) {
                        slashSelectedIndex = (slashSelectedIndex + 1) % slashFilteredTemplates.length;
                        updateSlashSelectionUI();
                    }
                    return;
                }
                if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (slashFilteredTemplates.length > 0) {
                        slashSelectedIndex = (slashSelectedIndex - 1 + slashFilteredTemplates.length) % slashFilteredTemplates.length;
                        updateSlashSelectionUI();
                    }
                    return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                    if (slashFilteredTemplates[slashSelectedIndex]) {
                        e.preventDefault();
                        insertSlashSnippet(slashFilteredTemplates[slashSelectedIndex]);
                        return;
                    } else if (e.key === 'Tab') {
                        closeSlashPopup();
                    }
                }
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeSlashPopup();
                    return;
                }
            }
        });
    }

    function updateSlashSelectionUI() {
        if (!slashItems) return;
        const nodes = slashItems.querySelectorAll('.slash-item');
        nodes.forEach((node, i) => {
            const active = i === slashSelectedIndex;
            node.classList.toggle('selected', active);
            if (active) node.scrollIntoView({ block: 'nearest' });
        });
    }

    function handleEditorSlashInput(e) {
        if (!editor || !slashPopup || isReadOnly || isBurnMode || editor.readOnly) return;
        const val = editor.value;
        const pos = editor.selectionStart;

        const charBefore = val.charAt(pos - 1);
        const charTwoBefore = pos > 1 ? val.charAt(pos - 2) : '\n';

        if (!slashActive && charBefore === '/' && (pos === 1 || charTwoBefore === '\n' || charTwoBefore === ' ' || charTwoBefore === '\t')) {
            slashActive = true;
            slashStartIndex = pos - 1;
            slashQuery = '';
            slashSelectedIndex = 0;
            showSlashPopup(pos);
            return;
        }

        if (slashActive) {
            if (pos <= slashStartIndex || val.charAt(slashStartIndex) !== '/') {
                closeSlashPopup();
                return;
            }
            slashQuery = val.substring(slashStartIndex + 1, pos);
            if (slashQuery.includes(' ') || slashQuery.includes('\n') || slashQuery.includes('\t')) {
                closeSlashPopup();
                return;
            }
            renderSlashResults();
        }
    }

    function showSlashPopup(pos) {
        if (!slashPopup || !editor) return;
        renderSlashResults();
        slashPopup.classList.remove('hidden');

        const coords = getCaretCoordinates(editor, pos);
        const main = document.getElementById('workspace-main');
        const boundsW = main ? main.clientWidth : window.innerWidth;
        const boundsH = main ? main.clientHeight : window.innerHeight;
        const popW = slashPopup.offsetWidth || 280;
        const popH = slashPopup.offsetHeight || 280;

        let left = coords.left + 12;
        let top = coords.top + 26;

        if (left + popW > boundsW - 10) left = Math.max(10, boundsW - popW - 10);
        if (top + popH > boundsH - 10) top = Math.max(10, coords.top - popH - 8);

        slashPopup.style.left = `${left}px`;
        slashPopup.style.top = `${top}px`;
    }

    function closeSlashPopup() {
        slashActive = false;
        if (slashPopup) slashPopup.classList.add('hidden');
    }

    function renderSlashResults() {
        if (!slashItems) return;
        slashItems.innerHTML = '';
        const q = slashQuery.toLowerCase();
        slashFilteredTemplates = SLASH_TEMPLATES.filter(t => t.key.includes(q) || t.label.toLowerCase().includes(q));

        if (slashFilteredTemplates.length === 0) {
            slashItems.innerHTML = '<div style="padding:10px;text-align:center;font-size:0.78rem;color:var(--text-muted);">No matching snippets</div>';
            slashSelectedIndex = 0;
            return;
        }

        if (slashSelectedIndex >= slashFilteredTemplates.length) slashSelectedIndex = 0;

        slashFilteredTemplates.forEach((item, idx) => {
            const div = document.createElement('div');
            div.className = `slash-item ${idx === slashSelectedIndex ? 'selected' : ''}`;
            div.innerHTML = `
                <div class="slash-item-left">
                    <span class="slash-item-icon">${item.icon}</span>
                    <span>${escapeHtml(item.label)}</span>
                </div>
                <span class="slash-item-hint">${escapeHtml(item.hint)}</span>
            `;
            div.addEventListener('mouseenter', () => {
                slashSelectedIndex = idx;
                const nodes = slashItems ? slashItems.querySelectorAll('.slash-item') : [];
                nodes.forEach((n, i) => n.classList.toggle('selected', i === idx));
            });
            div.addEventListener('mousedown', (e) => {
                e.preventDefault(); // Keep textarea focused and caret position intact
            });
            div.addEventListener('click', () => insertSlashSnippet(item));
            slashItems.appendChild(div);
        });
    }

    function insertSlashSnippet(template) {
        if (!editor || isReadOnly || isBurnMode || editor.readOnly) {
            closeSlashPopup();
            return;
        }
        if (glitchInterval) stopCipherGlitchAnimation();
        const pos = editor.selectionStart;
        const snippetText = typeof template.snippet === 'function' ? template.snippet() : template.snippet;

        insertTextPreservingUndo(editor, slashStartIndex, pos, snippetText);
        const newPos = slashStartIndex + snippetText.length;
        editor.selectionStart = editor.selectionEnd = newPos;

        closeSlashPopup();
        if (tabsData[activeTabId]) {
            tabsData[activeTabId].content = editor.value;
            dirtyTabIds.add(activeTabId);
            tabsContentDirty = true;
        }
        if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor && multiPane2Editor.value !== editor.value) {
            if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
            multiPane2Editor.value = editor.value;
            if (multiPanePreviews.pane2) updateMultiPanePreview(2);
        }
        broadcastLocalSync({
            type: 'tab_content',
            tid: activeTabId,
            content: editor.value,
            senderId: myDeviceId
        });
        updatePreview();
        updateHUD(editor);
        saveWorkspace();
        editor.focus();
        showToast(`Inserted ${template.label}!`, 'success');
    }

    // =========================================================================
    // 5. GHOST IMAGE STEGANOGRAPHY ENGINE (LSB PIXEL ENCODING)
    // =========================================================================
    let stegLoadedCarrierImg = null;

    function closeStegModalClean() {
        if (stegModal) stegModal.classList.add('hidden');
        if (stegHidePass) stegHidePass.value = '';
        if (stegRevealPass) stegRevealPass.value = '';
    }

    function initSteganography() {
        if (stegOpenBtn) stegOpenBtn.addEventListener('click', () => {
            if (stegModal) {
                stegModal.classList.remove('hidden');
                if (!stegLoadedCarrierImg) drawStegMatrixPattern();
            }
        });
        if (closeSteg) closeSteg.addEventListener('click', closeStegModalClean);

        if (stegTabHide && stegTabExtract) {
            stegTabHide.addEventListener('click', () => {
                stegTabHide.classList.add('active');
                stegTabExtract.classList.remove('active');
                if (stegPanelHide) stegPanelHide.classList.remove('hidden');
                if (stegPanelExtract) stegPanelExtract.classList.add('hidden');
            });
            stegTabExtract.addEventListener('click', () => {
                stegTabExtract.classList.add('active');
                stegTabHide.classList.remove('active');
                if (stegPanelExtract) stegPanelExtract.classList.remove('hidden');
                if (stegPanelHide) stegPanelHide.classList.add('hidden');
            });
        }

        if (stegGenPatternBtn) stegGenPatternBtn.addEventListener('click', () => drawStegMatrixPattern(false));
        if (stegLoadCurrentBtn) stegLoadCurrentBtn.addEventListener('click', () => {
            const activeTab = tabsData[activeTabId];
            if (activeTab && activeTab.is_secret && !activeTab.secret_pass) {
                showToast("Unlock this secret tab before loading it into Steganography.", "warning");
                return;
            }
            if (activeTab && activeTab.name && activeTab.name.endsWith('.draw')) {
                showToast("Whiteboard (.draw) tabs cannot be loaded as text.", "info");
                return;
            }
            if (glitchInterval) stopCipherGlitchAnimation();
            if (stegHideText && editor) stegHideText.value = editor.value;
        });

        if (stegCarrierFile) {
            stegCarrierFile.addEventListener('change', (e) => {
                if (e.target.files && e.target.files[0]) loadCarrierToCanvas(e.target.files[0]);
            });
        }

        if (stegEncodeBtn) stegEncodeBtn.addEventListener('click', encodeSteganography);
        if (stegDecodeBtn) stegDecodeBtn.addEventListener('click', decodeSteganography);

        if (stegRevealFile) {
            stegRevealFile.addEventListener('change', (e) => {
                if (e.target.files && e.target.files[0]) loadRevealPreview(e.target.files[0]);
            });
        }

        if (stegLoadEditorBtn) {
            stegLoadEditorBtn.addEventListener('click', () => {
                if (isReadOnly || isBurnMode || (editor && editor.readOnly)) {
                    showToast("Cannot modify workspace in Read-Only mode.", "error");
                    return;
                }
                const activeTab = tabsData[activeTabId];
                if (activeTab && activeTab.is_secret && !activeTab.secret_pass) {
                    showToast("Unlock this secret tab or open extracted text in a New Tab.", "warning");
                    return;
                }
                if (activeTab && activeTab.name && activeTab.name.endsWith('.draw')) {
                    showToast("Cannot overwrite a whiteboard (.draw) tab with text — use Open in New Tab.", "warning");
                    return;
                }
                if (glitchInterval) stopCipherGlitchAnimation();
                if (stegExtractedText && editor) {
                    insertTextPreservingUndo(editor, 0, editor.value.length, stegExtractedText.value);
                    if (tabsData[activeTabId]) {
                        tabsData[activeTabId].content = editor.value;
                        dirtyTabIds.add(activeTabId);
                        tabsContentDirty = true;
                    }
                    if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor && multiPane2Editor.value !== editor.value) {
                        if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                        multiPane2Editor.value = editor.value;
                        if (multiPanePreviews.pane2) updateMultiPanePreview(2);
                    }
                    broadcastLocalSync({
                        type: 'tab_content',
                        tid: activeTabId,
                        content: editor.value,
                        senderId: myDeviceId
                    });
                    updatePreview();
                    updateHUD(editor);
                    saveWorkspace();
                    closeStegModalClean();
                    showToast("Extracted note inserted into editor!", 'success');
                }
            });
        }

        if (stegNewTabBtn) {
            stegNewTabBtn.addEventListener('click', () => {
                if (isReadOnly || isBurnMode) {
                    showToast("Cannot modify workspace in Read-Only mode.", "error");
                    return;
                }
                if (stegExtractedText) {
                    const tid = generateToken();
                    tabsData[tid] = { name: makeUniqueTabName('ghost-secret.txt'), content: stegExtractedText.value, is_encrypted: false, is_secret: false };
                    ensureTabOrder();
                    dirtyTabIds.add(tid);
                    tabsContentDirty = true;
                    isTabOrderDirty = true;
                    switchTab(tid, true);
                    broadcastLocalSync({
                        type: 'tabs_structure',
                        tabs: tabsData,
                        tab_order: tabOrder,
                        senderId: myDeviceId
                    });
                    saveWorkspace();
                    closeStegModalClean();
                    showToast("Secret opened in new tab!", 'success');
                }
            });
        }

        if (stegCarrierDropzone) {
            ['dragenter', 'dragover'].forEach(evt => {
                stegCarrierDropzone.addEventListener(evt, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    stegCarrierDropzone.classList.add('drag-active');
                });
            });
            ['dragleave', 'drop'].forEach(evt => {
                stegCarrierDropzone.addEventListener(evt, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    stegCarrierDropzone.classList.remove('drag-active');
                });
            });
            stegCarrierDropzone.addEventListener('drop', (e) => {
                if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
                    loadCarrierToCanvas(e.dataTransfer.files[0]);
                }
            });
            stegCarrierDropzone.addEventListener('click', (e) => {
                if (e.target.closest('label, button')) return;
                if (e.target !== stegCarrierFile && stegCarrierFile) {
                    stegCarrierFile.click();
                }
            });
        }

        if (stegRevealDropzone) {
            ['dragenter', 'dragover'].forEach(evt => {
                stegRevealDropzone.addEventListener(evt, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    stegRevealDropzone.classList.add('drag-active');
                });
            });
            ['dragleave', 'drop'].forEach(evt => {
                stegRevealDropzone.addEventListener(evt, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    stegRevealDropzone.classList.remove('drag-active');
                });
            });
            stegRevealDropzone.addEventListener('drop', (e) => {
                if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
                    loadRevealPreview(e.dataTransfer.files[0]);
                }
            });
            stegRevealDropzone.addEventListener('click', (e) => {
                if (e.target.closest('label')) return;
                if (e.target !== stegRevealFile && stegRevealFile) {
                    stegRevealFile.click();
                }
            });
        }
    }

    function drawStegMatrixPatternOnCanvas(targetCanvas, w, h) {
        const ctx = targetCanvas.getContext('2d');
        targetCanvas.width = w;
        targetCanvas.height = h;
        
        const grad = ctx.createLinearGradient(0, 0, w, h);
        grad.addColorStop(0, '#0a0f1d');
        grad.addColorStop(0.5, '#051829');
        grad.addColorStop(1, '#020617');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);

        ctx.strokeStyle = 'rgba(0, 255, 249, 0.25)';
        ctx.lineWidth = 1;
        for (let i = 0; i < 20; i++) {
            ctx.beginPath();
            ctx.moveTo(Math.random() * w, Math.random() * h);
            ctx.lineTo(Math.random() * w, Math.random() * h);
            ctx.stroke();
        }

        ctx.fillStyle = 'rgba(0, 255, 102, 0.4)';
        ctx.font = '12px monospace';
        const glyphs = '01QUICKPAD_STEG_AES256_GHOST_CIPHER';
        for (let x = 10; x < w; x += 22) {
            for (let y = 18; y < h; y += 22) {
                if (Math.random() > 0.6) {
                    ctx.fillText(glyphs[Math.floor(Math.random() * glyphs.length)], x, y);
                }
            }
        }
    }

    function drawStegMatrixPattern(keepSize = false) {
        if (!stegCanvas) return;
        stegLoadedCarrierImg = null;
        const w = keepSize ? (stegCanvas.width || 400) : 400;
        const h = keepSize ? (stegCanvas.height || 300) : 300;
        drawStegMatrixPatternOnCanvas(stegCanvas, w, h);
    }

    function loadCarrierToCanvas(file) {
        if (!file || (file.type && !file.type.startsWith('image/'))) {
            showToast("Please select a valid image file as carrier.", 'error');
            return;
        }
        const reader = new FileReader();
        reader.onerror = () => showToast("Failed to read carrier image file.", 'error');
        reader.onload = (e) => {
            const img = new Image();
            img.onerror = () => showToast("Could not decode carrier image.", 'error');
            img.onload = () => {
                if (!stegCanvas) return;
                stegLoadedCarrierImg = img;
                // Preserve aspect ratio and clamp to safe mobile/desktop canvas dimensions
                let w = img.naturalWidth || img.width || 400;
                let h = img.naturalHeight || img.height || 300;
                const maxDim = 2048;
                if (w > maxDim || h > maxDim) {
                    const ratio = Math.min(maxDim / w, maxDim / h);
                    w = Math.max(1, Math.round(w * ratio));
                    h = Math.max(1, Math.round(h * ratio));
                }
                stegCanvas.width = w;
                stegCanvas.height = h;
                const ctx = stegCanvas.getContext('2d');
                ctx.fillStyle = '#0a0f1d';
                ctx.fillRect(0, 0, w, h);
                ctx.drawImage(img, 0, 0, w, h);
                showToast("Carrier image loaded!", 'info');
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(file);
    }

    let revealImageFile = null;
    function loadRevealPreview(file) {
        revealImageFile = file;
        const reader = new FileReader();
        reader.onerror = () => showToast("Failed to read image file.", 'error');
        reader.onload = (e) => {
            if (stegRevealPreview) {
                stegRevealPreview.src = e.target.result;
                stegRevealPreview.classList.remove('hidden');
            }
            if (stegRevealPrompt) stegRevealPrompt.innerText = `Selected: ${file.name} (${Math.round(file.size / 1024)} KB)`;
        };
        reader.readAsDataURL(file);
    }

    async function encodeSteganography() {
        if (!stegCanvas || !stegHideText) return;
        const secret = stegHideText.value;
        if (!secret) {
            showToast("Please enter secret text to conceal", 'error');
            return;
        }

        const pass = stegHidePass ? stegHidePass.value.trim() : '';
        let payload = secret;
        let isEncrypted = false;
        if (pass) {
            if (typeof CryptoJS === 'undefined' || !QP) {
                showToast("Encryption engine unavailable. Refusing to embed unencrypted payload.", 'error', 5000);
                return;
            }
            try {
                // Fresh random salt per payload; the envelope carries it for decryption.
                payload = await QP.sealPass('QPVAL1:' + secret, pass, QP.newSalt());
            } catch (e) {
                showToast("Encryption failed — refusing to embed unencrypted payload.", 'error', 5000);
                return;
            }
            isEncrypted = true;
        }

        const rawPayload = `QPSTEG1:${isEncrypted ? '1' : '0'}:${payload}`;
        const encoder = new TextEncoder();
        const payloadBytes = encoder.encode(rawPayload);

        if (payloadBytes.length > 2000000) {
            showToast("Secret payload exceeds the 2 MB steganography limit.", 'error', 5000);
            return;
        }

        const totalBitsNeeded = (payloadBytes.length + 4) * 8;
        let outW = stegLoadedCarrierImg ? (stegLoadedCarrierImg.naturalWidth || stegLoadedCarrierImg.width || 400) : (stegCanvas.width || 400);
        let outH = stegLoadedCarrierImg ? (stegLoadedCarrierImg.naturalHeight || stegLoadedCarrierImg.height || 300) : (stegCanvas.height || 300);

        // Cap initial image size at 4096 while preserving aspect ratio
        const MAX_STEG_DIM = 4096;
        if (outW > MAX_STEG_DIM || outH > MAX_STEG_DIM) {
            const down = Math.min(MAX_STEG_DIM / outW, MAX_STEG_DIM / outH);
            outW = Math.max(1, Math.round(outW * down));
            outH = Math.max(1, Math.round(outH * down));
        }

        const maxBits = outW * outH * 3;
        if (totalBitsNeeded > maxBits) {
            const scale = Math.sqrt(totalBitsNeeded / maxBits) * 1.15;
            outW = Math.ceil(outW * scale);
            outH = Math.ceil(outH * scale);
            if (outW > MAX_STEG_DIM || outH > MAX_STEG_DIM) {
                showToast("Payload too large to safely encode into a PNG image.", 'error', 5000);
                return;
            }
        }

        // Encode on a fresh offscreen canvas so preview canvas is never mutated or corrupted
        const offCanvas = document.createElement('canvas');
        offCanvas.width = outW;
        offCanvas.height = outH;
        const ctx = offCanvas.getContext('2d');
        if (stegLoadedCarrierImg) {
            ctx.fillStyle = '#0a0f1d';
            ctx.fillRect(0, 0, outW, outH);
            ctx.drawImage(stegLoadedCarrierImg, 0, 0, outW, outH);
        } else {
            drawStegMatrixPatternOnCanvas(offCanvas, outW, outH);
        }

        const imgData = ctx.getImageData(0, 0, outW, outH);
        const data = imgData.data;

        // Normalize alpha channel uniformly to 255 so LSB pixel writes remain completely invisible
        for (let p = 3; p < data.length; p += 4) {
            data[p] = 255;
        }

        let bitIndex = 0;
        const writeBit = (bit) => {
            const pixelIdx = Math.floor(bitIndex / 3) * 4;
            const channel = bitIndex % 3;
            data[pixelIdx + channel] = (data[pixelIdx + channel] & 0xFE) | (bit & 1);
            bitIndex++;
        };

        const len = payloadBytes.length >>> 0;
        for (let b = 31; b >= 0; b--) {
            writeBit((len >>> b) & 1);
        }

        for (let i = 0; i < payloadBytes.length; i++) {
            const byte = payloadBytes[i];
            for (let b = 7; b >= 0; b--) {
                writeBit((byte >>> b) & 1);
            }
        }

        ctx.putImageData(imgData, 0, 0);

        const triggerDownload = (href, shouldRevoke) => {
            const link = document.createElement('a');
            link.download = `ghost-secret-${Date.now()}.png`;
            link.href = href;
            document.body.appendChild(link);
            link.click();
            link.remove();
            if (shouldRevoke) {
                setTimeout(() => { try { URL.revokeObjectURL(href); } catch (e) {} }, 4000);
            }
            showToast("🔒 Secret encoded! Ghost PNG downloaded.", 'success');
        };

        if (offCanvas.toBlob) {
            offCanvas.toBlob((blob) => {
                if (!blob) {
                    triggerDownload(offCanvas.toDataURL('image/png'), false);
                    return;
                }
                triggerDownload(URL.createObjectURL(blob), true);
            }, 'image/png');
        } else {
            triggerDownload(offCanvas.toDataURL('image/png'), false);
        }
    }

    function decodeSteganography() {
        if (!revealImageFile) {
            showToast("Please choose or drop a Ghost PNG image first", 'error');
            return;
        }

        const reader = new FileReader();
        reader.onerror = () => showToast("Failed to read Ghost PNG file.", 'error');
        reader.onload = (e) => {
            const img = new Image();
            img.onerror = () => showToast("Invalid or corrupted image file.", 'error');
            img.onload = async () => {
                const offCanvas = document.createElement('canvas');
                offCanvas.width = img.naturalWidth || img.width;
                offCanvas.height = img.naturalHeight || img.height;
                const ctx = offCanvas.getContext('2d');
                ctx.drawImage(img, 0, 0);
                const imgData = ctx.getImageData(0, 0, offCanvas.width, offCanvas.height);
                const data = imgData.data;

                let bitIndex = 0;
                const readBit = () => {
                    const pixelIdx = Math.floor(bitIndex / 3) * 4;
                    const channel = bitIndex % 3;
                    const bit = data[pixelIdx + channel] & 1;
                    bitIndex++;
                    return bit;
                };

                let len = 0;
                for (let b = 31; b >= 0; b--) {
                    len = ((len << 1) | readBit()) >>> 0;
                }

                const maxPossibleBytes = Math.floor(((offCanvas.width * offCanvas.height * 3) - 32) / 8);
                if (len <= 0 || len > maxPossibleBytes || len > 2000000) {
                    showToast("No QuickPad secret found in this image.", 'error');
                    return;
                }

                const bytes = new Uint8Array(len);
                for (let i = 0; i < len; i++) {
                    let byte = 0;
                    for (let b = 7; b >= 0; b--) {
                        byte = (byte << 1) | readBit();
                    }
                    bytes[i] = byte;
                }

                const decoder = new TextDecoder('utf-8');
                const rawStr = decoder.decode(bytes);

                if (!rawStr.startsWith('QPSTEG1:')) {
                    showToast("Corrupted or incompatible steganography payload.", 'error');
                    return;
                }

                const parts = rawStr.split(':');
                const isEnc = parts[1] === '1';
                let secretCipher = parts.slice(2).join(':');

                if (isEnc) {
                    const pass = stegRevealPass ? stegRevealPass.value.trim() : '';
                    if (!pass) {
                        showToast("This secret is password-protected. Enter passphrase above.", 'warning');
                        return;
                    }
                    if (typeof CryptoJS === 'undefined') {
                        showToast("Decryption library unavailable.", 'error');
                        return;
                    }
                    try {
                        const decrypted = (QP && QP.isPassphraseEnvelope(secretCipher))
                            ? await QP.openPass(secretCipher, pass)
                            : CryptoJS.AES.decrypt(secretCipher, pass).toString(CryptoJS.enc.Utf8);
                        if (!decrypted) {
                            showToast("Incorrect decryption passphrase.", 'error');
                            return;
                        }
                        secretCipher = decrypted.startsWith('QPVAL1:') ? decrypted.slice(7) : decrypted;
                    } catch (err) {
                        showToast("Decryption failed. Check passphrase.", 'error');
                        return;
                    }
                }

                if (stegExtractedText) stegExtractedText.value = secretCipher;
                if (stegExtractedContainer) stegExtractedContainer.classList.remove('hidden');
                showToast("🔓 Secret note successfully extracted!", 'success');
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(revealImageFile);
    }

    // =========================================================================
    // 6. WEBRTC P2P WORMHOLE FILE BEAM ENGINE (DIRECT DATACHANNEL)
    // =========================================================================
    const rtcConfig = {
        iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:stun2.l.google.com:19302' }
        ]
    };

    let activeWormholeTransferId = null;
    let activeWormholeRemotePeer = null;
    let isWormholeConfirmOpen = false;

    function closeWormholeConnection() {
        if (wormholeDataChannel) {
            try { wormholeDataChannel.onopen = null; wormholeDataChannel.onmessage = null; wormholeDataChannel.onerror = null; wormholeDataChannel.onclose = null; wormholeDataChannel.close(); } catch (e) {}
            wormholeDataChannel = null;
        }
        if (wormholePeerConn) {
            try { wormholePeerConn.ondatachannel = null; wormholePeerConn.onconnectionstatechange = null; wormholePeerConn.close(); } catch (e) {}
            wormholePeerConn = null;
        }
        incomingFileBuffer = [];
        incomingReceivedBytes = 0;
        isWormholeTransferring = false;
        activeWormholeTransferId = null;
        activeWormholeRemotePeer = null;
        checkWormholeReady();
    }

    function waitForIceGathering(pc, timeoutMs = 2000) {
        return new Promise((resolve) => {
            if (!pc || pc.iceGatheringState === 'complete') {
                resolve();
                return;
            }
            let finished = false;
            const done = () => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                try { pc.removeEventListener('icegatheringstatechange', check); } catch (e) {}
                resolve();
            };
            const check = () => {
                if (pc.iceGatheringState === 'complete') done();
            };
            const timer = setTimeout(done, timeoutMs);
            pc.addEventListener('icegatheringstatechange', check);
        });
    }

    function initWormhole() {
        if (wormholeOpenBtn) {
            wormholeOpenBtn.addEventListener('click', () => {
                if (isPrivateWorkspace()) {
                    showToast('Peer file transfers are off in private workspaces.', 'info');
                    return;
                }
                if (wormholeModal) {
                    wormholeModal.classList.remove('hidden');
                    updateWormholePeersUI();
                    checkWormholeReady();
                }
            });
        }
        if (closeWormhole) closeWormhole.addEventListener('click', () => wormholeModal && wormholeModal.classList.add('hidden'));

        if (wormholeFileInput) {
            wormholeFileInput.addEventListener('change', (e) => {
                if (e.target.files && e.target.files[0]) {
                    setWormholeFile(e.target.files[0]);
                }
            });
        }

        if (wormholeSendBtn) {
            wormholeSendBtn.addEventListener('click', () => {
                startWormholeTransfer();
            });
        }

        if (wormholeDropzone) {
            ['dragenter', 'dragover'].forEach(evt => {
                wormholeDropzone.addEventListener(evt, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    wormholeDropzone.classList.add('drag-active');
                });
            });
            ['dragleave', 'drop'].forEach(evt => {
                wormholeDropzone.addEventListener(evt, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    wormholeDropzone.classList.remove('drag-active');
                });
            });
            wormholeDropzone.addEventListener('drop', (e) => {
                if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
                    setWormholeFile(e.dataTransfer.files[0]);
                }
            });
            wormholeDropzone.addEventListener('click', (e) => {
                if (e.target.closest('label')) return;
                if (e.target !== wormholeFileInput && wormholeFileInput) {
                    wormholeFileInput.click();
                }
            });
        }
    }

    function setWormholeFile(file) {
        selectedWormholeFile = file;
        if (wormholeFileMeta) wormholeFileMeta.classList.remove('hidden');
        if (wormholeFileName) wormholeFileName.innerText = file.name;
        if (wormholeFileSize) wormholeFileSize.innerText = formatFileSize(file.size);
        if (wormholeDropPrompt) wormholeDropPrompt.innerText = "File selected!";
        checkWormholeReady();
    }

    function formatFileSize(bytes) {
        if (!bytes || isNaN(bytes)) return '0 B';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function checkWormholeReady() {
        if (!wormholeSendBtn) return;

        if (isWormholeTransferring) {
            wormholeSendBtn.disabled = true;
            wormholeSendBtn.classList.remove('ready-pulse');
            wormholeSendBtn.innerText = "⚡ Transfer in Progress...";
            return;
        }
        
        let otherPeerCount = 0;
        currentActiveUsers.forEach((user, cid) => {
            if (cid !== myDeviceId) otherPeerCount++;
        });

        if (selectedWormholePeer && selectedWormholeFile) {
            const peer = currentActiveUsers.get(selectedWormholePeer) || { name: 'Collaborator' };
            wormholeSendBtn.disabled = false;
            wormholeSendBtn.classList.add('ready-pulse');
            wormholeSendBtn.innerText = `⚡ Beam "${selectedWormholeFile.name}" to ${peer.name}`;
        } else if (!selectedWormholeFile) {
            wormholeSendBtn.disabled = false;
            wormholeSendBtn.classList.remove('ready-pulse');
            wormholeSendBtn.innerText = "⚡ Choose a File to Beam";
        } else if (otherPeerCount === 0) {
            wormholeSendBtn.disabled = false;
            wormholeSendBtn.classList.remove('ready-pulse');
            wormholeSendBtn.innerText = "⚡ Waiting for Collaborator to Join...";
        } else {
            wormholeSendBtn.disabled = false;
            wormholeSendBtn.classList.remove('ready-pulse');
            wormholeSendBtn.innerText = "⚡ Select a Collaborator Above";
        }
    }

    function updateWormholePeersUI() {
        if (!wormholePeersList) return;
        wormholePeersList.innerHTML = '';
        const otherPeerIds = [];

        currentActiveUsers.forEach((user, cid) => {
            if (cid !== myDeviceId) otherPeerIds.push(cid);
        });

        // Automatically select collaborator if only 1 is present, or if none is currently selected
        if (otherPeerIds.length > 0 && (!selectedWormholePeer || !currentActiveUsers.has(selectedWormholePeer))) {
            selectedWormholePeer = otherPeerIds[0];
        }

        otherPeerIds.forEach((cid) => {
            const user = currentActiveUsers.get(cid) || { name: 'Collaborator' };
            const isSelected = selectedWormholePeer === cid;
            const item = document.createElement('div');
            item.className = `wormhole-peer-item ${isSelected ? 'selected' : ''}`;
            const colorObj = getPeerColor(cid);

            const info = document.createElement('div');
            info.className = 'wormhole-peer-info';

            const av = document.createElement('span');
            av.className = 'wormhole-peer-avatar';
            av.style.border = `1.5px solid ${colorObj.color}`;
            av.style.overflow = 'hidden';
            renderAvatarIntoElement(av, user.avatar, user.name);

            const nameSpan = document.createElement('span');
            nameSpan.style.fontWeight = '600';
            nameSpan.style.color = colorObj.color;
            nameSpan.textContent = user.name || 'Collaborator';

            info.appendChild(av);
            info.appendChild(nameSpan);
            item.appendChild(info);

            const badge = document.createElement('span');
            badge.className = isSelected ? 'wormhole-peer-check' : 'wormhole-peer-select-btn';
            badge.textContent = isSelected ? '✓ Selected' : 'Click to select';
            item.appendChild(badge);

            item.addEventListener('click', () => {
                selectedWormholePeer = cid;
                updateWormholePeersUI();
                checkWormholeReady();
            });
            wormholePeersList.appendChild(item);
        });

        if (otherPeerIds.length === 0) {
            selectedWormholePeer = null;
            wormholePeersList.innerHTML = '<div class="wormhole-empty-peers">No other collaborators currently in workspace. Share your link with a peer first!</div>';
        }

        checkWormholeReady();
    }

    async function startWormholeTransfer() {
        if (isWormholeTransferring) return;
        if (isBurnMode || isDuressUnlocked) {
            showToast("P2P Wormhole is unavailable in this mode.", 'warning');
            return;
        }
        if (!selectedWormholeFile) {
            showToast("Please choose a file to beam first", 'info');
            if (wormholeFileInput) wormholeFileInput.click();
            return;
        }

        let otherPeerCount = 0;
        currentActiveUsers.forEach((user, cid) => {
            if (cid !== myDeviceId) otherPeerCount++;
        });

        if (otherPeerCount === 0) {
            showToast("No other collaborators in workspace. Share your link to beam files!", 'warning');
            return;
        }

        if (!selectedWormholePeer || !currentActiveUsers.has(selectedWormholePeer)) {
            showToast("Please select a collaborator in the list above to beam to", 'info');
            return;
        }

        if (!db || !currentToken) {
            showToast("Workspace connection offline", 'error');
            return;
        }

        const fileToSend = selectedWormholeFile;
        const targetPeer = selectedWormholePeer;
        const transferId = 'wh_' + generateCryptoRandom(16);

        closeWormholeConnection();
        isWormholeTransferring = true;
        activeWormholeTransferId = transferId;
        activeWormholeRemotePeer = targetPeer;
        checkWormholeReady();

        if (wormholeProgressContainer) wormholeProgressContainer.classList.remove('hidden');
        if (wormholeProgressFill) wormholeProgressFill.style.width = '0%';
        if (wormholePercentage) wormholePercentage.innerText = '0%';
        if (wormholeSpeedText) wormholeSpeedText.innerText = '0 KB/s';
        if (wormholeStatusText) wormholeStatusText.innerText = "Gathering P2P routes...";

        try {
            const pc = new RTCPeerConnection(rtcConfig);
            const dc = pc.createDataChannel('fileTransfer', { ordered: true });
            dc.binaryType = 'arraybuffer';
            dc.bufferedAmountLowThreshold = 64 * 1024;
            wormholePeerConn = pc;
            wormholeDataChannel = dc;

            let senderCompleted = false;
            const finishSender = () => {
                if (senderCompleted) return;
                senderCompleted = true;
                if (wormholeProgressFill) wormholeProgressFill.style.width = '100%';
                if (wormholePercentage) wormholePercentage.innerText = '100%';
                if (wormholeStatusText) wormholeStatusText.innerText = "File successfully beamed to peer!";
                showToast(`⚡ ${fileToSend.name} beamed successfully!`, 'success');
                setTimeout(() => closeWormholeConnection(), 500);
            };

            dc.onopen = () => {
                if (wormholeStatusText) wormholeStatusText.innerText = `Connected! Beaming ${fileToSend.name}...`;
                sendFileChunks(fileToSend, dc, finishSender);
            };

            dc.onmessage = (ev) => {
                if (ev.data === '__QP_EOF_ACK__') {
                    finishSender();
                }
            };

            dc.onerror = (err) => {
                if (senderCompleted) return;
                console.error("Wormhole DataChannel error:", err);
                showToast("P2P DataChannel connection error", 'error');
                if (wormholeStatusText) wormholeStatusText.innerText = "Connection error";
                closeWormholeConnection();
            };

            pc.onconnectionstatechange = () => {
                if (senderCompleted) return;
                if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
                    showToast("P2P Wormhole peer disconnected.", 'error');
                    if (wormholeStatusText) wormholeStatusText.innerText = "Peer disconnected";
                    closeWormholeConnection();
                }
            };

            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await waitForIceGathering(pc, 2000);

            await sendWormholeSignal({
                type: 'offer',
                transferId: transferId,
                sdp: {
                    type: pc.localDescription.type,
                    sdp: pc.localDescription.sdp
                },
                to: targetPeer,
                fileMeta: {
                    name: fileToSend.name,
                    size: fileToSend.size,
                    type: fileToSend.type || 'application/octet-stream'
                }
            });

            if (wormholeStatusText) wormholeStatusText.innerText = "Beam invite sent! Waiting for peer acceptance...";
        } catch (err) {
            console.error("Wormhole handshake error:", err);
            showToast("Failed to initiate P2P Wormhole", 'error');
            if (wormholeStatusText) wormholeStatusText.innerText = "Connection error";
            closeWormholeConnection();
        }
    }

    async function sendWormholeSignal(sigObj) {
        if (!db || !currentToken) throw new Error("Offline");
        const { to, ...sensitiveFields } = sigObj;
        const encPayload = sealWorkspaceContent(JSON.stringify(sensitiveFields));
        if (!encPayload) throw new Error("Encryption unavailable");
        const wireObj = {
            from: myDeviceId,
            to: to,
            timestamp: Date.now(),
            signalId: generateCryptoRandom(16),
            encPayload: encPayload
        };
        await liveWriter().set({ wormhole: wireObj }, { merge: true });
    }

    async function clearWormholeSignal() {
        if (!db || !currentToken) return;
        try {
            await liveWriter().update({
                wormhole: firebase.firestore.FieldValue.delete()
            });
        } catch (e) {}
    }

    async function handleIncomingWormholeSignal(rawSig) {
        if (!rawSig || rawSig.from === myDeviceId || isBurnMode || isDuressUnlocked) return;
        if (rawSig.to && rawSig.to !== myDeviceId) return;

        let sig = rawSig;
        if (typeof rawSig.encPayload === 'string') {
            const decJson = openWorkspaceContent(rawSig.encPayload);
            if (!decJson) return;
            try {
                const parsed = JSON.parse(decJson);
                if (!parsed || typeof parsed !== 'object') return;
                sig = { ...parsed, from: rawSig.from, to: rawSig.to, timestamp: rawSig.timestamp, signalId: rawSig.signalId };
            } catch (e) {
                return;
            }
        }

        if (sig.type === 'offer') {
            if (!sig.fileMeta || !sig.sdp) return;
            if (isWormholeConfirmOpen || isWormholeTransferring) {
                try {
                    await sendWormholeSignal({ type: 'reject', to: sig.from, transferId: sig.transferId, reason: 'busy' });
                } catch (e) {}
                return;
            }

            isWormholeConfirmOpen = true;
            let accept = false;
            try {
                const senderUser = currentActiveUsers.get(sig.from) || { name: 'Collaborator' };
                accept = await showCustomConfirm(
                    "⚡ P2P Wormhole File Beam",
                    `${senderUser.name} wants to beam you file:\n\n"${sig.fileMeta.name}" (${formatFileSize(sig.fileMeta.size)})\n\nAccept direct P2P transfer?`
                );
            } finally {
                isWormholeConfirmOpen = false;
            }

            if (!accept) {
                try {
                    await sendWormholeSignal({ type: 'reject', to: sig.from, transferId: sig.transferId });
                } catch (e) {}
                return;
            }

            closeWormholeConnection();
            isWormholeTransferring = true;
            activeWormholeTransferId = sig.transferId || null;
            activeWormholeRemotePeer = sig.from;
            incomingFileMeta = sig.fileMeta;
            incomingFileBuffer = [];
            incomingReceivedBytes = 0;
            checkWormholeReady();

            if (wormholeModal) wormholeModal.classList.remove('hidden');
            if (wormholeProgressContainer) wormholeProgressContainer.classList.remove('hidden');
            if (wormholeStatusText) wormholeStatusText.innerText = `Connecting P2P channel for ${sig.fileMeta.name}...`;
            if (wormholeProgressFill) wormholeProgressFill.style.width = '0%';
            if (wormholePercentage) wormholePercentage.innerText = '0%';
            if (wormholeSpeedText) wormholeSpeedText.innerText = '0 KB/s';

            try {
                const pc = new RTCPeerConnection(rtcConfig);
                wormholePeerConn = pc;
                const startTime = Date.now();
                let completed = false;

                const completeReceive = (channel) => {
                    if (completed) return;
                    completed = true;
                    if (wormholeProgressFill) wormholeProgressFill.style.width = '100%';
                    if (wormholePercentage) wormholePercentage.innerText = '100%';
                    if (wormholeStatusText) wormholeStatusText.innerText = "Transfer Complete! Saving file...";

                    const blob = new Blob(incomingFileBuffer, { type: (incomingFileMeta && incomingFileMeta.type) || 'application/octet-stream' });
                    incomingFileBuffer = []; // Free RAM immediately

                    const dl = document.createElement('a');
                    const objUrl = URL.createObjectURL(blob);
                    dl.href = objUrl;
                    dl.download = (incomingFileMeta && incomingFileMeta.name) || 'received-file';
                    document.body.appendChild(dl);
                    dl.click();
                    dl.remove();
                    setTimeout(() => { try { URL.revokeObjectURL(objUrl); } catch (e) {} }, 4000);

                    try {
                        if (channel && channel.readyState === 'open') channel.send('__QP_EOF_ACK__');
                    } catch (e) {}

                    showToast(`⚡ File beamed successfully: ${dl.download}`, 'success');
                    clearWormholeSignal();
                    setTimeout(() => closeWormholeConnection(), 500);
                };

                pc.onconnectionstatechange = () => {
                    if (completed) return;
                    if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
                        showToast("P2P Wormhole connection failed.", 'error');
                        if (wormholeStatusText) wormholeStatusText.innerText = "Connection failed";
                        closeWormholeConnection();
                    }
                };

                pc.ondatachannel = (e) => {
                    const channel = e.channel;
                    wormholeDataChannel = channel;
                    channel.binaryType = 'arraybuffer';

                    channel.onopen = () => {
                        if (incomingFileMeta && incomingFileMeta.size === 0) {
                            completeReceive(channel);
                        }
                    };

                    channel.onmessage = (msgEvent) => {
                        if (completed || !(msgEvent.data instanceof ArrayBuffer)) return;
                        incomingFileBuffer.push(msgEvent.data);
                        incomingReceivedBytes += msgEvent.data.byteLength;
                        const pct = incomingFileMeta.size > 0
                            ? Math.min(100, Math.round((incomingReceivedBytes / incomingFileMeta.size) * 100))
                            : 100;

                        if (wormholeProgressFill) wormholeProgressFill.style.width = `${pct}%`;
                        if (wormholePercentage) wormholePercentage.innerText = `${pct}%`;

                        const elapsed = (Date.now() - startTime) / 1000;
                        const speed = elapsed > 0 ? (incomingReceivedBytes / 1024 / elapsed).toFixed(0) : 0;
                        if (wormholeSpeedText) wormholeSpeedText.innerText = `${speed} KB/s`;

                        if (incomingReceivedBytes >= incomingFileMeta.size) {
                            completeReceive(channel);
                        }
                    };
                };

                await pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                await waitForIceGathering(pc, 2000);

                await sendWormholeSignal({
                    type: 'answer',
                    transferId: sig.transferId,
                    sdp: {
                        type: pc.localDescription.type,
                        sdp: pc.localDescription.sdp
                    },
                    to: sig.from
                });
            } catch (err) {
                console.error("Wormhole receiver handshake error:", err);
                showToast("Failed to establish P2P receive channel.", 'error');
                if (wormholeStatusText) wormholeStatusText.innerText = "Handshake failed";
                closeWormholeConnection();
            }
        } else if (sig.type === 'answer' && wormholePeerConn) {
            if (activeWormholeRemotePeer && sig.from !== activeWormholeRemotePeer) return;
            if (activeWormholeTransferId && sig.transferId && sig.transferId !== activeWormholeTransferId) return;
            if (wormholePeerConn.signalingState !== 'stable' && sig.sdp) {
                try {
                    await wormholePeerConn.setRemoteDescription(new RTCSessionDescription(sig.sdp));
                } catch (err) {
                    console.error("Wormhole answer apply error:", err);
                    showToast("Failed to complete P2P handshake.", 'error');
                    closeWormholeConnection();
                }
            }
        } else if (sig.type === 'reject') {
            if (activeWormholeRemotePeer && sig.from !== activeWormholeRemotePeer) return;
            if (activeWormholeTransferId && sig.transferId && sig.transferId !== activeWormholeTransferId) return;
            const msg = sig.reason === 'busy'
                ? "Collaborator is busy with another transfer."
                : "Collaborator declined the file beam.";
            showToast(msg, 'info');
            if (wormholeStatusText) wormholeStatusText.innerText = msg;
            closeWormholeConnection();
            clearWormholeSignal();
        }
    }

    async function sendFileChunks(file, channel, onComplete) {
        const CHUNK_SIZE = 16 * 1024; // 16 KB standard safe RTCDataChannel frame
        const HIGH_WATER_MARK = 256 * 1024;
        const startTime = Date.now();

        if (!file || file.size === 0) {
            if (wormholeProgressFill) wormholeProgressFill.style.width = '100%';
            if (wormholePercentage) wormholePercentage.innerText = '100%';
            // Wait briefly for receiver EOF ack or complete gracefully
            setTimeout(() => { if (typeof onComplete === 'function') onComplete(); }, 400);
            return;
        }

        const waitForLowBuffer = () => new Promise((resolve) => {
            if (channel.readyState !== 'open' || channel.bufferedAmount <= HIGH_WATER_MARK) {
                resolve();
                return;
            }
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(fallbackTimer);
                channel.removeEventListener('bufferedamountlow', done);
                resolve();
            };
            const fallbackTimer = setTimeout(done, 150);
            channel.addEventListener('bufferedamountlow', done, { once: true });
        });

        try {
            let offset = 0;
            while (offset < file.size) {
                if (channel.readyState !== 'open') return;
                if (channel.bufferedAmount > HIGH_WATER_MARK) {
                    await waitForLowBuffer();
                    if (channel.readyState !== 'open') return;
                }
                const slice = file.slice(offset, offset + CHUNK_SIZE);
                const buf = await slice.arrayBuffer();
                if (channel.readyState !== 'open') return;
                channel.send(buf);
                offset += buf.byteLength;

                const pct = Math.min(100, Math.round((offset / file.size) * 100));
                if (wormholeProgressFill) wormholeProgressFill.style.width = `${pct}%`;
                if (wormholePercentage) wormholePercentage.innerText = `${pct}%`;

                const elapsed = (Date.now() - startTime) / 1000;
                const speed = elapsed > 0 ? (offset / 1024 / elapsed).toFixed(0) : 0;
                if (wormholeSpeedText) wormholeSpeedText.innerText = `${speed} KB/s`;
            }

            // Wait for SCTP send buffer to drain completely before signaling completion
            let drainWaits = 0;
            while (channel.readyState === 'open' && channel.bufferedAmount > 0 && drainWaits < 100) {
                await new Promise(r => setTimeout(r, 50));
                drainWaits++;
            }
            if (typeof onComplete === 'function') onComplete();
        } catch (err) {
            console.error("Wormhole send error:", err);
            showToast("File transfer interrupted.", 'error');
            closeWormholeConnection();
        }
    }

    // --- Command Palette Engine ---
    const cmdInput = document.getElementById('cmd-input');
    const cmdResults = document.getElementById('cmd-results');
    let cmdSelectedIndex = 0;

    function closeCmdPalette() {
        if (cmdPaletteModal) cmdPaletteModal.classList.add('hidden');
    }

    const commands = [
        { name: "Quick switcher", shortcut: isMacPlatform ? "⌥J" : "Alt+J", action: () => openExplorer('switch') },
        { name: "Links and backlinks", shortcut: "Links", action: () => openExplorer('links') },
        { name: "Knowledge graph", shortcut: "Graph", action: () => openExplorer('graph') },
        { name: "All Notes Grid (Notes Home)", shortcut: isMacPlatform ? "⌥G" : "Alt+G", action: () => setNotesHome(true) },
        { name: "⌨️ Keyboard Shortcuts Cheat Sheet", shortcut: "?", action: () => openShortcutsModal() },
        { name: "📑 Toggle Headings Outline", shortcut: isMacPlatform ? "⌥U" : "Alt+U", action: () => toggleOutlinePanel() },
        { name: "Share Links & QR Code", shortcut: "Share", hideInRestricted: true, action: () => shareBtn && shareBtn.click() },
        { name: "User Profile Settings", shortcut: "User", action: () => profilePillBtn && profilePillBtn.click() },
        { name: "Upload Profile Avatar Photo", shortcut: "Photo", action: () => { if (profilePillBtn) profilePillBtn.click(); if (profileAvatarFileInput) profileAvatarFileInput.click(); } },
        { name: "Insert Image from Device...", shortcut: "Image", write: true, action: () => noteImageFileInput && noteImageFileInput.click() },
        { name: "Find & Replace", shortcut: "⌘F", action: () => toggleFindBar() },
        { name: "Toggle Markdown Preview", shortcut: isMacPlatform ? "⌥M" : "Alt+M", action: () => mdToggleBtn && mdToggleBtn.click() },
        { name: "Toggle Split View", shortcut: isMacPlatform ? "⌥S" : "Alt+S", action: () => splitToggleBtn && splitToggleBtn.click() },
        { name: "Multi-Note View: 2 Notes Side-by-Side", shortcut: isMacPlatform ? "⌥2" : "Alt+2", action: () => setMultiNoteLayout(multiNoteMode === 2 ? 1 : 2) },
        { name: "Single Note View (Close Split Panes)", shortcut: isMacPlatform ? "⌥1" : "Alt+1", action: () => setMultiNoteLayout(1) },
        { name: "Create New Note", shortcut: isMacPlatform ? "⌥N" : "Alt+N", write: true, action: () => createNewNoteTab() },
        { name: "Toggle Zen Mode", shortcut: isMacPlatform ? "⌥Z" : "Alt+Z", action: () => document.body.classList.contains('zen-mode') ? (zenExitBtn && zenExitBtn.click()) : (zenBtn && zenBtn.click()) },
        { name: "Toggle Typewriter Scroll", shortcut: isMacPlatform ? "⌥T" : "Alt+T", action: () => toggleTypewriterMode() },
        { name: "Toggle Focus Dimming", shortcut: isMacPlatform ? "⌥H" : "Alt+H", action: () => toggleFocusMode() },
        { name: "Toggle Presenter Spotlight", shortcut: isMacPlatform ? "⌥O" : "Alt+O", action: () => togglePresenterSpotlight() },
        { name: "Toggle Collaborator Laser", shortcut: isMacPlatform ? "⌥L" : "Alt+L", action: () => toggleLaserPointer() },
        { name: "Live Sandboxed Code Runner", shortcut: "⌘Enter", action: () => toggleCodeRunner(true) },
        { name: "Ghost Image Steganography", shortcut: "Steg", action: () => stegOpenBtn && stegOpenBtn.click() },
        { name: "P2P Wormhole File Beam", shortcut: "Beam", hideInRestricted: true, action: () => wormholeOpenBtn && wormholeOpenBtn.click() },
        { name: "Download Markdown (.md)", shortcut: "File", action: () => exportMdBtn && exportMdBtn.click() },
        { name: "Download Text (.txt)", shortcut: "File", action: () => exportTxtBtn && exportTxtBtn.click() },
        { name: "Export Workspace (.json)", shortcut: "Backup", action: () => exportJsonBtn && exportJsonBtn.click() },
        { name: "Export Encrypted HTML (.html)", shortcut: "Vault", action: () => exportHtmlBtn && exportHtmlBtn.click() },
        { name: "Copy Document to Clipboard", shortcut: "Copy", action: () => copyBtn && copyBtn.click() },
        { name: "Create New Workspace", shortcut: "New", action: () => newBtn && newBtn.click() },
        { name: "Create Burn Note (Self-Destruct)", shortcut: "Burn", hideInRestricted: true, action: () => burnBtn && burnBtn.click() },
        { name: "💥 Burn Workspace Right Away", shortcut: "Burn Now", write: true, hideInRestricted: true, action: () => instantBurnWorkspace() },
        { name: "Lock Current Note (Nested Vault)", shortcut: "Lock", write: true, action: () => lockCurrentTab() },
        { name: "Zero-Knowledge & Privacy Inspector", shortcut: "Audit", action: () => openPrivacyInspector() },
        { name: "Export Note as Image Card", shortcut: "Card", action: () => openCardExportModal() },
        { name: "Toggle Pomodoro Focus Timer", shortcut: "🍅", action: () => togglePomodoro() },
        { name: "Reset Pomodoro Timer", shortcut: "Reset", action: () => resetPomodoro() },
        { name: "Highlight Selected Text", shortcut: "Mark", write: true, action: () => applyHighlight() },
        { name: "🎭 Anonymous Voice Mask Settings", shortcut: "Voice", hideInRestricted: true, action: () => openVoiceMaskModal() },
        { name: "📄 Upload Document (Word, PDF, Text, Code)...", shortcut: "Upload", write: true, action: () => fileImportInput && fileImportInput.click() },
        { name: "📖 View Example Note & Feature Guide", shortcut: "Guide", write: true, action: () => loadExampleGuide() },
        { name: "🗑️ Delete Current Note", shortcut: "Delete", write: true, action: () => deleteActiveTab() },
        { name: "🎓 Link: Learn WithHatty", shortcut: "Site ↗", action: () => window.open("https://earnwithhatty.com/", "_blank", "noopener,noreferrer") },
        { name: "📡 Link: Local-Cast", shortcut: "Site ↗", action: () => window.open("http://local-cast.org", "_blank", "noopener,noreferrer") },
        { name: "📰 Link: Hattys News", shortcut: "Site ↗", action: () => window.open("http://hattynews.org", "_blank", "noopener,noreferrer") },
        { name: "🎯 Link: Hatty Focus", shortcut: "Site ↗", action: () => window.open("https://hattyfocus.org/", "_blank", "noopener,noreferrer") },
        { name: "🌌 Link: Hattys Universe", shortcut: "Site ↗", action: () => window.open("https://hattyuniverse.org/", "_blank", "noopener,noreferrer") },
        { name: "🎞️ Link: Hatty Gif Maker", shortcut: "Site ↗", action: () => window.open("https://hattygifmaker.org/", "_blank", "noopener,noreferrer") }
    ];

    function renderCmdResults(filterText = "") {
        if (!cmdResults) return;
        cmdResults.innerHTML = '';
        const q = filterText.toLowerCase();
        const filtered = commands.filter(c => {
            if (c.write && (isReadOnly || isBurnMode || isDuressUnlocked)) return false;
            if (c.hideInRestricted && (isBurnMode || isDuressUnlocked)) return false;
            return c.name.toLowerCase().includes(q);
        });
        
        // Add current workspace tabs as searchable switch commands
        for (let tid in tabsData) {
            if (tabsData[tid] && tabsData[tid].name && tabsData[tid].name.toLowerCase().includes(q)) {
                filtered.push({ name: `Switch Tab: ${tabsData[tid].name}`, shortcut: "Tab", action: () => switchTab(tid) });
            }
        }

        // Add recent workspaces so Chrome App and returning users can resume notes.
        // A duress session must never list or open a real workspace.
        if (!isDuressUnlocked && !isBurnMode) {
            const recents = getRecentWorkspaces();
            recents.forEach(r => {
                if (r.hash && r.hash !== currentToken && !r.hash.startsWith(currentToken + '_')) {
                    const label = recentLabel(r);
                    if (!filterText || `recent ${label}`.toLowerCase().includes(q)) {
                        filtered.push({
                            name: `Recent Note: ${label}`,
                            shortcut: "Resume",
                            action: async () => {
                                if (await flushCurrentNote()) await navigateToWorkspace(r.hash);
                            }
                        });
                    }
                }
            });
        }

        if (filtered.length === 0) {
            cmdResults.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-muted);font-size:0.85rem;">No matching commands found</div>';
            cmdSelectedIndex = 0;
            return;
        }

        if (cmdSelectedIndex >= filtered.length) cmdSelectedIndex = Math.max(0, filtered.length - 1);

        filtered.forEach((cmd, idx) => {
            const div = document.createElement('div');
            div.className = `cmd-item ${idx === cmdSelectedIndex ? 'active' : ''}`;
            div.innerHTML = `<span>${escapeHtml(cmd.name)}</span> <kbd style="font-size:0.7rem;padding:2px 5px;background:rgba(255,255,255,0.06);border-radius:4px;">${escapeHtml(cmd.shortcut || '')}</kbd>`;
            div.onmouseenter = () => {
                cmdSelectedIndex = idx;
                const items = cmdResults ? cmdResults.querySelectorAll('.cmd-item') : [];
                items.forEach((item, i) => item.classList.toggle('active', i === idx));
            };
            div.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                closeCmdPalette();
                // Run synchronously inside click gesture so file inputs & clipboard APIs succeed on Safari/Chrome
                if (typeof cmd.action === 'function') cmd.action();
            });
            cmdResults.appendChild(div);
        });
    }

    function openCommandPalette() {
        if (!cmdPaletteModal) return;
        cmdPaletteModal.classList.remove('hidden');
        if (cmdInput) {
            cmdInput.value = '';
            cmdInput.focus();
        }
        cmdSelectedIndex = 0;
        renderCmdResults();
    }

    if (cmdPaletteBtn) cmdPaletteBtn.addEventListener('click', openCommandPalette);

    // --- Unified Global Keyboard Shortcuts Engine (Single Capture Listener) ---
    function isKeyMatch(e, codeName, charStr, macSymbol, keyCodeNum) {
        if (e.code && e.code === codeName) return true;
        if (e.key) {
            const k = e.key.toLowerCase();
            if (charStr && k === charStr.toLowerCase()) return true;
            if (macSymbol && (e.key === macSymbol || k === macSymbol.toLowerCase())) return true;
        }
        if (keyCodeNum && (e.keyCode === keyCodeNum || e.which === keyCodeNum)) return true;
        return false;
    }

    function isAnyModalOpen() {
        return typeof allModals !== 'undefined' && Array.isArray(allModals) && allModals.some(m => m && !m.classList.contains('hidden'));
    }

    function handleGlobalShortcuts(e) {
        if (cover.open || center.open) return;
        if (explorer.open || studio.open) {
            if (e.altKey && e.code === 'KeyP') {
                e.preventDefault();
                e.stopPropagation();
                togglePanicMode();
            }
            return;
        }
        if (e.isComposing || e.keyCode === 229) return;
        // Preserve European AltGr character entry (@, €, {, }, \, ~)
        if (typeof e.getModifierState === 'function' && e.getModifierState('AltGraph')) return;

        const isPureAlt = e.altKey && !e.ctrlKey && !e.metaKey;
        const isMacCmdOpt = isMacPlatform && e.metaKey && e.altKey && !e.ctrlKey;
        const isPrimaryMod = (e.metaKey || e.ctrlKey) && !e.altKey;

        // While Panic Mode decoy screen is active, ONLY allow Panic exit (Alt+P or double-Escape)
        if (isPanicActive) {
            if (isKeyMatch(e, 'Escape', 'Escape', null, 27)) {
                const now = Date.now();
                if (now - lastEscapeTime < 350) {
                    e.preventDefault();
                    e.stopPropagation();
                    togglePanicMode();
                    lastEscapeTime = 0;
                    return;
                }
                lastEscapeTime = now;
                return;
            }
            const isP = isKeyMatch(e, 'KeyP', 'p', 'π', 80);
            if ((isPureAlt || isMacCmdOpt) && isP) {
                e.preventDefault();
                e.stopPropagation();
                togglePanicMode();
            }
            return;
        }

        const activeEl = document.activeElement;
        const isModalInput = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') && activeEl !== editor && activeEl !== multiPane2Editor;

        // Shortcuts cheat sheet: ? outside text fields, selects and open modals.
        const isFieldTarget = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT' || activeEl.isContentEditable);
        const isQuestionMark = e.key === '?' || (e.key === '/' && e.shiftKey);
        if (isQuestionMark && !e.ctrlKey && !e.metaKey && !e.altKey && !isFieldTarget && !isAnyModalOpen()) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            openShortcutsModal();
            return;
        }

        // 1. Layered Escape Key Handler (dismisses only the topmost layer; double-Escape triggers Panic only when clear)
        if (isKeyMatch(e, 'Escape', 'Escape', null, 27)) {
            let dismissed = false;

            // Layer 0: Custom dialog prompt/confirm
            if (customDialogModal && !customDialogModal.classList.contains('hidden')) {
                if (dialogInput?.type === 'password') dialogInput.value = '';
                e.preventDefault();
                e.stopPropagation();
                customDialogModal.classList.add('hidden');
                if (typeof customDialogResolve === 'function') {
                    const res = customDialogResolve;
                    customDialogResolve = null;
                    res(null);
                }
                lastEscapeTime = 0;
                return;
            }

            // Layer 1: Inline slash popup
            if (slashActive) {
                closeSlashPopup();
                dismissed = true;
            }
            if (dismissed) {
                e.preventDefault();
                lastEscapeTime = 0;
                return;
            }

            // Layer 2: Open header dropdown menus
            const openDropdown = document.querySelector('.dropdown-menu.show');
            if (openDropdown) {
                closeAllDropdowns();
                e.preventDefault();
                lastEscapeTime = 0;
                return;
            }

            // Layer 3: Any open modal dialog
            if (isAnyModalOpen()) {
                if (voiceMaskModal && !voiceMaskModal.classList.contains('hidden') && typeof closeVoiceMaskModal === 'function') {
                    closeVoiceMaskModal();
                }
                if (stegModal && !stegModal.classList.contains('hidden') && typeof closeStegModalClean === 'function') {
                    closeStegModalClean();
                }
                if (mergeModal && !mergeModal.classList.contains('hidden')) {
                    activeMergeTabId = null;
                }
                allModals.forEach(m => m && m.classList.add('hidden'));
                e.preventDefault();
                lastEscapeTime = 0;
                return;
            }

            // Layer 4: Floating DM chat window
            if (dmWindow && !dmWindow.classList.contains('hidden')) {
                dmWindow.classList.add('hidden');
                activeChatId = null;
                updatePresenceUI();
                e.preventDefault();
                lastEscapeTime = 0;
                return;
            }

            // Layer 5: Floating toolbars / drawers (Find bar, Code Runner, Format bar)
            if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
                findReplaceBar.classList.add('hidden');
                if (editor) editor.focus();
                dismissed = true;
            } else if (codeRunnerDrawer && !codeRunnerDrawer.classList.contains('hidden')) {
                toggleCodeRunner(false);
                dismissed = true;
            } else if (floatingFormatBar && !floatingFormatBar.classList.contains('hidden')) {
                closeHighlightPalette();
                floatingFormatBar.classList.add('hidden');
                dismissed = true;
            }
            if (dismissed) {
                e.preventDefault();
                lastEscapeTime = 0;
                return;
            }

            // Layer 6: Active presentation/focus overlays
            if (document.body.classList.contains('zen-mode')) {
                if (zenExitBtn) zenExitBtn.click();
                else document.body.classList.remove('zen-mode');
                dismissed = true;
            } else if (document.body.classList.contains('spotlight-active')) {
                togglePresenterSpotlight();
                dismissed = true;
            } else if (isLaserActive) {
                toggleLaserPointer(false);
                dismissed = true;
            }
            if (dismissed) {
                e.preventDefault();
                lastEscapeTime = 0;
                return;
            }

            // Nothing to dismiss -> Double-Escape triggers Panic Mode decoy
            const now = Date.now();
            if (now - lastEscapeTime < 350) {
                e.preventDefault();
                e.stopPropagation();
                togglePanicMode();
                lastEscapeTime = 0;
                return;
            }
            lastEscapeTime = now;
            return;
        }

        // 2. Command Palette: Cmd+K / Ctrl+K
        const isK = isKeyMatch(e, 'KeyK', 'k', null, 75);
        if (isPrimaryMod && !e.shiftKey && isK) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            if (cmdPaletteModal && cmdPaletteModal.classList.contains('hidden')) {
                openCommandPalette();
            } else {
                closeCmdPalette();
            }
            return;
        }

        // 3. Find & Replace: Cmd+F / Ctrl+F (skip while a modal dialog is open)
        const isF = isKeyMatch(e, 'KeyF', 'f', null, 70);
        if (isPrimaryMod && !e.shiftKey && isF && !isAnyModalOpen()) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            toggleFindBar();
            return;
        }

        // 4. Save Workspace: Cmd+S / Ctrl+S
        const isS = isKeyMatch(e, 'KeyS', 's', 'ß', 83);
        if (isPrimaryMod && !e.shiftKey && isS) {
            e.preventDefault();
            e.stopPropagation();
            if (isReadOnly || isBurnMode) {
                showToast("Read-Only mode — workspace cannot be modified.", 'info');
            } else if (isDuressUnlocked) {
                showToast("Saved locally (decoy mode).", 'info');
            } else {
                saveWorkspace();
                showToast("💾 Workspace encrypted & saved!", 'success');
            }
            return;
        }

        // 5. Live Sandboxed Code Runner: Cmd+Enter / Ctrl+Enter (only outside modal inputs)
        const isEnter = isKeyMatch(e, 'Enter', 'Enter', null, 13);
        if (isPrimaryMod && !e.shiftKey && isEnter && !isModalInput && !isAnyModalOpen()) {
            e.preventDefault();
            e.stopPropagation();
            toggleCodeRunner(true);
            return;
        }

        // Do not trigger view-mode shortcuts while typing inside a modal/form input or when any modal is open
        if (isModalInput || isAnyModalOpen()) return;
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isKeyMatch(e,'KeyJ','j','∆',74)) {
            e.preventDefault();
            e.stopPropagation();
            openExplorer('switch');
            return;
        }

        // Multi-Note Side-by-Side Shortcuts: Alt+1 (Single), Alt+2 (2 Notes)
        const isDigit1 = isKeyMatch(e, 'Digit1', '1', '¡', 49);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isDigit1) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            setMultiNoteLayout(1);
            showToast("Single Note View", 'info');
            return;
        }

        const isDigit2 = isKeyMatch(e, 'Digit2', '2', '™', 50);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isDigit2) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            const next = multiNoteMode === 2 ? 1 : 2;
            setMultiNoteLayout(next);
            showToast(next === 2 ? "2 Notes Side-by-Side" : "Single Note View", 'info');
            return;
        }

        // 6. Markdown View Toggle: Alt+M / Option+M / Cmd+Option+M (never hijacks Cmd+M window minimize)
        const isM = isKeyMatch(e, 'KeyM', 'm', 'µ', 77);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isM) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            if (multiNoteMode === 2 && lastFocusedPane === 2) {
                toggleMultiPanePreview(2);
            } else if (mdToggleBtn) {
                mdToggleBtn.click();
            }
            return;
        }

        // 7. Split View Toggle: Alt+S / Option+S / Cmd+Option+S
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isS) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            if (splitToggleBtn) splitToggleBtn.click();
            return;
        }

        // 8. Notes Home Grid: Alt+G / Option+G / Cmd+Option+G
        const isG = isKeyMatch(e, 'KeyG', 'g', '©', 71);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isG) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            setNotesHome(true);
            return;
        }

        // 8b. New Tab: Alt+N / Option+N / Cmd+Option+N (never hijacks Cmd+Shift+N incognito)
        const isN = isKeyMatch(e, 'KeyN', 'n', '˜', 78);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isN) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            createNewNoteTab();
            return;
        }

        // 9. Zen Mode: Alt+Z / Option+Z
        const isZ = isKeyMatch(e, 'KeyZ', 'z', 'Ω', 90);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isZ) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            if (document.body.classList.contains('zen-mode')) {
                if (zenExitBtn) zenExitBtn.click();
            } else {
                if (zenBtn) zenBtn.click();
            }
            return;
        }

        // 10. Typewriter Scroll Mode: Alt+T / Option+T (never hijacks Cmd+Shift+T reopen tab)
        const isT = isKeyMatch(e, 'KeyT', 't', '†', 84);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isT) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            toggleTypewriterMode();
            return;
        }

        // 10b. Headings Outline: Alt+U / Option+U
        const isU = isKeyMatch(e, 'KeyU', 'u', null, 85);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isU) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            toggleOutlinePanel();
            return;
        }

        // 11. Focus Dimming Mode: Alt+H / Option+H
        const isH = isKeyMatch(e, 'KeyH', 'h', '˙', 72);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isH) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            toggleFocusMode();
            return;
        }

        // 12. Presenter Spotlight: Alt+O / Option+O
        const isO = isKeyMatch(e, 'KeyO', 'o', 'ø', 79);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isO) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            togglePresenterSpotlight();
            return;
        }

        // 13. Laser Pointer: Alt+L / Option+L
        const isL = isKeyMatch(e, 'KeyL', 'l', '¬', 76);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isL) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            toggleLaserPointer();
            return;
        }

        // 14. Panic Button: Alt+P / Option+P (never hijacks Cmd+Shift+P print/private)
        const isP = isKeyMatch(e, 'KeyP', 'p', 'π', 80);
        if ((isPureAlt || isMacCmdOpt) && !e.shiftKey && isP) {
            e.preventDefault();
            e.stopPropagation();
            closeAllDropdowns();
            togglePanicMode();
            return;
        }
    }

    // Single capture-phase registration on window ensures shortcuts fire cleanly once across all views
    window.addEventListener('keydown', handleGlobalShortcuts, { capture: true });

    if (cmdInput) {
        cmdInput.addEventListener('keydown', (e) => {
            const items = cmdResults ? cmdResults.querySelectorAll('.cmd-item') : [];
            if (items.length === 0) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                cmdSelectedIndex = (cmdSelectedIndex + 1) % items.length;
                items.forEach((item, i) => item.classList.toggle('active', i === cmdSelectedIndex));
                items[cmdSelectedIndex]?.scrollIntoView({ block: 'nearest' });
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                cmdSelectedIndex = (cmdSelectedIndex - 1 + items.length) % items.length;
                items.forEach((item, i) => item.classList.toggle('active', i === cmdSelectedIndex));
                items[cmdSelectedIndex]?.scrollIntoView({ block: 'nearest' });
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                if (items[cmdSelectedIndex]) items[cmdSelectedIndex].click();
            }
        });

        cmdInput.addEventListener('input', (e) => {
            cmdSelectedIndex = 0;
            renderCmdResults(e.target.value);
        });
    }

    async function lockCurrentTab() {
        if (isReadOnly || isBurnMode || isDuressUnlocked) {
            showToast("Cannot modify tab locks in this mode.", 'error');
            return;
        }
        if (glitchInterval) stopCipherGlitchAnimation();
        if (!activeTabId || !tabsData[activeTabId]) return;
        const tab = tabsData[activeTabId];

        if (tab.is_secret) {
            // Security fix: Refuse to strip lock password unless tab is currently unlocked in RAM!
            if (!tab.secret_pass) {
                showToast("Unlock this secret tab with its password first before removing the lock.", 'warning', 4500);
                if (lockedTabPassInput) lockedTabPassInput.focus();
                return;
            }
            const remove = await showCustomConfirm("Remove Tab Password", "This tab is currently unlocked. Remove its extra password protection?");
            if (remove) {
                tab.is_secret = false;
                tab.secret_pass = null;
                tab.encrypted_blob = null;
                tab.lock_epoch = 0;
                dirtyTabIds.add(activeTabId);
                tabsContentDirty = true;
                saveWorkspace();
                checkLockedTabUI(activeTabId);
                if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId) {
                    loadMultiPaneContent(2);
                }
                broadcastLocalSync({
                    type: 'tabs_structure',
                    tabs: tabsData,
                    tab_order: tabOrder,
                    senderId: myDeviceId
                });
                showToast("Tab lock removed.", 'success');
            }
            return;
        }

        if (typeof CryptoJS === 'undefined' || !QP) {
            showToast("Encryption engine unavailable — cannot lock tab right now.", 'error');
            return;
        }
        const pass = await showCustomPrompt("Lock Tab (Nested Vault)", "Enter a secret password for this tab:", "", { password: true });
        if (pass && pass.trim()) {
            const cleanPass = pass.trim();
            const lockTarget = activeTabId;
            captureActiveEditorState();
            const bodyToLock = tab.content || '';
            await warmSecretTabPass(cleanPass);
            const encryptedBlob = await encryptSecretTabContentAsync(bodyToLock, cleanPass);
            if (activeTabId !== lockTarget || tabsData[lockTarget] !== tab || (tab.content || '') !== bodyToLock) {
                showToast("The note changed before it could be locked. Try again.", 'warning');
                return;
            }
            if (!encryptedBlob) {
                showToast("Could not lock tab: encryption failed. Your note was left unlocked.", 'error', 5000);
                return;
            }
            // Enter the locked state immediately. Clearing the passphrase makes
            // checkLockedTabUI() show the vault screen now, rather than waiting
            // for the next reload/tab switch; the encrypted blob is the only
            // copy of the note retained in memory.
            const beforeLock = { ...tab };
            if (tabsData[activeTabId] !== tab) return;
            tab.is_secret = true;
            tab.encrypted_blob = encryptedBlob;
            tab.lock_epoch = Date.now();
            tab.secret_pass = null;
            tab.content = '';
            // Commit the locked recovery copy before signaling success or revoking links.
            // Storage failure keeps both the old cache and original in-memory note.
            if (!persistTabsCacheSync(currentToken)) {
                Object.assign(tab, beforeLock);
                showToast("Note was not locked: browser storage could not save it safely.", 'error', 7500);
                return;
            }
            if (noteViews[activeTabId]) removeNoteViewLink(activeTabId, { clearDoc: true, silent: true }).catch(() => {});
            qpEditorHistory.delete(activeTabId);
            dirtyTabIds.add(activeTabId);
            tabsContentDirty = true;
            checkLockedTabUI(activeTabId);
            saveWorkspace();
            if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId) {
                loadMultiPaneContent(2);
            }
            broadcastLocalSync({
                type: 'tabs_structure',
                tabs: tabsData,
                tab_order: tabOrder,
                senderId: myDeviceId
            });
            showToast("Tab locked on this device. Check the save status for cloud sync.", 'success');
        }
    }

    function broadcastStrokes(keepLastPoint = false) {
        if (strokeBatch.length === 0) return;
        if (isReadOnly || isBurnMode || isDuressUnlocked) {
            strokeBatch = [];
            return;
        }

        const meta = wbStrokeMeta || {
            tabId: activeTabId,
            color: wbColor,
            size: wbSize,
            eraser: wbTool === 'eraser'
        };
        const targetTab = tabsData[meta.tabId];
        if (targetTab && targetTab.is_secret && !targetTab.secret_pass) {
            strokeBatch = [];
            return;
        }

        const batch = [...strokeBatch];
        // Retain the last anchor point during mid-stroke flushes so 250ms chunks join seamlessly without gaps
        strokeBatch = (keepLastPoint && batch.length > 0) ? [batch[batch.length - 1]] : [];

        const plainStroke = {
            cid: myDeviceId,
            tabId: meta.tabId,
            color: meta.color,
            size: meta.size,
            eraser: !!meta.eraser,
            normalized: true,
            points: batch,
            timestamp: Date.now()
        };

        // Broadcast locally to same-origin tabs (never leak secret tab strokes across BroadcastChannel)
        if (!targetTab || !targetTab.is_secret) {
            broadcastLocalSync({
                type: 'whiteboard_stroke',
                tabId: meta.tabId,
                senderId: myDeviceId,
                stroke: plainStroke
            });
        }

        // Zero-Knowledge E2EE upload to Firestore strokes subcollection (fail closed if key/CryptoJS/QP missing)
        const liveStrokeRef = liveWorkspaceRef();
        if (db && liveStrokeRef && !isCloudQuotaExceeded && vaultPassword && typeof CryptoJS !== 'undefined' && QP) {
            try {
                let innerJson = JSON.stringify({
                    color: meta.color,
                    size: meta.size,
                    eraser: !!meta.eraser,
                    normalized: true,
                    points: batch
                });
                const isSec = !!(targetTab && targetTab.is_secret && targetTab.secret_pass);
                if (isSec) {
                    innerJson = encryptSecretTabContent(innerJson, targetTab.secret_pass);
                    if (!innerJson) return;
                }
                const encPayload = sealWorkspaceContent(innerJson);
                if (!encPayload) return;
                const strokeData = {
                    cid: myDeviceId,
                    tabId: meta.tabId,
                    payload: encPayload,
                    is_secret: isSec,
                    timestamp: firebase.firestore.FieldValue.serverTimestamp()
                };
                const write = db.batch();
                authorizeEdit(write);
                write.set(liveStrokeRef.collection('strokes').doc(),strokeData);
                write.commit().catch(()=>showToast('Stroke sync unavailable. Check your connection.', 'warning'));
            } catch (e) {}
        }
    }

    function drawRemoteStrokeBatch(data) {
        if (!wbCtx || !whiteboardCanvas || !data || !Array.isArray(data.points) || data.points.length === 0) return;

        const w = whiteboardCanvas.width || 1;
        const h = whiteboardCanvas.height || 1;
        const toCanvasPt = (p) => data.normalized
            ? { x: p.x * w, y: p.y * h }
            : { x: p.x, y: p.y };

        wbCtx.save();
        wbCtx.lineWidth = Math.max(1, Number(data.size) || 4);
        wbCtx.lineCap = 'round';
        wbCtx.lineJoin = 'round';

        if (data.eraser) {
            wbCtx.globalCompositeOperation = 'destination-out';
            wbCtx.strokeStyle = 'rgba(0,0,0,1)';
            wbCtx.fillStyle = 'rgba(0,0,0,1)';
            wbCtx.shadowBlur = 0;
        } else {
            wbCtx.globalCompositeOperation = 'source-over';
            wbCtx.strokeStyle = data.color || '#00fff9';
            wbCtx.fillStyle = data.color || '#00fff9';
            wbCtx.shadowColor = data.color || '#00fff9';
            wbCtx.shadowBlur = 6;
        }

        if (data.points.length === 1) {
            const p0 = toCanvasPt(data.points[0]);
            wbCtx.beginPath();
            wbCtx.arc(p0.x, p0.y, Math.max(1, (Number(data.size) || 4) / 2), 0, Math.PI * 2);
            wbCtx.fill();
        } else {
            const p0 = toCanvasPt(data.points[0]);
            wbCtx.beginPath();
            wbCtx.moveTo(p0.x, p0.y);
            for (let i = 1; i < data.points.length; i++) {
                const pi = toCanvasPt(data.points[i]);
                wbCtx.lineTo(pi.x, pi.y);
            }
            wbCtx.stroke();
        }
        wbCtx.restore();
    }

    function initStrokesListener() {
        const workspaceRef = activeWorkspaceRef || liveWorkspaceRef();
        if (!db || !workspaceRef) return;
        if (strokesUnsubscribe) {
            try { strokesUnsubscribe(); } catch (e) {}
            strokesUnsubscribe = null;
        }

        const hasDrawTab = Object.values(tabsData).some(t => t && t.name && t.name.endsWith('.draw'));
        if (!hasDrawTab) return;

        // Avoid client clock-skew `.where('timestamp', '>', Date.now())` drops by tracking initial snapshot IDs
        let isInitialStrokesSnap = true;
        const seenStrokeIds = new Set();

        try {
            strokesUnsubscribe = workspaceRef.collection("strokes")
                .orderBy("timestamp", "desc")
                .limit(40)
                .onSnapshot(snap => {
                    if (isInitialStrokesSnap) {
                        snap.docs.forEach(d => seenStrokeIds.add(d.id));
                        isInitialStrokesSnap = false;
                        return;
                    }
                    snap.docChanges().forEach(change => {
                        if (change.type !== 'added') return;
                        if (seenStrokeIds.has(change.doc.id)) return;
                        seenStrokeIds.add(change.doc.id);
                        if (seenStrokeIds.size > 400) {
                            const oldest = seenStrokeIds.values().next().value;
                            seenStrokeIds.delete(oldest);
                        }

                        const docData = change.doc.data();
                        if (!docData || docData.cid === myDeviceId || docData.tabId !== activeTabId) return;
                        const activeT = tabsData[activeTabId];
                        if (!activeT || !(activeT.name && activeT.name.endsWith('.draw'))) return;
                        if (activeT.is_secret && !activeT.secret_pass) return;

                        if (typeof docData.payload === 'string' && isEnvelopeContent(docData.payload)) {
                            try {
                                let decodedStr = openWorkspaceContent(docData.payload);
                                if (!decodedStr) return;
                                if (docData.is_secret) {
                                    if (!activeT.secret_pass) return;
                                    const innerRes = decryptSecretTabContent(decodedStr, activeT.secret_pass);
                                    if (!innerRes.ok) return;
                                    decodedStr = innerRes.text;
                                }
                                const parsedStroke = JSON.parse(decodedStr);
                                drawRemoteStrokeBatch(parsedStroke);
                            } catch (e) {}
                        } else if (Array.isArray(docData.points) && !activeT.is_secret) {
                            // Legacy fallback for older non-secret clients
                            drawRemoteStrokeBatch(docData);
                        }
                    });
                }, () => {
                    // Gracefully ignore permission or quota errors on strokes subcollection
                });
        } catch (e) {}
    }

    // ============================================================
    // VERSION 4.0 PRO ENGINE
    // ============================================================

    // 1. Auto-Save & Sync Status Indicator
    let hudSaveStatus = null;
    let hudSaveText = null;

    // Save status rules live in sync-engine.js (QPSync.evaluateSaveStatus).
    function deriveSaveStatus(status) {
        return QPSync.evaluateSaveStatus({
            status: status,
            isReadOnly: isReadOnly,
            isBurnMode: isBurnMode,
            isDuressUnlocked: isDuressUnlocked,
            currentToken: currentToken,
            revision: saveUiRevision,
            localCheckpoint: localSaveCheckpoint,
            cloudCheckpoint: cloudSaveCheckpoint,
            online: navigator.onLine
        });
    }

    function setSaveStatus(status) {
        const result = isPrivateWorkspace() && status === 'local' && !localSaveCheckpoint && !tabsContentDirty
            ? {state:'ready',tone:'saved',label:'Ready',detail:'Private workspace. Start typing to save on this device.'}
            : deriveSaveStatus(status);
        refreshNotesHomeCardStatus(result.state);
        if (!hudSaveStatus || !hudSaveText) return;
        hudSaveStatus.classList.remove('saving', 'saved', 'quota', 'error');
        hudSaveStatus.classList.add(result.tone);
        hudSaveStatus.dataset.saveStatus = result.state;
        if (hudSaveText.textContent !== result.label) hudSaveText.textContent = result.label;
        hudSaveStatus.title = result.detail;
    }

    // 2. Floating Medium/Notion-Style Text Formatting Mini-Bar & Highlighting
    const floatingFormatBar = document.getElementById('floating-format-bar');
    const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
    let storedHl = safeStorageGet('quickpad_last_highlight_color', '#ffe066');
    let activeHighlightColor = HEX_COLOR_RE.test(storedHl) ? storedHl : '#ffe066';
    let paletteCloseTimer = null;

    function getContrastTextColor(hex) {
        if (!hex || typeof hex !== 'string') return '#0f172a';
        let cleanHex = hex.replace('#', '').trim();
        if (cleanHex.length === 3) {
            cleanHex = cleanHex.split('').map(c => c + c).join('');
        }
        if (cleanHex.length !== 6) return '#0f172a';
        const r = parseInt(cleanHex.substring(0, 2), 16) || 0;
        const g = parseInt(cleanHex.substring(2, 4), 16) || 0;
        const b = parseInt(cleanHex.substring(4, 6), 16) || 0;
        const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        return luminance > 0.55 ? '#0f172a' : '#ffffff';
    }

    function openHighlightPalette() {
        const colorPalette = document.getElementById('fmt-color-palette');
        if (!colorPalette) return;
        clearTimeout(paletteCloseTimer);
        colorPalette.classList.remove('hidden');
    }

    function closeHighlightPalette() {
        const colorPalette = document.getElementById('fmt-color-palette');
        if (!colorPalette) return;
        clearTimeout(paletteCloseTimer);
        colorPalette.classList.add('hidden');
    }

    function toggleHighlightPalette() {
        const colorPalette = document.getElementById('fmt-color-palette');
        if (!colorPalette) return;
        if (colorPalette.classList.contains('hidden')) {
            openHighlightPalette();
        } else {
            closeHighlightPalette();
        }
    }

    function getFormatTarget(explicitEditor = null) {
        const ed = explicitEditor || (multiNoteMode === 2 && lastFocusedPane === 2 && multiPane2Editor ? multiPane2Editor : editor);
        const isPane2 = (ed === multiPane2Editor && multiNoteMode === 2);
        const tid = isPane2 ? multiPaneTabs.pane2 : activeTabId;
        const tab = tid ? tabsData[tid] : null;
        return { ed, isPane2, tid, tab };
    }

    function syncAfterFormat(ed, isPane2, tid) {
        if (tid && tabsData[tid]) {
            tabsData[tid].content = ed.value;
            dirtyTabIds.add(tid);
            tabsContentDirty = true;
        }
        if (isPane2) {
            if (multiPaneTabs.pane2 === activeTabId && editor && editor.value !== ed.value) {
                if (glitchInterval) stopCipherGlitchAnimation();
                editor.value = ed.value;
                if (isMarkdown || isSplitMode) updatePreview();
            }
            if (multiPanePreviews.pane2) updateMultiPanePreview(2);
            updateHUD(ed);
        } else {
            if (multiNoteMode === 2 && multiPaneTabs.pane2 === activeTabId && multiPane2Editor && multiPane2Editor.value !== ed.value) {
                if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
                multiPane2Editor.value = ed.value;
                if (multiPanePreviews.pane2) updateMultiPanePreview(2);
            }
            if (isMarkdown || isSplitMode) updatePreview();
            updateHUD(ed);
        }
        if (tid) {
            broadcastLocalSync({
                type: 'tab_content',
                tid: tid,
                content: ed.value,
                senderId: myDeviceId
            });
        }
        scheduleWorkspaceSave();
    }

    function applyHighlight(color = activeHighlightColor, targetEditor = null) {
        const { ed, isPane2, tid, tab } = getFormatTarget(targetEditor);
        if (!ed || isReadOnly || isBurnMode || ed.readOnly) return;
        if (tab && ((tab.is_secret && !tab.secret_pass) || (tab.name && tab.name.endsWith('.draw')))) return;
        if (isPane2) {
            if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
        } else {
            if (glitchInterval) stopCipherGlitchAnimation();
        }

        let repStart = ed.selectionStart;
        let repEnd = ed.selectionEnd;
        const val = ed.value;

        // Expand outward if user selected text inside an existing <mark ...>...</mark> or ==...== wrapper
        const before = val.slice(0, repStart);
        const after = val.slice(repEnd);
        const openMarkMatch = before.match(/<mark[^>]*>$/i);
        const closeMarkMatch = after.match(/^<\/mark>/i);
        if (openMarkMatch && closeMarkMatch) {
            repStart -= openMarkMatch[0].length;
            repEnd += closeMarkMatch[0].length;
        } else if (before.endsWith('==') && after.startsWith('==')) {
            repStart -= 2;
            repEnd += 2;
        }

        const sel = val.substring(repStart, repEnd);
        // Strip <mark> tags and paired ==...== wrappers without corrupting code like `a == b`
        const cleanedText = sel
            .replace(/<mark[^>]*>/gi, '')
            .replace(/<\/mark>/gi, '')
            .replace(/==([^=\n\r]+)==/g, '$1');

        let replacement = '';
        let newSelStart = repStart;
        let newSelEnd = repEnd;

        if (color === 'clear') {
            if (!sel) return;
            replacement = cleanedText;
            newSelStart = repStart;
            newSelEnd = repStart + replacement.length;
        } else {
            const hlColor = HEX_COLOR_RE.test(String(color || '')) ? String(color) : '#ffe066';
            activeHighlightColor = hlColor;
            safeStorageSet('quickpad_last_highlight_color', hlColor);
            const fmtHlBar = document.getElementById('fmt-hl-preview-bar');
            if (fmtHlBar) fmtHlBar.style.backgroundColor = hlColor;

            const innerText = cleanedText || 'highlighted text';
            const textColor = getContrastTextColor(hlColor);
            const openTag = `<mark style="background-color: ${hlColor}; color: ${textColor}; padding: 0 4px; border-radius: 3px;">`;
            const closeTag = `</mark>`;
            replacement = `${openTag}${innerText}${closeTag}`;
            newSelStart = repStart + openTag.length;
            newSelEnd = newSelStart + innerText.length;
        }

        insertTextPreservingUndo(ed, repStart, repEnd, replacement);
        ed.selectionStart = newSelStart;
        ed.selectionEnd = newSelEnd;
        ed.focus();

        syncAfterFormat(ed, isPane2, tid);
        closeHighlightPalette();
        if (floatingFormatBar) floatingFormatBar.classList.add('hidden');
        playMechanicalSound('click');
    }

    function initFloatingFormatBar() {
        if (!floatingFormatBar || !editor) return;

        const fmtHighlightWrap = document.getElementById('fmt-highlight-wrap');
        const fmtHighlightBtn = document.getElementById('fmt-highlight-btn');
        const fmtColorPalette = document.getElementById('fmt-color-palette');
        const fmtHlBar = document.getElementById('fmt-hl-preview-bar');

        if (fmtHlBar) {
            fmtHlBar.style.backgroundColor = activeHighlightColor;
        }

        function updateFormatBarPos(targetEd = null) {
            const ed = targetEd || (document.activeElement === multiPane2Editor ? multiPane2Editor : editor);
            const isPane2 = (ed === multiPane2Editor && multiNoteMode === 2);
            const tid = isPane2 ? multiPaneTabs.pane2 : activeTabId;
            const tab = tid ? tabsData[tid] : null;
            if (!ed || isReadOnly || isBurnMode || ed.readOnly || !tab || (tab.is_secret && !tab.secret_pass) || (tab.name && tab.name.endsWith('.draw'))) {
                floatingFormatBar.classList.add('hidden');
                closeHighlightPalette();
                return;
            }
            const start = ed.selectionStart;
            const end = ed.selectionEnd;
            if (typeof start !== 'number' || typeof end !== 'number' || start === end) {
                floatingFormatBar.classList.add('hidden');
                closeHighlightPalette();
                return;
            }

            const coord = getCaretCoordinates(ed, start);
            if (!coord || !coord.visible) {
                floatingFormatBar.classList.add('hidden');
                closeHighlightPalette();
                return;
            }

            floatingFormatBar.classList.remove('hidden');
            const barWidth = floatingFormatBar.offsetWidth || 380;
            const barHeight = floatingFormatBar.offsetHeight || 36;
            const mainEl = document.getElementById('workspace-main');
            const containerW = mainEl ? mainEl.clientWidth : window.innerWidth;

            let top = coord.top - barHeight - 12;
            let paletteDown = false;
            const minTop = multiNoteMode === 2 ? 44 : 10;
            if (top < minTop) {
                top = coord.top + 28;
                paletteDown = true;
            }
            let left = coord.left;
            if (left + barWidth > containerW - 10) {
                left = Math.max(10, containerW - barWidth - 10);
            }
            if (left < 10) left = 10;

            floatingFormatBar.style.top = `${top}px`;
            floatingFormatBar.style.left = `${left}px`;

            if (fmtColorPalette) {
                if (paletteDown || top < 70) {
                    fmtColorPalette.classList.add('palette-down');
                } else {
                    fmtColorPalette.classList.remove('palette-down');
                }
            }
        }

        [editor, multiPane2Editor].forEach(ed => {
            if (!ed) return;
            ed.addEventListener('mouseup', () => setTimeout(() => updateFormatBarPos(ed), 10));
            ed.addEventListener('touchend', () => setTimeout(() => updateFormatBarPos(ed), 40), { passive: true });
            ed.addEventListener('keyup', (e) => {
                if (e.shiftKey || ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
                    setTimeout(() => updateFormatBarPos(ed), 10);
                }
            });
            ed.addEventListener('scroll', () => {
                if (!floatingFormatBar.classList.contains('hidden')) {
                    updateFormatBarPos(ed);
                }
            });
        });

        document.addEventListener('selectionchange', () => {
            const ae = document.activeElement;
            if (ae !== editor && ae !== multiPane2Editor && (!floatingFormatBar || !floatingFormatBar.contains(ae))) {
                floatingFormatBar.classList.add('hidden');
                closeHighlightPalette();
            }
        });

        document.addEventListener('mousedown', (e) => {
            if (floatingFormatBar && !floatingFormatBar.contains(e.target)) {
                closeHighlightPalette();
            }
        });

        // Standard formatting buttons with data-format
        const fmtButtons = floatingFormatBar.querySelectorAll('.fmt-btn[data-format]');
        fmtButtons.forEach(btn => {
            btn.addEventListener('mousedown', (e) => {
                e.preventDefault();
            });
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                const fmt = btn.getAttribute('data-format');
                applyTextFormat(fmt);
            });
        });

        // Highlight Wrapper & Button Interaction
        if (fmtHighlightWrap) {
            fmtHighlightWrap.addEventListener('mouseenter', () => {
                clearTimeout(paletteCloseTimer);
                openHighlightPalette();
            });
            fmtHighlightWrap.addEventListener('mouseleave', () => {
                paletteCloseTimer = setTimeout(() => {
                    closeHighlightPalette();
                }, 280);
            });
        }

        if (fmtHighlightBtn) {
            fmtHighlightBtn.addEventListener('mousedown', (e) => {
                e.preventDefault(); // Keep textarea selection
            });
            fmtHighlightBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                // Hover already opens the palette, so a click must keep it open.
                // On touch there is no hover, so this click is the only opener.
                openHighlightPalette();
            });
        }

        // Swatches
        const swatches = floatingFormatBar.querySelectorAll('.fmt-swatch');
        swatches.forEach(swatch => {
            swatch.addEventListener('mousedown', (e) => {
                e.preventDefault(); // Keep textarea selection
            });
            swatch.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const color = swatch.getAttribute('data-color');
                applyHighlight(color);
            });
        });
    }

    function applyTextFormat(format, targetEditor = null) {
        const { ed, isPane2, tid, tab } = getFormatTarget(targetEditor);
        if (!ed || isReadOnly || isBurnMode || ed.readOnly) return;
        if (tab && ((tab.is_secret && !tab.secret_pass) || (tab.name && tab.name.endsWith('.draw')))) return;
        if (isPane2) {
            if (glitchIntervalPane2) stopCipherGlitchAnimationPane2();
        } else {
            if (glitchInterval) stopCipherGlitchAnimation();
        }
        const start = ed.selectionStart;
        const end = ed.selectionEnd;
        const val = ed.value;
        const sel = val.substring(start, end);
        let replacement = '';
        let newSelStart = start;
        let newSelEnd = end;

        switch (format) {
            case 'bold':
                replacement = `**${sel || 'bold text'}**`;
                newSelStart = start + 2;
                newSelEnd = newSelStart + (sel ? sel.length : 9);
                break;
            case 'italic':
                replacement = `*${sel || 'italic text'}*`;
                newSelStart = start + 1;
                newSelEnd = newSelStart + (sel ? sel.length : 11);
                break;
            case 'strike':
                replacement = `~~${sel || 'strikethrough'}~~`;
                newSelStart = start + 2;
                newSelEnd = newSelStart + (sel ? sel.length : 13);
                break;
            case 'h1':
                replacement = `# ${sel || 'Heading 1'}`;
                newSelStart = start + 2;
                newSelEnd = newSelStart + (sel ? sel.length : 9);
                break;
            case 'h2':
                replacement = `## ${sel || 'Heading 2'}`;
                newSelStart = start + 3;
                newSelEnd = newSelStart + (sel ? sel.length : 9);
                break;
            case 'code':
                replacement = `\`${sel || 'code'}\``;
                newSelStart = start + 1;
                newSelEnd = newSelStart + (sel ? sel.length : 4);
                break;
            case 'link':
                replacement = `[${sel || 'link text'}](https://)`;
                newSelStart = start + (sel ? sel.length + 3 : 12);
                newSelEnd = newSelStart + 8;
                break;
            case 'task':
                replacement = `- [ ] ${sel || 'Todo item'}`;
                newSelStart = start + 6;
                newSelEnd = newSelStart + (sel ? sel.length : 9);
                break;
            case 'quote':
                replacement = `> ${sel || 'Quote'}`;
                newSelStart = start + 2;
                newSelEnd = newSelStart + (sel ? sel.length : 5);
                break;
            default:
                return;
        }

        insertTextPreservingUndo(ed, start, end, replacement);
        ed.selectionStart = newSelStart;
        ed.selectionEnd = newSelEnd;
        ed.focus();

        syncAfterFormat(ed, isPane2, tid);
        closeHighlightPalette();
        if (floatingFormatBar) floatingFormatBar.classList.add('hidden');
        playMechanicalSound('click');
    }

    // 3. Pomodoro Focus Timer in HUD (Wall-Clock Drift-Free)
    const hudPomodoroContainer = document.getElementById('hud-pomodoro-container');
    const hudPomodoroTime = document.getElementById('hud-pomodoro-time');
    const hudPomodoroBtn = document.getElementById('hud-pomodoro-btn');
    const hudPomodoroReset = document.getElementById('hud-pomodoro-reset');
    const hudPomodoroIcon = document.getElementById('hud-pomodoro-icon');

    const storedPomoMins = parseInt(safeStorageGet('quickpad_pomodoro_mins', '25'), 10);
    let customFocusMins = (!isNaN(storedPomoMins) && storedPomoMins >= 1 && storedPomoMins <= 360) ? storedPomoMins : 25;
    let customBreakMins = 5;
    let pomodoroSecs = customFocusMins * 60;
    let pomodoroMode = 'focus';
    let pomodoroRunning = false;
    let pomodoroInterval = null;
    let pomodoroEndTime = null;

    async function promptCustomPomodoroDuration() {
        const entered = await showCustomPrompt(
            "⏱️ Set Focus Duration",
            "Enter focus duration in minutes (1–360, e.g. 15, 25, 45, 60):",
            String(customFocusMins)
        );
        if (entered !== null && entered.trim()) {
            const trimmed = entered.trim();
            if (/^\d+$/.test(trimmed)) {
                const parsed = parseInt(trimmed, 10);
                if (parsed >= 1 && parsed <= 360) {
                    customFocusMins = parsed;
                    safeStorageSet('quickpad_pomodoro_mins', String(customFocusMins));
                    if (pomodoroInterval) {
                        clearInterval(pomodoroInterval);
                        pomodoroInterval = null;
                    }
                    pomodoroRunning = false;
                    pomodoroEndTime = null;
                    pomodoroMode = 'focus';
                    pomodoroSecs = customFocusMins * 60;
                    updatePomodoroDisplay();
                    showToast(`🍅 Focus timer set to ${customFocusMins} minutes!`, 'success');
                    return;
                }
            }
            showToast("Please enter a valid whole number (1 - 360 minutes)", 'error');
        }
    }

    async function playPomodoroChime() {
        if (isPanicActive) return;
        try {
            const ctx = getAudioContext();
            if (!ctx) return;
            if (ctx.state === 'suspended') {
                await ctx.resume().catch(() => {});
            }
            const baseTime = ctx.currentTime;
            const freqs = [523.25, 659.25, 783.99, 1046.50];
            freqs.forEach((f, idx) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(f, baseTime + idx * 0.12);
                gain.gain.setValueAtTime(0.2, baseTime + idx * 0.12);
                gain.gain.exponentialRampToValueAtTime(0.0001, baseTime + idx * 0.12 + 1.8);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(baseTime + idx * 0.12);
                osc.stop(baseTime + idx * 0.12 + 2.0);
            });
        } catch (e) {}
    }

    function updatePomodoroDisplay() {
        if (!hudPomodoroTime) return;
        const safeSecs = Math.max(0, pomodoroSecs);
        const mins = Math.floor(safeSecs / 60);
        const secs = safeSecs % 60;
        hudPomodoroTime.textContent = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        if (hudPomodoroBtn) {
            hudPomodoroBtn.textContent = pomodoroRunning ? '⏸' : '▶';
            hudPomodoroBtn.title = pomodoroRunning ? "Pause Pomodoro" : "Start Pomodoro";
        }
        if (hudPomodoroIcon) {
            hudPomodoroIcon.textContent = pomodoroMode === 'focus' ? '🍅' : '☕';
        }
        if (hudPomodoroContainer) {
            if (pomodoroMode === 'break') hudPomodoroContainer.classList.add('break-mode');
            else hudPomodoroContainer.classList.remove('break-mode');
            hudPomodoroContainer.title = `Pomodoro Focus Timer (${Math.ceil(safeSecs / 60)}m left) • Click time to change duration`;
        }
    }

    function syncPomodoroFromClock() {
        if (!pomodoroRunning || !pomodoroEndTime) return;
        const remaining = Math.max(0, Math.ceil((pomodoroEndTime - Date.now()) / 1000));
        pomodoroSecs = remaining;
        if (remaining <= 0) {
            if (pomodoroInterval) {
                clearInterval(pomodoroInterval);
                pomodoroInterval = null;
            }
            pomodoroRunning = false;
            pomodoroEndTime = null;
            playPomodoroChime();
            if (pomodoroMode === 'focus') {
                pomodoroMode = 'break';
                pomodoroSecs = customBreakMins * 60;
                showToast("🍅 Focus session complete! Time for a 5-minute break.", 'success');
            } else {
                pomodoroMode = 'focus';
                pomodoroSecs = customFocusMins * 60;
                showToast("🚀 Break over! Ready to focus?", 'info');
            }
        }
        updatePomodoroDisplay();
    }

    function togglePomodoro() {
        if (pomodoroRunning) {
            syncPomodoroFromClock();
            if (pomodoroInterval) {
                clearInterval(pomodoroInterval);
                pomodoroInterval = null;
            }
            pomodoroRunning = false;
            pomodoroEndTime = null;
            updatePomodoroDisplay();
            showToast("Pomodoro paused", 'info');
        } else {
            if (pomodoroSecs <= 0) {
                pomodoroSecs = (pomodoroMode === 'focus' ? customFocusMins : customBreakMins) * 60;
            }
            pomodoroRunning = true;
            pomodoroEndTime = Date.now() + (pomodoroSecs * 1000);
            updatePomodoroDisplay();
            showToast(pomodoroMode === 'focus' ? `🍅 ${Math.ceil(pomodoroSecs / 60)}m Focus sprint started!` : "☕ 5m Break started!", 'info');
            if (pomodoroInterval) clearInterval(pomodoroInterval);
            pomodoroInterval = setInterval(syncPomodoroFromClock, 500);
        }
    }

    function resetPomodoro() {
        if (pomodoroInterval) {
            clearInterval(pomodoroInterval);
            pomodoroInterval = null;
        }
        pomodoroRunning = false;
        pomodoroEndTime = null;
        pomodoroSecs = (pomodoroMode === 'focus' ? customFocusMins : customBreakMins) * 60;
        updatePomodoroDisplay();
        showToast("Pomodoro timer reset", 'info');
    }

    function initPomodoroTimer() {
        if (hudPomodoroBtn) {
            hudPomodoroBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                togglePomodoro();
            });
        }
        if (hudPomodoroReset) {
            hudPomodoroReset.addEventListener('click', (e) => {
                e.stopPropagation();
                resetPomodoro();
            });
        }
        if (hudPomodoroTime) {
            hudPomodoroTime.style.cursor = 'pointer';
        }
        if (hudPomodoroIcon) {
            hudPomodoroIcon.style.cursor = 'pointer';
        }
        if (hudPomodoroContainer) {
            hudPomodoroContainer.addEventListener('click', (e) => {
                if (e.target !== hudPomodoroBtn && e.target !== hudPomodoroReset) {
                    promptCustomPomodoroDuration();
                }
            });
        }
        updatePomodoroDisplay();
    }

    // 4. Beautiful Note PNG / Code Card Generator
    const exportCardBtn = document.getElementById('export-card-btn');
    const cardRenderCanvas = document.getElementById('card-render-canvas');
    const cardFontSizeSelect = document.getElementById('card-font-size-select');
    const cardWatermarkCheck = document.getElementById('card-watermark-check');
    const cardCopyImgBtn = document.getElementById('card-copy-img-btn');
    const cardDownloadPngBtn = document.getElementById('card-download-png-btn');
    const cardDownloadAllBtn = document.getElementById('card-download-all-btn');
    const cardDownloadTxtBtn = document.getElementById('card-download-txt-btn');
    const cardDownloadMdBtn = document.getElementById('card-download-md-btn');
    const cardPaginationBar = document.getElementById('card-pagination-bar');
    const cardPrevPageBtn = document.getElementById('card-prev-page-btn');
    const cardNextPageBtn = document.getElementById('card-next-page-btn');
    const cardPageIndicator = document.getElementById('card-page-indicator');
    const cardThemeButtons = document.querySelectorAll('.card-theme-btn');
    const cardFormatButtons = document.querySelectorAll('.card-format-btn');

    let currentCardTheme = 'cyber';
    let currentCardFormat = 'code'; // 'code' or 'markdown'
    let currentCardPage = 0;
    let cardTotalPages = 1;
    let isDownloadingAllCards = false;

    const CARD_THEMES = {
        cyber: {
            bgGrad1: '#050c18',
            bgGrad2: '#020409',
            cardBg: 'rgba(9, 17, 34, 0.94)',
            cardBorder: 'rgba(0, 255, 249, 0.35)',
            cardGlow: 'rgba(0, 255, 249, 0.25)',
            textPrimary: '#e2e8f0',
            textTitle: '#00fff9',
            lineNums: '#475569'
        },
        matrix: {
            bgGrad1: '#041608',
            bgGrad2: '#010502',
            cardBg: 'rgba(6, 22, 10, 0.95)',
            cardBorder: 'rgba(0, 255, 102, 0.4)',
            cardGlow: 'rgba(0, 255, 102, 0.25)',
            textPrimary: '#00ff66',
            textTitle: '#55ff99',
            lineNums: '#1b4d27'
        },
        sunset: {
            bgGrad1: '#24081c',
            bgGrad2: '#080208',
            cardBg: 'rgba(32, 10, 26, 0.94)',
            cardBorder: 'rgba(255, 0, 85, 0.4)',
            cardGlow: 'rgba(255, 0, 85, 0.25)',
            textPrimary: '#f8fafc',
            textTitle: '#ff4d88',
            lineNums: '#641b38'
        },
        purple: {
            bgGrad1: '#180a2c',
            bgGrad2: '#06020c',
            cardBg: 'rgba(22, 12, 40, 0.94)',
            cardBorder: 'rgba(176, 38, 255, 0.4)',
            cardGlow: 'rgba(176, 38, 255, 0.25)',
            textPrimary: '#f1f5f9',
            textTitle: '#c056ff',
            lineNums: '#4c267a'
        },
        midnight: {
            bgGrad1: '#0f172a',
            bgGrad2: '#020617',
            cardBg: 'rgba(15, 23, 42, 0.95)',
            cardBorder: 'rgba(148, 163, 184, 0.3)',
            cardGlow: 'rgba(59, 130, 246, 0.15)',
            textPrimary: '#cbd5e1',
            textTitle: '#94a3b8',
            lineNums: '#334155'
        }
    };

    const cardGraphemeSegmenter = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;

    function splitGraphemes(str) {
        if (cardGraphemeSegmenter) {
            return Array.from(cardGraphemeSegmenter.segment(str), s => s.segment);
        }
        return Array.from(str);
    }

    function wrapCardLine(ctx, text, maxWidth) {
        if (!text) return [''];
        if (ctx.measureText(text).width <= maxWidth) return [text];

        const tokens = text.split(/(\s+)/);
        const segments = [];
        let current = '';

        const pushBrokenWord = (word) => {
            const chars = splitGraphemes(word);
            for (const ch of chars) {
                if (current && ctx.measureText(current + ch).width > maxWidth) {
                    segments.push(current);
                    current = ch;
                } else {
                    current += ch;
                }
            }
        };

        for (const token of tokens) {
            if (!token) continue;
            if (ctx.measureText(current + token).width <= maxWidth) {
                current += token;
            } else if (!current) {
                pushBrokenWord(token);
            } else if (/^\s+$/.test(token)) {
                segments.push(current);
                current = '';
            } else {
                segments.push(current);
                current = '';
                if (ctx.measureText(token).width <= maxWidth) {
                    current = token;
                } else {
                    pushBrokenWord(token);
                }
            }
        }
        if (current) segments.push(current);
        return segments.length > 0 ? segments : [''];
    }

    function renderCardToCanvas(targetCanvas, pageIndex = currentCardPage) {
        if (!targetCanvas) return;
        const ctx = targetCanvas.getContext('2d');
        const theme = CARD_THEMES[currentCardTheme] || CARD_THEMES.cyber;
        const baseFontSize = parseInt(cardFontSizeSelect ? cardFontSizeSelect.value : 20, 10) || 20;
        const showWatermark = cardWatermarkCheck ? cardWatermarkCheck.checked : true;
        const formatMode = currentCardFormat || 'code';

        const activeTab = tabsData[activeTabId];
        const isLockedSecret = !!(activeTab && activeTab.is_secret && !activeTab.secret_pass);
        const isDraw = !!(activeTab && activeTab.name && activeTab.name.endsWith('.draw'));
        let rawText = isLockedSecret
            ? "/* 🔒 Locked Secret Tab — Unlock to export card */"
            : (isDraw ? "/* QuickPad Whiteboard Drawing Tab */" : (editor ? editor.value : ""));

        // Expand tabs so Canvas preserves indentation instead of collapsing \t
        rawText = rawText.replace(/\t/g, '  ');

        // In markdown mode: strip multi-line <mark...>...</mark> tags BEFORE splitting lines
        if (formatMode === 'markdown') {
            rawText = rawText
                .replace(/<mark[^>]*>([\s\S]*?)<\/mark>/gi, '$1')
                .replace(/==([^=\n\r]+)==/g, '$1');
        }

        const lines = rawText.split('\n');
        const tabTitle = (activeTab && activeTab.name) ? activeTab.name : 'quickpad-note.txt';

        const scale = 2;
        const width = 1100 * scale;
        const padding = 60 * scale;
        const cardPadding = 36 * scale;
        const lineHeight = Math.round(baseFontSize * 1.55) * scale;
        const fontSizePx = baseFontSize * scale;

        // Dynamic line-number gutter width handles 1 to 99,999+ lines without colliding with code text
        const gutterDigits = Math.max(2, String(lines.length).length);
        const gutterWidth = formatMode === 'code'
            ? Math.max(44 * scale, Math.round((gutterDigits * baseFontSize * 0.65 + 22) * scale))
            : 0;
        const baseMaxTextWidth = width - (padding * 2) - (cardPadding * 2) - gutterWidth - (12 * scale);

        const allWrappedLines = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.length === 0) {
                allWrappedLines.push({ text: '', lineNum: i + 1, isBlank: true, mdStyle: 'p' });
                continue;
            }

            let mdStyle = 'p';
            let displayStr = line;
            let measureFont = `${fontSizePx}px "Fira Code", monospace`;
            let availWidth = baseMaxTextWidth;
            let mdChecked = false;

            if (formatMode === 'markdown') {
                if (line.startsWith('# ')) {
                    mdStyle = 'h1';
                    displayStr = line.replace(/^#\s+/, '');
                    measureFont = `bold ${fontSizePx * 1.3}px "Inter", sans-serif`;
                } else if (line.startsWith('## ')) {
                    mdStyle = 'h2';
                    displayStr = line.replace(/^##\s+/, '');
                    measureFont = `600 ${fontSizePx * 1.15}px "Inter", sans-serif`;
                } else if (line.startsWith('### ')) {
                    mdStyle = 'h3';
                    displayStr = line.replace(/^###\s+/, '');
                    measureFont = `600 ${fontSizePx * 1.05}px "Inter", sans-serif`;
                } else if (line.startsWith('> ')) {
                    mdStyle = 'quote';
                    displayStr = line.replace(/^>\s*/, '');
                    measureFont = `italic ${fontSizePx * 0.95}px "Inter", sans-serif`;
                    availWidth -= (14 * scale);
                } else if (/^[-*]\s*\[([ xX])\]\s*(.*)/.test(line)) {
                    const m = line.match(/^[-*]\s*\[([ xX])\]\s*(.*)/);
                    mdStyle = 'task';
                    mdChecked = m[1].toLowerCase() === 'x';
                    displayStr = m[2];
                    measureFont = `${fontSizePx}px "Inter", sans-serif`;
                    availWidth -= (22 * scale);
                } else if (/^[-*]\s+(.*)/.test(line)) {
                    mdStyle = 'bullet';
                    displayStr = line.replace(/^[-*]\s+/, '');
                    measureFont = `${fontSizePx}px "Inter", sans-serif`;
                    availWidth -= (16 * scale);
                } else {
                    measureFont = `${fontSizePx}px "Inter", sans-serif`;
                }
            }

            ctx.font = measureFont;
            const wrappedSegments = wrapCardLine(ctx, displayStr, Math.max(120 * scale, availWidth));
            wrappedSegments.forEach((seg, segIdx) => {
                allWrappedLines.push({
                    text: seg,
                    lineNum: segIdx === 0 ? (i + 1) : null,
                    isBlank: false,
                    mdStyle,
                    mdChecked,
                    isFirstSegment: segIdx === 0
                });
            });
        }

        if (allWrappedLines.length === 0) {
            allWrappedLines.push({ text: '', lineNum: 1, isBlank: true, mdStyle: 'p', isFirstSegment: true });
        }

        // Dynamically calculate lines per card page based on font size
        const linesPerPage = baseFontSize >= 24 ? 28 : (baseFontSize >= 20 ? 36 : 44);
        cardTotalPages = Math.max(1, Math.ceil(allWrappedLines.length / linesPerPage));

        pageIndex = Math.max(0, Math.min(pageIndex, cardTotalPages - 1));
        if (targetCanvas === cardRenderCanvas) {
            currentCardPage = pageIndex;
        }

        const pageLines = allWrappedLines.slice(pageIndex * linesPerPage, (pageIndex + 1) * linesPerPage);

        // Update modal UI indicators when rendering the preview canvas
        if (targetCanvas === cardRenderCanvas) {
            if (cardTotalPages > 1) {
                if (cardPaginationBar) cardPaginationBar.classList.remove('hidden');
                if (cardPageIndicator) cardPageIndicator.textContent = `Part ${currentCardPage + 1} of ${cardTotalPages}`;
                if (cardPrevPageBtn) cardPrevPageBtn.disabled = currentCardPage === 0;
                if (cardNextPageBtn) cardNextPageBtn.disabled = currentCardPage === cardTotalPages - 1;
                if (cardDownloadPngBtn) {
                    cardDownloadPngBtn.classList.remove('hidden');
                    cardDownloadPngBtn.textContent = `📥 Download Part ${currentCardPage + 1} (PNG)`;
                }
                if (cardDownloadAllBtn) {
                    cardDownloadAllBtn.textContent = `📥 Download All (${cardTotalPages} PNGs)`;
                }
            } else {
                if (cardPaginationBar) cardPaginationBar.classList.add('hidden');
                if (cardDownloadPngBtn) cardDownloadPngBtn.classList.add('hidden');
                if (cardDownloadAllBtn) cardDownloadAllBtn.textContent = `📥 Download PNG Card`;
            }
        }

        const titleBarHeight = 44 * scale;
        const textTopPadding = Math.max(28 * scale, Math.round(fontSizePx * 1.15));
        const footerHeight = showWatermark ? (36 * scale) : (18 * scale);
        const cardContentHeight = Math.max(160 * scale, textTopPadding + (pageLines.length * lineHeight) + (16 * scale));
        const cardHeight = titleBarHeight + cardContentHeight + footerHeight;
        const height = cardHeight + (padding * 2);

        targetCanvas.width = width;
        targetCanvas.height = height;

        // Background Gradient
        const bgGrad = ctx.createLinearGradient(0, 0, width, height);
        bgGrad.addColorStop(0, theme.bgGrad1);
        bgGrad.addColorStop(1, theme.bgGrad2);
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, width, height);

        // Radial Center Glow
        const glowRad = ctx.createRadialGradient(width / 2, height / 2, 80 * scale, width / 2, height / 2, width / 1.5);
        glowRad.addColorStop(0, theme.cardGlow);
        glowRad.addColorStop(1, 'transparent');
        ctx.fillStyle = glowRad;
        ctx.fillRect(0, 0, width, height);

        const cardX = padding;
        const cardY = padding;
        const cardW = width - (padding * 2);
        const cardH = cardHeight;
        const cardRadius = 16 * scale;

        function roundRect(c, x, y, w, h, r) {
            c.beginPath();
            c.moveTo(x + r, y);
            c.lineTo(x + w - r, y);
            c.quadraticCurveTo(x + w, y, x + w, y + r);
            c.lineTo(x + w, y + h - r);
            c.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
            c.lineTo(x + r, y + h);
            c.quadraticCurveTo(x, y + h, x, y + h - r);
            c.lineTo(x, y + r);
            c.quadraticCurveTo(x, y, x + r, y);
            c.closePath();
        }

        // Drop Shadow
        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
        ctx.shadowBlur = 40 * scale;
        ctx.shadowOffsetY = 20 * scale;
        roundRect(ctx, cardX, cardY, cardW, cardH, cardRadius);
        ctx.fillStyle = theme.cardBg;
        ctx.fill();
        ctx.restore();

        // Card Border
        roundRect(ctx, cardX, cardY, cardW, cardH, cardRadius);
        ctx.strokeStyle = theme.cardBorder;
        ctx.lineWidth = 1.5 * scale;
        ctx.stroke();

        // Traffic Light Window Dots
        const dotY = cardY + (22 * scale);
        const dotR = 6 * scale;
        const dotSpacing = 18 * scale;
        const dotStartX = cardX + (24 * scale);

        ['#ff5f56', '#ffbd2e', '#27c93f'].forEach((color, idx) => {
            ctx.beginPath();
            ctx.arc(dotStartX + (idx * dotSpacing), dotY, dotR, 0, Math.PI * 2);
            ctx.fillStyle = color;
            ctx.fill();
        });

        // Window Title & Page Indicator (truncated cleanly so it never collides with traffic-light dots)
        ctx.fillStyle = theme.textTitle;
        ctx.font = `600 ${14 * scale}px "Inter", sans-serif`;
        ctx.textAlign = 'center';
        const pageTitleSuffix = cardTotalPages > 1 ? ` (Part ${pageIndex + 1}/${cardTotalPages})` : '';
        const maxTitleW = cardW - (180 * scale);
        let renderedTitle = tabTitle + pageTitleSuffix;
        if (ctx.measureText(renderedTitle).width > maxTitleW) {
            let trimmed = tabTitle;
            while (trimmed.length > 3 && ctx.measureText(trimmed + '…' + pageTitleSuffix).width > maxTitleW) {
                trimmed = trimmed.slice(0, -1);
            }
            renderedTitle = trimmed + '…' + pageTitleSuffix;
        }
        ctx.fillText(renderedTitle, cardX + (cardW / 2), dotY + (5 * scale));

        // Window Header Divider
        ctx.beginPath();
        ctx.moveTo(cardX, cardY + titleBarHeight);
        ctx.lineTo(cardX + cardW, cardY + titleBarHeight);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.lineWidth = 1 * scale;
        ctx.stroke();

        // Text Content Rendering
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        let currentY = cardY + titleBarHeight + textTopPadding;

        if (formatMode === 'code') {
            const textStartX = cardX + cardPadding + gutterWidth;

            pageLines.forEach((item) => {
                if (item.lineNum !== null) {
                    ctx.fillStyle = theme.lineNums;
                    ctx.font = `500 ${fontSizePx * 0.85}px "Fira Code", monospace`;
                    ctx.textAlign = 'right';
                    ctx.fillText(String(item.lineNum), textStartX - (14 * scale), currentY);
                }

                ctx.textAlign = 'left';
                ctx.fillStyle = theme.textPrimary;
                ctx.font = `${fontSizePx}px "Fira Code", monospace`;
                ctx.fillText(item.text, textStartX, currentY);

                currentY += lineHeight;
            });
        } else {
            // Rendered Markdown Mode
            const textStartX = cardX + cardPadding;

            pageLines.forEach((item) => {
                ctx.textAlign = 'left';
                const text = item.text;

                if (item.mdStyle === 'h1') {
                    ctx.font = `bold ${fontSizePx * 1.3}px "Inter", sans-serif`;
                    ctx.fillStyle = theme.textTitle;
                    ctx.fillText(text, textStartX, currentY);
                } else if (item.mdStyle === 'h2') {
                    ctx.font = `600 ${fontSizePx * 1.15}px "Inter", sans-serif`;
                    ctx.fillStyle = theme.textTitle;
                    ctx.fillText(text, textStartX, currentY);
                } else if (item.mdStyle === 'h3') {
                    ctx.font = `600 ${fontSizePx * 1.05}px "Inter", sans-serif`;
                    ctx.fillStyle = theme.textTitle;
                    ctx.fillText(text, textStartX, currentY);
                } else if (item.mdStyle === 'quote') {
                    ctx.fillStyle = theme.cardBorder;
                    ctx.fillRect(textStartX, currentY - (lineHeight * 0.7), 3 * scale, lineHeight * 0.9);
                    ctx.font = `italic ${fontSizePx * 0.95}px "Inter", sans-serif`;
                    ctx.fillStyle = theme.textPrimary;
                    ctx.fillText(text, textStartX + (14 * scale), currentY);
                } else if (item.mdStyle === 'task') {
                    if (item.isFirstSegment) {
                        ctx.font = `bold ${fontSizePx * 0.9}px "Inter", sans-serif`;
                        ctx.fillStyle = item.mdChecked ? theme.textTitle : theme.lineNums;
                        ctx.fillText(item.mdChecked ? '☑' : '☐', textStartX, currentY);
                    }
                    ctx.font = `${fontSizePx}px "Inter", sans-serif`;
                    ctx.fillStyle = item.mdChecked ? 'rgba(255,255,255,0.65)' : theme.textPrimary;
                    ctx.fillText(text, textStartX + (22 * scale), currentY);
                } else if (item.mdStyle === 'bullet') {
                    if (item.isFirstSegment) {
                        ctx.font = `bold ${fontSizePx}px "Inter", sans-serif`;
                        ctx.fillStyle = theme.textTitle;
                        ctx.fillText('•', textStartX, currentY);
                    }
                    ctx.font = `${fontSizePx}px "Inter", sans-serif`;
                    ctx.fillStyle = theme.textPrimary;
                    ctx.fillText(text, textStartX + (16 * scale), currentY);
                } else {
                    ctx.font = `${fontSizePx}px "Inter", sans-serif`;
                    ctx.fillStyle = theme.textPrimary;
                    ctx.fillText(text, textStartX, currentY);
                }

                currentY += lineHeight;
            });
        }

        // Watermark Footer
        if (showWatermark) {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.38)';
            ctx.font = `500 ${12 * scale}px "Inter", sans-serif`;
            ctx.textAlign = 'right';
            const partString = cardTotalPages > 1 ? ` • Part ${pageIndex + 1} of ${cardTotalPages}` : '';
            ctx.fillText(`⚡ QuickPad${partString} • Zero-Knowledge E2EE • quickpad.org`, cardX + cardW - (20 * scale), cardY + cardH - (14 * scale));
        }
    }

    function renderNoteCard() {
        if (!cardRenderCanvas) return;
        renderCardToCanvas(cardRenderCanvas, currentCardPage);
        const wrapper = document.querySelector('.card-preview-wrapper');
        if (wrapper) wrapper.scrollTop = 0;
    }

    function openCardExportModal() {
        if (!cardExportModal) return;
        if (typeof closeAllDropdowns === 'function') closeAllDropdowns();
        const activeTab = tabsData[activeTabId];
        if (activeTab && activeTab.is_secret && !activeTab.secret_pass) {
            showToast("Unlock this secret tab before exporting an image card.", "warning");
            return;
        }
        if (glitchInterval) stopCipherGlitchAnimation();
        currentCardPage = 0;
        renderNoteCard();
        cardExportModal.classList.remove('hidden');
        const wrapper = document.querySelector('.card-preview-wrapper');
        if (wrapper) wrapper.scrollTop = 0;
    }

    function triggerCanvasPngDownload(canvasEl, filename) {
        return new Promise((resolve) => {
            const doDownload = (href, shouldRevoke) => {
                const link = document.createElement('a');
                link.download = filename;
                link.href = href;
                document.body.appendChild(link);
                link.click();
                link.remove();
                if (shouldRevoke) {
                    setTimeout(() => { try { URL.revokeObjectURL(href); } catch (e) {} }, 4000);
                }
                resolve();
            };
            if (canvasEl.toBlob) {
                canvasEl.toBlob((blob) => {
                    if (!blob) doDownload(canvasEl.toDataURL('image/png'), false);
                    else doDownload(URL.createObjectURL(blob), true);
                }, 'image/png');
            } else {
                doDownload(canvasEl.toDataURL('image/png'), false);
            }
        });
    }

    function initCardExporter() {
        if (exportCardBtn) exportCardBtn.addEventListener('click', openCardExportModal);

        if (cardFontSizeSelect) cardFontSizeSelect.addEventListener('change', renderNoteCard);
        if (cardWatermarkCheck) cardWatermarkCheck.addEventListener('change', renderNoteCard);

        cardThemeButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                cardThemeButtons.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                currentCardTheme = btn.getAttribute('data-card-theme') || 'cyber';
                renderNoteCard();
            });
        });

        cardFormatButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                cardFormatButtons.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                currentCardFormat = btn.getAttribute('data-card-format') || 'code';
                renderNoteCard();
            });
        });

        // Pager buttons for multi-part cards
        if (cardPrevPageBtn) {
            cardPrevPageBtn.addEventListener('click', () => {
                if (currentCardPage > 0) {
                    currentCardPage--;
                    renderNoteCard();
                }
            });
        }

        if (cardNextPageBtn) {
            cardNextPageBtn.addEventListener('click', () => {
                if (currentCardPage < cardTotalPages - 1) {
                    currentCardPage++;
                    renderNoteCard();
                }
            });
        }

        // Download Single/Current PNG
        if (cardDownloadPngBtn) {
            cardDownloadPngBtn.addEventListener('click', async () => {
                if (!cardRenderCanvas) return;
                const tabName = (tabsData[activeTabId] ? tabsData[activeTabId].name : 'note').replace(/\.[^/.]+$/, "");
                const partSuffix = cardTotalPages > 1 ? `-part-${currentCardPage + 1}-of-${cardTotalPages}` : '-card';
                await triggerCanvasPngDownload(cardRenderCanvas, `quickpad-${tabName}${partSuffix}.png`);
                showToast(`📥 Card Part ${currentCardPage + 1} downloaded as PNG!`, 'success');
            });
        }

        // Download All PNG Cards (Splits into multiple files without cutoff)
        if (cardDownloadAllBtn) {
            cardDownloadAllBtn.addEventListener('click', async () => {
                if (!cardRenderCanvas || isDownloadingAllCards) return;
                const tabName = (tabsData[activeTabId] ? tabsData[activeTabId].name : 'note').replace(/\.[^/.]+$/, "");

                if (cardTotalPages <= 1) {
                    await triggerCanvasPngDownload(cardRenderCanvas, `quickpad-${tabName}-card.png`);
                    showToast("📥 Card downloaded as PNG!", 'success');
                    return;
                }

                isDownloadingAllCards = true;
                cardDownloadAllBtn.disabled = true;
                try {
                    showToast(`⏳ Generating all ${cardTotalPages} PNG card parts...`, 'info');
                    const exportCanvas = document.createElement('canvas');
                    const total = cardTotalPages;
                    for (let p = 0; p < total; p++) {
                        renderCardToCanvas(exportCanvas, p);
                        await triggerCanvasPngDownload(exportCanvas, `quickpad-${tabName}-part-${p + 1}-of-${total}.png`);
                        await new Promise(res => setTimeout(res, 220));
                    }
                    showToast(`📥 All ${total} PNG card files downloaded!`, 'success');
                } finally {
                    isDownloadingAllCards = false;
                    cardDownloadAllBtn.disabled = false;
                }
            });
        }

        // Download Note as Plain Text (.txt) directly from Card Modal
        if (cardDownloadTxtBtn) {
            cardDownloadTxtBtn.addEventListener('click', () => {
                const tab = tabsData[activeTabId] || { name: 'note.txt' };
                if (tab.is_secret && !tab.secret_pass) {
                    showToast("Unlock this secret tab before exporting.", "warning");
                    return;
                }
                if (tab.name && tab.name.endsWith('.draw')) {
                    showToast("Whiteboard (.draw) tabs cannot be exported as .txt — use PNG export.", "info");
                    return;
                }
                if (glitchInterval) stopCipherGlitchAnimation();
                const fname = tab.name.endsWith('.txt') ? tab.name : `${tab.name.replace(/\.[^/.]+$/, "")}.txt`;
                if (editor) downloadFile(fname, editor.value, 'text/plain');
            });
        }

        // Download Note as Markdown (.md) directly from Card Modal
        if (cardDownloadMdBtn) {
            cardDownloadMdBtn.addEventListener('click', () => {
                const tab = tabsData[activeTabId] || { name: 'note.md' };
                if (tab.is_secret && !tab.secret_pass) {
                    showToast("Unlock this secret tab before exporting.", "warning");
                    return;
                }
                if (tab.name && tab.name.endsWith('.draw')) {
                    showToast("Whiteboard (.draw) tabs cannot be exported as .md — use PNG export.", "info");
                    return;
                }
                if (glitchInterval) stopCipherGlitchAnimation();
                const fname = tab.name.endsWith('.md') ? tab.name : `${tab.name.replace(/\.[^/.]+$/, "")}.md`;
                if (editor) downloadFile(fname, editor.value, 'text/markdown');
            });
        }

        // Copy Card Image to Clipboard (Safari-safe synchronous ClipboardItem with Promise)
        if (cardCopyImgBtn) {
            cardCopyImgBtn.addEventListener('click', async () => {
                if (!cardRenderCanvas) return;
                if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
                    showToast("Image clipboard copy isn't supported here — use Download PNG.", 'warning');
                    return;
                }
                try {
                    const blobPromise = new Promise((resolve, reject) => {
                        cardRenderCanvas.toBlob((blob) => {
                            if (blob) resolve(blob);
                            else reject(new Error("Canvas export failed"));
                        }, 'image/png');
                    });
                    await navigator.clipboard.write([
                        new ClipboardItem({ 'image/png': blobPromise })
                    ]);
                    const partMsg = cardTotalPages > 1 ? ` (Part ${currentCardPage + 1})` : '';
                    showToast(`📋 Card image${partMsg} copied to clipboard!`, 'success');
                } catch (e) {
                    showToast("Clipboard image copy blocked by browser — use Download PNG instead.", 'warning');
                }
            });
        }
    }

    // =========================================================================
    // 5. 100% CLIENT-SIDE OFFLINE QR CODE GENERATOR (ISO/IEC 18004, Zero-Leak)
    // =========================================================================
    // Never sends URL hash keys to any third-party QR API; renders directly in browser RAM.
    const QR_ECC_L_SPECS = [
        null,
        // [totalCw, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignPositions]
        [26,  7, 1,  19, 0,   0, []],
        [44, 10, 1,  34, 0,   0, [6, 18]],
        [70, 15, 1,  55, 0,   0, [6, 22]],
        [100, 20, 1,  80, 0,   0, [6, 26]],
        [134, 26, 1, 108, 0,   0, [6, 30]],
        [172, 18, 2,  68, 0,   0, [6, 34]],
        [196, 20, 2,  78, 0,   0, [6, 22, 38]],
        [242, 24, 2,  97, 0,   0, [6, 24, 42]],
        [292, 30, 2, 116, 0,   0, [6, 26, 46]],
        [346, 18, 2,  68, 2,  69, [6, 28, 50]],
        [404, 20, 4,  81, 0,   0, [6, 30, 54]],
        [466, 24, 2,  92, 2,  93, [6, 32, 58]],
        [532, 26, 4, 107, 0,   0, [6, 34, 62]],
        [581, 30, 3, 115, 1, 116, [6, 26, 46, 66]]
    ];

    function qrGfMul(a, b) {
        let p = 0;
        for (let i = 0; i < 8; i++) {
            if (b & 1) p ^= a;
            const hi = a & 0x80;
            a = (a << 1) & 0xFF;
            if (hi) a ^= 0x1D;
            b >>>= 1;
        }
        return p;
    }

    function qrRsRemainder(data, ecLen) {
        // Generator polynomial product_{i=0..ecLen-1}(x - alpha^i)
        let gen = [1];
        let root = 1;
        for (let i = 0; i < ecLen; i++) {
            const next = new Array(gen.length + 1).fill(0);
            for (let j = 0; j < gen.length; j++) {
                next[j] ^= gen[j];
                next[j + 1] ^= qrGfMul(gen[j], root);
            }
            gen = next;
            root = qrGfMul(root, 2);
        }
        const rem = new Uint8Array(ecLen);
        for (let i = 0; i < data.length; i++) {
            const factor = data[i] ^ rem[0];
            for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
            rem[ecLen - 1] = 0;
            if (factor !== 0) {
                for (let j = 0; j < ecLen; j++) {
                    rem[j] ^= qrGfMul(gen[j + 1], factor);
                }
            }
        }
        return rem;
    }

    function generateQrMatrix(text) {
        const bytes = new TextEncoder().encode(String(text || ''));
        let version = 0;
        for (let v = 1; v < QR_ECC_L_SPECS.length; v++) {
            const s = QR_ECC_L_SPECS[v];
            const dataCap = s[2] * s[3] + s[4] * s[5];
            const countBits = v < 10 ? 8 : 16;
            const neededBits = 4 + countBits + bytes.length * 8;
            if (Math.ceil(neededBits / 8) <= dataCap) {
                version = v;
                break;
            }
        }
        if (version === 0) return null;

        const spec = QR_ECC_L_SPECS[version];
        const ecPerBlock = spec[1];
        const g1Blocks = spec[2], g1Data = spec[3];
        const g2Blocks = spec[4], g2Data = spec[5];
        const alignCoords = spec[6];
        const totalDataCw = g1Blocks * g1Data + g2Blocks * g2Data;

        // 1. Encode data bitstream (Byte mode 0100)
        const bits = [];
        const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
        };
        pushBits(0b0100, 4);
        pushBits(bytes.length, version < 10 ? 8 : 16);
        for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
        const capBits = totalDataCw * 8;
        const termLen = Math.min(4, capBits - bits.length);
        for (let i = 0; i < termLen; i++) bits.push(0);
        while (bits.length % 8 !== 0) bits.push(0);
        const dataCw = [];
        for (let i = 0; i < bits.length; i += 8) {
            let b = 0;
            for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
            dataCw.push(b);
        }
        let padToggle = 0;
        while (dataCw.length < totalDataCw) {
            dataCw.push(padToggle === 0 ? 0xEC : 0x11);
            padToggle ^= 1;
        }

        // 2. Split into RS blocks & interleave
        const dataBlocks = [];
        const ecBlocks = [];
        let offset = 0;
        for (let b = 0; b < g1Blocks; b++) {
            const blk = dataCw.slice(offset, offset + g1Data);
            offset += g1Data;
            dataBlocks.push(blk);
            ecBlocks.push(qrRsRemainder(blk, ecPerBlock));
        }
        for (let b = 0; b < g2Blocks; b++) {
            const blk = dataCw.slice(offset, offset + g2Data);
            offset += g2Data;
            dataBlocks.push(blk);
            ecBlocks.push(qrRsRemainder(blk, ecPerBlock));
        }

        const interleaved = [];
        const maxDataLen = Math.max(g1Data, g2Data);
        for (let i = 0; i < maxDataLen; i++) {
            for (let b = 0; b < dataBlocks.length; b++) {
                if (i < dataBlocks[b].length) interleaved.push(dataBlocks[b][i]);
            }
        }
        for (let i = 0; i < ecPerBlock; i++) {
            for (let b = 0; b < ecBlocks.length; b++) {
                interleaved.push(ecBlocks[b][i]);
            }
        }

        // 3. Place function patterns
        const size = version * 4 + 17;
        const modules = Array.from({ length: size }, () => new Uint8Array(size));
        const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

        const setFunc = (r, c, dark) => {
            if (r < 0 || r >= size || c < 0 || c >= size) return;
            modules[r][c] = dark ? 1 : 0;
            isFunc[r][c] = 1;
        };

        const placeFinder = (tr, tc) => {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const r = tr + dr, c = tc + dc;
                    if (r < 0 || r >= size || c < 0 || c >= size) continue;
                    const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                    const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
                    const isCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
                    setFunc(r, c, inOuter && (isBorder || isCore));
                }
            }
        };
        placeFinder(0, 0);
        placeFinder(0, size - 7);
        placeFinder(size - 7, 0);

        // Timing patterns
        for (let i = 8; i < size - 8; i++) {
            const dark = (i % 2 === 0);
            if (!isFunc[6][i]) setFunc(6, i, dark);
            if (!isFunc[i][6]) setFunc(i, 6, dark);
        }

        // Alignment patterns (skip only the 3 corners occupied by finder patterns; timing line overlaps are intentional per ISO/IEC 18004)
        for (let i = 0; i < alignCoords.length; i++) {
            for (let j = 0; j < alignCoords.length; j++) {
                const isCorner = (i === 0 && j === 0) ||
                    (i === 0 && j === alignCoords.length - 1) ||
                    (i === alignCoords.length - 1 && j === 0);
                if (isCorner) continue;
                const ar = alignCoords[i], ac = alignCoords[j];
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        const dist = Math.max(Math.abs(dr), Math.abs(dc));
                        setFunc(ar + dr, ac + dc, dist !== 1);
                    }
                }
            }
        }

        // Reserve format info + dark module
        for (let i = 0; i <= 8; i++) {
            if (i !== 6) {
                setFunc(8, i, false);
                setFunc(i, 8, false);
            }
        }
        for (let i = 0; i < 8; i++) {
            setFunc(8, size - 1 - i, false);
            setFunc(size - 1 - i, 8, false);
        }
        setFunc(size - 8, 8, true);

        // Version info (v >= 7)
        if (version >= 7) {
            let rem = version;
            for (let i = 0; i < 12; i++) {
                rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
            }
            const verBits = (version << 12) | rem;
            for (let i = 0; i < 18; i++) {
                const bit = ((verBits >>> i) & 1) === 1;
                const a = size - 11 + (i % 3);
                const b = Math.floor(i / 3);
                setFunc(b, a, bit);
                setFunc(a, b, bit);
            }
        }

        // 4. Zig-zag place codewords
        let bitIdx = 0;
        const totalBits = interleaved.length * 8;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            const upward = (((size - 1 - right) >> 1) & 1) === 0;
            for (let step = 0; step < size; step++) {
                const r = upward ? (size - 1 - step) : step;
                for (let colOff = 0; colOff < 2; colOff++) {
                    const c = right - colOff;
                    if (!isFunc[r][c]) {
                        let bit = 0;
                        if (bitIdx < totalBits) {
                            bit = (interleaved[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
                            bitIdx++;
                        }
                        modules[r][c] = bit;
                    }
                }
            }
        }

        // 5. Choose lowest-penalty mask (0..7)
        const writeFormatBits = (grid, maskIdx) => {
            const data5 = (0b01 << 3) | maskIdx; // ECC Level L = 01
            let rem = data5;
            for (let i = 0; i < 10; i++) {
                rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
            }
            const fmt = ((data5 << 10) | rem) ^ 0x5412;
            for (let i = 0; i <= 5; i++) grid[8][i] = (fmt >>> (14 - i)) & 1;
            grid[8][7] = (fmt >>> 8) & 1;
            grid[8][8] = (fmt >>> 7) & 1;
            grid[7][8] = (fmt >>> 6) & 1;
            for (let i = 9; i < 15; i++) grid[14 - i][8] = (fmt >>> (14 - i)) & 1;
            for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (fmt >>> i) & 1;
            for (let i = 0; i < 7; i++) grid[size - 7 + i][8] = (fmt >>> (8 + i)) & 1;
        };

        const maskCondition = (m, r, c) => {
            switch (m) {
                case 0: return ((r + c) & 1) === 0;
                case 1: return (r & 1) === 0;
                case 2: return (c % 3) === 0;
                case 3: return ((r + c) % 3) === 0;
                case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
                case 5: return (((r * c) & 1) + ((r * c) % 3)) === 0;
                case 6: return ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0;
                default: return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0;
            }
        };

        const scorePenalty = (grid) => {
            let penalty = 0;
            let darkCount = 0;
            for (let r = 0; r < size; r++) {
                let runColor = grid[r][0], runLen = 1;
                if (runColor) darkCount++;
                for (let c = 1; c < size; c++) {
                    if (grid[r][c]) darkCount++;
                    if (grid[r][c] === runColor) {
                        runLen++;
                    } else {
                        if (runLen >= 5) penalty += 3 + (runLen - 5);
                        runColor = grid[r][c];
                        runLen = 1;
                    }
                }
                if (runLen >= 5) penalty += 3 + (runLen - 5);
            }
            for (let c = 0; c < size; c++) {
                let runColor = grid[0][c], runLen = 1;
                for (let r = 1; r < size; r++) {
                    if (grid[r][c] === runColor) {
                        runLen++;
                    } else {
                        if (runLen >= 5) penalty += 3 + (runLen - 5);
                        runColor = grid[r][c];
                        runLen = 1;
                    }
                }
                if (runLen >= 5) penalty += 3 + (runLen - 5);
            }
            for (let r = 0; r < size - 1; r++) {
                for (let c = 0; c < size - 1; c++) {
                    const v = grid[r][c];
                    if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
                        penalty += 3;
                    }
                }
            }
            const k = Math.floor(Math.abs(darkCount * 20 - size * size * 10) / (size * size));
            penalty += k * 10;
            return penalty;
        };

        let bestGrid = null;
        let bestPenalty = Infinity;
        for (let m = 0; m < 8; m++) {
            const candidate = modules.map((row, r) => {
                const copy = new Uint8Array(row);
                for (let c = 0; c < size; c++) {
                    if (!isFunc[r][c] && maskCondition(m, r, c)) {
                        copy[c] ^= 1;
                    }
                }
                return copy;
            });
            writeFormatBits(candidate, m);
            const p = scorePenalty(candidate);
            if (p < bestPenalty) {
                bestPenalty = p;
                bestGrid = candidate;
            }
        }
        return bestGrid;
    }

    function renderQrToDataUrl(text, pixelSize = 260, fg = '#050811', bg = '#ffffff') {
        const matrix = generateQrMatrix(text);
        if (!matrix) return null;
        const n = matrix.length;
        const quiet = 4;
        const totalModules = n + quiet * 2;
        const cell = Math.max(2, Math.floor(pixelSize / totalModules));
        const canvasSize = cell * totalModules;

        const canvas = document.createElement('canvas');
        canvas.width = canvasSize;
        canvas.height = canvasSize;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvasSize, canvasSize);
        ctx.fillStyle = fg;
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                if (matrix[r][c]) {
                    ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
                }
            }
        }
        return canvas.toDataURL('image/png');
    }

    // 6. Password-Protected One-Click Read-Only Sharing & Offline Zero-Knowledge QR
    const sharePassCheckbox = document.getElementById('share-pass-checkbox');
    const sharePassContainer = document.getElementById('share-pass-container');
    const sharePassInput = document.getElementById('share-pass-input');
    const sharePassGenBtn = document.getElementById('share-pass-gen-btn');
    const shareEditGroup = document.getElementById('share-edit-group');

    let shareLinkSeq = 0;
    function invalidateViewLink() {
        ++shareLinkSeq;
        if (shareViewLink) {
            shareViewLink.value = '';
            shareViewLink.placeholder = 'Preparing read-only link...';
        }
        if (copyViewLink) copyViewLink.disabled = true;
        // Hide the previous QR before the first await. While PBKDF2 runs, the
        // old full-edit QR must not stay scannable after protection is enabled.
        if (sharePassCheckbox && sharePassCheckbox.checked && shareQrImg) {
            shareQrImg.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
            shareQrImg.alt = 'Updating protected QR code';
            shareQrImg.style.display = 'none';
            const pendingCaption = document.getElementById('share-qr-caption');
            const pendingHint = document.getElementById('share-qr-hint');
            if (pendingCaption) pendingCaption.textContent = 'Encrypting Protected QR Code...';
            if (pendingHint) pendingHint.textContent = 'The previous QR code is hidden until the protected link is ready.';
        }
    }

    async function updateShareLinks() {
        invalidateViewLink();
        const seq = shareLinkSeq;
        const appBase = getAppBaseUrl();
        let baseToken = currentToken;
        if (urlKey) baseToken += '_' + urlKey;
        const fullEditUrl = `${appBase}#${baseToken}`;
        // The view link carries the snapshot key, never the edit key. Its
        // document id is derived from the view key, so the bare id is not used.
        if (shareEditLink) shareEditLink.value = isReadOnly ? '' : fullEditUrl;
        if (shareEditGroup) shareEditGroup.classList.toggle('hidden', isReadOnly);
        if (!isReadOnly && !sharePassCheckbox?.checked) renderShareQr(fullEditUrl, '');

        let viewKeyForLink = isReadOnly ? urlKey : '';
        let viewLinkExpired = false;
        if (!isReadOnly && navigator.onLine) {
            try {
                viewKeyForLink = viewKey || await awaitCloudWrite(ensureViewKey(), CLOUD_WRITE_TIMEOUT_MS);
                if (seq !== shareLinkSeq) return;
                if (viewKeyForLink) {
                    const expiredNow = !!(viewExpiresAt && viewExpiresAt <= Date.now());
                    if (!await awaitCloudWrite(publishViewSnapshot(), CLOUD_WRITE_TIMEOUT_MS)) {
                        viewKeyForLink = '';
                    } else if (expiredNow) {
                        // The snapshot is cleared, so do not offer a dead URL.
                        viewKeyForLink = '';
                        viewLinkExpired = true;
                    }
                }
            } catch (e) { viewKeyForLink = ''; }
        }
        if (seq !== shareLinkSeq) return;
        if (!viewKeyForLink) {
            if (shareViewLink) {
                shareViewLink.placeholder = viewLinkExpired
                    ? 'This view link has expired. Pick a new expiry or revoke and create a new link.'
                    : 'View unavailable. Reconnect and reopen Share.';
            }
            if (isReadOnly || sharePassCheckbox?.checked) {
                if (shareQrImg) shareQrImg.style.display = 'none';
                const caption = document.getElementById('share-qr-caption');
                const hint = document.getElementById('share-qr-hint');
                if (caption) caption.textContent = viewLinkExpired ? 'Read-only QR expired' : 'Read-only QR unavailable';
                if (hint) hint.textContent = viewLinkExpired
                    ? 'Pick a new expiry or revoke and create a new link.'
                    : 'Reconnect and reopen Share to try again.';
            }
            return;
        }
        const viewDocId = isReadOnly
            ? currentToken
            : deriveViewDocId(currentToken, viewKeyForLink);
        let fullViewUrl = (viewDocId && viewKeyForLink)
            ? `${appBase}?view=${encodeURIComponent(viewDocId)}#${encodeURIComponent(viewKeyForLink)}`
            : '';

        if (sharePassCheckbox && sharePassCheckbox.checked) {
            const pass = sharePassInput ? sharePassInput.value.trim() : '';
            const keyToProtect = viewKeyForLink;
            if (!pass || !keyToProtect || !QP || !viewDocId) {
                // Fail closed: never silently emit an unprotected Read-Only link.
                fullViewUrl = '';
                if (shareViewLink) {
                    shareViewLink.placeholder = !QP
                        ? 'Encryption engine unavailable'
                        : 'Enter a passcode above to generate protected link';
                }
            } else {
                // Fail closed while PBKDF2 derives so a fast Copy click can never copy an unprotected link.
                if (shareViewLink) {
                    shareViewLink.value = '';
                    shareViewLink.placeholder = 'Encrypting protected link...';
                }
                // PBKDF2-SHA256 (600k) + AES-256-CBC + HMAC, versioned envelope.
                let encKey = '';
                try {
                    encKey = await QP.sealPass(keyToProtect, pass, QP.stableSalt('share|' + (currentToken || 'local')));
                } catch (e) { encKey = ''; }
                if (seq !== shareLinkSeq) return;
                if (!encKey) {
                    fullViewUrl = '';
                    if (shareViewLink) shareViewLink.placeholder = 'Could not encrypt the link — try a different passcode';
                } else {
                    fullViewUrl = `${appBase}?view=${encodeURIComponent(viewDocId)}&protected=1#${encodeURIComponent(encKey)}`;
                }
            }
        }

        if (seq !== shareLinkSeq) return;

        if (shareViewLink) shareViewLink.value = fullViewUrl;
        if (copyViewLink) copyViewLink.disabled = !fullViewUrl;
        if (isReadOnly || sharePassCheckbox?.checked) renderShareQr(fullEditUrl, fullViewUrl);
    }

    function renderShareQr(fullEditUrl, fullViewUrl) {

        if (shareQrImg) {
            const passProtected = !!(sharePassCheckbox && sharePassCheckbox.checked);
            // A QR code must never bypass the passcode. When protection is on,
            // encode the protected view link, not the full edit link.
            const qrTargetUrl = (isReadOnly || passProtected) ? fullViewUrl : fullEditUrl;
            const qrDataUrl = qrTargetUrl ? renderQrToDataUrl(qrTargetUrl, 260, '#050811', '#ffffff') : null;
            const qrCaption = document.getElementById('share-qr-caption');
            const qrHint = document.getElementById('share-qr-hint');
            if (qrDataUrl) {
                shareQrImg.src = qrDataUrl;
                shareQrImg.alt = (isReadOnly || passProtected)
                    ? (passProtected ? 'Passcode-protected read-only workspace QR Code' : 'Read-only workspace QR Code')
                    : 'Offline Full-Access Workspace QR Code';
                shareQrImg.style.display = '';
                if (qrCaption) qrCaption.textContent = passProtected ? 'Protected Read-Only QR Code' : (isReadOnly ? 'Read-Only QR Code' : 'Mobile QR Code (Full Edit Access)');
                if (qrHint) qrHint.textContent = passProtected
                    ? 'The QR opens the passcode-protected view link. The passcode is still required.'
                    : (isReadOnly ? 'Opens the read-only page on another device.' : 'Warning: this unprotected QR gives full edit access.');
            } else {
                shareQrImg.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
                shareQrImg.alt = passProtected ? 'Protected view link is too long for the on-device QR renderer' : 'QR unavailable (enter passcode or shorten URL)';
                shareQrImg.style.display = 'none';
                if (qrCaption) qrCaption.textContent = 'QR Code Unavailable';
                if (qrHint) qrHint.textContent = passProtected
                    ? 'Use the protected view link above. It is too long for this QR renderer.'
                    : 'Enter a passcode or shorten the URL, then try again.';
            }
        }
    }

    function initComfortAndShareControls() {
        if (closeShortcuts && shortcutsModal) {
            closeShortcuts.addEventListener('click', () => shortcutsModal.classList.add('hidden'));
        }
        if (shortcutsBtn) {
            shortcutsBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                closeAllDropdowns();
                openShortcutsModal();
            });
        }
        if (outlineToggleBtn) {
            outlineToggleBtn.setAttribute('aria-expanded', 'false');
            outlineToggleBtn.addEventListener('click', () => {
                toggleOutlinePanel();
                closeAllDropdowns();
            });
        }
        if (outlineClose) outlineClose.addEventListener('click', () => setOutlinePanel(false));
        if (shareViewExpiry) {
            shareViewExpiry.addEventListener('change', () => {
                if (shareViewExpiry.value === 'custom') return;
                viewLinkGeneration += 1;
                viewExpiresAt = expiryMsFromSelect(shareViewExpiry.value);
                viewExpiryLocalPending = true;
                syncShareExpirySelectFromState();
                updateShareLinks();
            });
        }
        if (shareRevokeBtn) {
            shareRevokeBtn.addEventListener('click', async () => {
                if (shareRevokeBtn.disabled) return;
                shareRevokeBtn.disabled = true;
                const ok = await revokeWorkspaceViewLink();
                if (!ok) {
                    showToast('Could not revoke the view link. Reconnect and try again.', 'error');
                    syncShareExpirySelectFromState();
                    return;
                }
                await updateShareLinks();
            });
        }
        if (closeNoteShare) closeNoteShare.addEventListener('click', closeNoteShareModal);
        if (copyNoteLink) {
            copyNoteLink.addEventListener('click', () => {
                if (shareNoteLink && shareNoteLink.value) copyToClipboard(shareNoteLink.value, 'Note view link copied!');
            });
        }
        if (shareNoteExpiry) {
            shareNoteExpiry.addEventListener('change', async () => {
                if (shareNoteExpiry.value === 'custom') return;
                noteViewExpiresAt = expiryMsFromSelect(shareNoteExpiry.value);
                const tid = noteShareModalTid;
                if (tid && noteViews[tid]) await createOrUpdateNoteViewLink(tid);
                else renderNoteShareModal();
            });
        }
        if (shareNoteCreate) {
            shareNoteCreate.addEventListener('click', async () => {
                const tid = noteShareModalTid;
                if (!tid) return;
                shareNoteCreate.disabled = true;
                await createOrUpdateNoteViewLink(tid);
                renderNoteShareModal();
            });
        }
        if (shareNoteRevoke) {
            shareNoteRevoke.addEventListener('click', async () => {
                const tid = noteShareModalTid;
                if (!tid || !noteViews[tid]) return;
                shareNoteRevoke.disabled = true;
                await removeNoteViewLink(tid);
                renderNoteShareModal();
            });
        }
        startNoteBurnTicker();
    }

    function initSharePassProtection() {
        if (!sharePassCheckbox) return;

        sharePassCheckbox.addEventListener('change', () => {
            if (sharePassCheckbox.checked) {
                if (sharePassContainer) sharePassContainer.classList.remove('hidden');
                if (sharePassInput && !sharePassInput.value) {
                    sharePassInput.value = generateCryptoRandom(12);
                }
            } else {
                if (sharePassContainer) sharePassContainer.classList.add('hidden');
            }
            updateShareLinks();
        });

        if (sharePassInput) {
            // PBKDF2 is deliberately expensive, so debounce while the passcode is being typed.
            let sharePassDebounce = null;
            sharePassInput.addEventListener('input', () => {
                invalidateViewLink();
                clearTimeout(sharePassDebounce);
                sharePassDebounce = setTimeout(updateShareLinks, 350);
            });
        }

        if (sharePassGenBtn) {
            sharePassGenBtn.addEventListener('click', () => {
                if (sharePassInput) {
                    sharePassInput.value = generateCryptoRandom(12);
                    updateShareLinks();
                }
            });
        }
    }

    // A browser-local screen lock. It gates the UI, not the workspace key.
    const securityEl = id => document.getElementById(id);
    const center = securityEl('privacy-center');
    const cover = securityEl('screen-lock');
    const lockField = securityEl('lock-pass');
    const lockStorage = 'quickpad_screen_lock_v1';
    const proofText = 'QuickPad screen lock v1';
    let lockConfig = readLockConfig();
    let lastActivity = Date.now(), unlockPending = false, startAfterUnlock = null;
    let canUseDevice = false;

    function readLockConfig() {
        const raw = safeStorageGet(lockStorage);
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed?.proof === 'string' && [1,5,15,30].includes(parsed.minutes)) return parsed;
        } catch {}
        return { broken: true, minutes: 1 };
    }
    function saveLockConfig(next) {
        if (next) {
            if (!safeStorageSet(lockStorage, JSON.stringify(next))) return false;
        } else {
            safeStorageRemove(lockStorage);
            if (safeStorageGet(lockStorage)) return false;
        }
        lockConfig = next;
        lastActivity = Date.now();
        return true;
    }
    function coverWorkspace() {
        if (!lockConfig || cover.open || !cover.isConnected) return;
        if (studio.open) studio.close();
        if (explorer.open) explorer.close();
        document.body.classList.add('qp-covered');
        lockField.value = '';
        securityEl('lock-message').textContent = lockConfig.broken ? 'Lock settings could not be read. Keep this browser’s saved data intact.' : '';
        securityEl('lock-device').hidden = !lockConfig.device;
        cover.showModal();
        lockField.focus();
        if (isAppInitialized) {
            checkpointPendingLocalEdits();
            if (isVoiceActive) stopVoice();
            if (isDictating) stopDictation();
            stopScreensaver();
        }
    }
    function idleLockDue(config, last, now) {
        return !!config && (now < last || now - last >= config.minutes * 60000);
    }
    function checkInactivity(event) {
        if (!lockConfig || cover.open || !cover.isConnected) return;
        const now = Date.now();
        if (idleLockDue(lockConfig, lastActivity, now)) coverWorkspace();
        else if (event?.isTrusted && !document.hidden && event.type !== 'visibilitychange' && event.type !== 'pageshow') lastActivity = now;
    }
    for (const name of ['keydown','pointerdown','pointermove','touchstart','wheel','pageshow']) {
        window.addEventListener(name, checkInactivity, {capture:true,passive:true});
    }
    document.addEventListener('visibilitychange', checkInactivity);
    window.addEventListener('pagehide', coverWorkspace);
    setInterval(checkInactivity, 1000);
    window.addEventListener('storage', event => {
        if (event.key !== lockStorage) return;
        lockConfig = readLockConfig();
        if (lockConfig) coverWorkspace();
        else if (cover.open) finishUnlock();
    });
    cover.addEventListener('cancel', event => event.preventDefault());
    cover.addEventListener('keydown', event => event.stopPropagation());
    center.addEventListener('keydown', event => event.stopPropagation());
    function finishUnlock() {
        lastActivity = Date.now();
        lockField.value = '';
        document.body.classList.remove('qp-covered');
        cover.close();
        if (startAfterUnlock) {
            const resume = startAfterUnlock;
            startAfterUnlock = null;
            resume();
        }
    }
    async function verifyScreenPass(pass, config) {
        if (!config?.proof || !pass) return false;
        try { return await QP.openPass(config.proof, pass) === proofText; }
        catch { return false; }
    }
    // A device credential must reproduce the PRF secret to open its verifier.
    // No biometric data or raw credential secret is stored in QuickPad.
    async function deviceSecret(device) {
        const credential = await navigator.credentials.get({publicKey:{
            challenge:crypto.getRandomValues(new Uint8Array(32)),
            allowCredentials:[{type:'public-key', id:base64ToArrayBuffer(device.id)}],
            userVerification:'required', timeout:60000,
            extensions:{prf:{eval:{first:base64ToArrayBuffer(device.salt)}}}
        }});
        const result = credential?.getClientExtensionResults().prf?.results?.first;
        if (!result || result.byteLength !== 32) throw new Error('Device verification unavailable');
        return arrayBufferToBase64(result);
    }
    async function unlockScreen(useDevice) {
        if (unlockPending || !cover.open) return;
        const config = lockConfig;
        const pass = lockField.value;
        lockField.value = '';
        unlockPending = true;
        const message = securityEl('lock-message');
        message.textContent = 'Checking…';
        try {
            const valid = useDevice
                ? QP.openFast(config.device.proof, await deviceSecret(config.device), 'screen-device') === proofText
                : await verifyScreenPass(pass, config);
            if (valid && lockConfig === config) finishUnlock();
            else message.textContent = 'Could not unlock. Try your screen lock passphrase.';
        } catch { message.textContent = 'Device unlock unavailable. Use your passphrase.'; }
        finally { unlockPending = false; if (cover.open) lockField.focus(); }
    }
    securityEl('lock-form').addEventListener('submit', event => { event.preventDefault(); unlockScreen(false); });
    securityEl('lock-device').onclick = () => unlockScreen(true);
    const lockSignal = 'quickpad_lock_signal';
    window.addEventListener('storage', event => {
        if (event.key === lockSignal && event.newValue) coverWorkspace();
    });
    securityEl('center-lock').onclick = () => {
        center.close();
        coverWorkspace();
        safeStorageSet(lockSignal, generateCryptoRandom(12));
    };
    securityEl('center-timeout').onchange = event => {
        if (!lockConfig) return;
        if (!saveLockConfig({...lockConfig, minutes:Number(event.target.value)})) {
            event.target.value = String(lockConfig.minutes);
            securityEl('center-message').textContent = 'Could not save timeout.';
        }
    };
    async function configureScreen(deviceMode) {
        const old = lockConfig;
        const minutes = Number(securityEl('center-timeout').value);
        center.close();
        try {
            if (old) {
                const pass = await showCustomPrompt(deviceMode ? 'Change device unlock' : 'Turn off screen lock',
                    'Enter your current screen lock passphrase.', '', {password:true});
                if (pass === null) return;
                if (!await verifyScreenPass(pass,old)) return showToast('Incorrect passphrase. Settings unchanged.', 'error');
            }
            let next = null;
            if (!old) {
                const pass = await showCustomPrompt('Set screen lock','Use at least 12 characters. This lock applies to all QuickPad pages in this browser. There is no passphrase reset.', '', {password:true});
                if (pass === null) return;
                if (pass.trim().length < 12) return showToast('Use at least 12 characters.', 'warning');
                const again = await showCustomPrompt('Confirm screen lock','Repeat the passphrase. Keep a separate encrypted backup.', '', {password:true});
                if (again !== pass) return showToast('Passphrases did not match. Lock is off.', 'warning');
                next = {minutes,proof:await QP.sealPass(proofText,pass)};
                if (!await verifyScreenPass(pass,next)) throw new Error();
            } else if (deviceMode) {
                next = {...old};
                if (old.device) delete next.device;
                else {
                    if (cover.open || old !== lockConfig) return;
                    const made = await navigator.credentials.create({publicKey:{
                        challenge:crypto.getRandomValues(new Uint8Array(32)),rp:{name:'QuickPad'},
                        user:{id:crypto.getRandomValues(new Uint8Array(32)),name:'QuickPad screen lock',displayName:'QuickPad screen lock'},
                        pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],
                        authenticatorSelection:{authenticatorAttachment:'platform',userVerification:'required',residentKey:'preferred'},
                        extensions:{prf:{}},timeout:60000
                    }});
                    if (!made?.getClientExtensionResults().prf?.enabled) throw new Error();
                    const device = {id:arrayBufferToBase64(made.rawId),salt:arrayBufferToBase64(crypto.getRandomValues(new Uint8Array(32)).buffer)};
                    device.proof = QP.sealFast(proofText,await deviceSecret(device),'screen-device');
                    if (!device.proof) throw new Error();
                    next.device = device;
                }
            }
            if (cover.open || old !== lockConfig || !saveLockConfig(next)) throw new Error();
            openPrivacyCenter();
        } catch { showToast('Could not change the lock. Check browser storage and device compatibility.', 'error',7000); }
    }
    securityEl('center-setup').onclick = () => configureScreen(false);
    securityEl('center-device').onclick = () => configureScreen(true);
    if (window.isSecureContext && window.PublicKeyCredential && !/^[0-9.]+$/.test(location.hostname)) {
        PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.().then(ok => {
            canUseDevice = ok;
            if (center.open) renderScreenControls();
        }).catch(()=>{});
    }
    function renderScreenControls() {
        const enabled = !!lockConfig;
        securityEl('center-setup').textContent = enabled ? 'Turn off screen lock' : 'Set passphrase';
        securityEl('center-lock').hidden = !enabled;
        securityEl('center-timeout').value = String(lockConfig?.minutes || 5);
        securityEl('center-device').hidden = !(enabled && (canUseDevice || lockConfig.device));
        securityEl('center-device').textContent = lockConfig?.device ? 'Remove device unlock' : 'Enable device unlock';
        securityEl('center-device-hint').hidden = securityEl('center-device').hidden;
    }
    // Versions are deliberate, separately passphrase-sealed backups in IndexedDB.
    function nextVersions(existing, item) {
        return [item, ...existing.filter(v => v.id !== item.id)].slice(0, 5);
    }
    async function changeVersions(token, change) {
        if (!canRestoreBackup(token) || !token || location.protocol === 'file:') throw new Error();
        const db = await openLocalVaultDb();
        try {
            await new Promise((resolve,reject) => {
                if (!canRestoreBackup(token)) return reject(new Error());
                const tx = db.transaction(LOCAL_VAULT_STORE,'readwrite');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error || new Error());
                const store = tx.objectStore(LOCAL_VAULT_STORE);
                const key = 'versions_' + token;
                const req = store.get(key);
                req.onsuccess = () => {
                    if (!canRestoreBackup(token)) return tx.abort();
                    const items = change(req.result || []);
                    if (items.length) store.put(items,key);
                    else store.delete(key);
                };
            });
        } finally { db.close(); }
    }
    function privacyRow(parent, label, actions) {
        const row = document.createElement('div');
        row.className = 'security-row';
        const name = document.createElement('span');
        name.textContent = label;
        row.append(name);
        for (const [title, action] of actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = title;
            button.onclick = action;
            row.append(button);
        }
        parent.append(row);
    }
    async function renderVersions(token) {
        const list = securityEl('center-versions');
        list.replaceChildren();
        try {
            const versions = await vaultGet('versions_' + token) || [];
            if (!center.open || !canRestoreBackup(token)) return;
            list.replaceChildren();
            for (const version of versions) {
                privacyRow(list, new Date(version.time).toLocaleString(), [
                    ['Restore copies', () => {
                        center.close();
                        restoreQuickPadBackup(version.backup,'Saved version',token,true);
                    }],
                    ['Delete', async () => {
                        center.close();
                        if (!await showCustomConfirm('Delete this saved version?', 'This removes only this local snapshot and cannot be undone.')) return;
                        try {
                            await changeVersions(token, items=>items.filter(item=>item.id !== version.id));
                            openPrivacyCenter();
                        } catch { showToast('Could not delete version.', 'error'); }
                    }]
                ]);
            }
            if (!versions.length) list.textContent = 'No saved versions yet.';
        } catch { list.textContent = 'Version storage is unavailable in this browser.'; }
    }
    function renderLinkControls() {
        const list = securityEl('center-links');
        list.replaceChildren();
        const relay = !isPrivateWorkspace() && !!liveDocId;
        securityEl('center-links-info').textContent = relay
            ? 'These are the view links known to this browser. Revoking a view link does not affect edit links or copies.'
            : 'This workspace has no synced view links.';
        if (!relay) return;
        const links = Object.entries(noteViews);
        const add = (tid, title, expiresAt, key) => {
            const expiry = expiresAt ? (expiresAt <= Date.now() ? 'Expired' : 'Expires ' + new Date(expiresAt).toLocaleString()) : 'No expiry';
            privacyRow(list, title + ' · ' + expiry, [[tid ? 'Revoke' : 'Rotate key', async () => {
                center.close();
                if (!await showCustomConfirm('Invalidate the old view link?', title + ' will no longer be available through this link.')) return;
                if (!db || !navigator.onLine || cover.open || !canRestoreBackup(currentToken) || (tid ? noteViews[tid]?.key : viewKey) !== key)
                    return showToast('Check your connection and reopen the dashboard before retrying.', 'warning');
                const ok = tid ? await removeNoteViewLink(tid) : await revokeWorkspaceViewLink();
                if (!ok) showToast('Could not confirm revocation. Reconnect and try again.', 'error');
            }]]);
        };
        if (viewKey) add(null,'Workspace view key',viewExpiresAt,viewKey);
        for (const [id,info] of links) if (info?.key) add(id,noteDisplayTitle(tabsData[id]),info.expiresAt,info.key);
        if (!viewKey && !links.length) list.textContent = 'No known links.';
    }
    function openPrivacyCenter() {
        if (!currentToken || !canRestoreBackup(currentToken) || cover.open) {
            if (!cover.open) showToast('Privacy settings are available in editable workspaces.', 'info');
            return;
        }
        closeAllDropdowns();
        closeNoteMetaPopover();
        renderScreenControls();
        const count = Object.values(tabsData).filter(t => t.is_secret).length;
        securityEl('center-mode').textContent = isPrivateWorkspace() ? 'Private on this device' : liveDocId ? 'Encrypted sync enabled' : 'Local recovery only';
        securityEl('center-status').textContent = (isPrivateWorkspace() ? 'Notes stay in this browser. Clearing site data removes local copies.' :
            liveDocId ? 'The relay receives encrypted notes and collaboration metadata including device IDs and timestamps.' : 'Cloud sync is unavailable.') +
            ' Password-protected notes: ' + count + '. ' + (hudSaveText?.textContent || '');
        const last = Number(safeStorageGet('quickpad_backup_' + currentToken));
        const days = Math.floor((Date.now() - last)/86400000);
        securityEl('center-reminder').textContent = !last ? 'No encrypted backup download recorded here. Keep a separate copy.' :
            'Last backup download requested ' + new Date(last).toLocaleDateString() + (days >= 7 ? '. Time for a fresh copy.' : '. Check your file before relying on it.');
        securityEl('center-version').disabled = location.protocol === 'file:' || !!countdownInterval || !!timerMinutes;
        securityEl('center-message').textContent = '';
        renderLinkControls();
        if (!center.open) center.showModal();
        renderVersions(currentToken);
    }
    securityEl('center-close').onclick = () => center.close();
    securityEl('library-shield').onclick = securityEl('security-center-btn').onclick = openPrivacyCenter;
    securityEl('center-inspect').onclick = () => { center.close(); openPrivacyInspector(); };
    securityEl('center-version').onclick = () => { center.close(); downloadWorkspaceBackup(true,true); };
    securityEl('center-backup').onclick = () => { center.close(); downloadWorkspaceBackup(true); };
    securityEl('center-verify').onclick = () => securityEl('center-file').click();
    securityEl('center-file').onchange = async event => {
        const file = event.target.files[0];
        event.target.value = '';
        if (!file) return;
        center.close();
        const token = currentToken;
        try {
            if (file.size > BACKUP_FILE_LIMIT) throw new Error();
            const data = JSON.parse(await file.text());
            if (!looksLikeQuickPadBackup(data) || !data.encrypted || !canRestoreBackup(token)) throw new Error();
            await restoreQuickPadBackup(data,file.name,token,false,true);
        } catch { showToast('Select an encrypted QuickPad backup up to 5 MB.', 'warning'); }
    };
    center.addEventListener('close', () => {
        if (!center.open) {
            securityEl('center-links').replaceChildren();
            securityEl('center-versions').replaceChildren();
        }
    });

    // Start QuickPad Engine
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
