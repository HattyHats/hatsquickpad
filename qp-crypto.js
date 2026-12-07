/*
 * QuickPad authenticated envelope (QPV3)
 * ------------------------------------------------------------------
 * Replaces the legacy `CryptoJS.AES.encrypt(text, passphrase)` format, which
 * used OpenSSL's EVP_BytesToKey(MD5, 1 iteration) and had no integrity tag.
 *
 * Two envelopes, same body, different key derivation:
 *
 *   QPV3S:<salt>:<iv>:<ciphertext>:<tag>          (SHA-512 key schedule)
 *   QPV3P:<iterations>:<salt>:<iv>:<ciphertext>:<tag>   (PBKDF2-SHA256)
 *
 * `S` is only used when the secret is already high entropy (the workspace key
 * derived from the URL fragment, a 32-char random burn key, a random DM key).
 * `P` is used for anything a human typed: share passcodes, secret-tab
 * passphrases, steganography passphrases. It uses native WebCrypto PBKDF2 at
 * 600,000 iterations and falls back to CryptoJS PBKDF2 only where WebCrypto is
 * unavailable (e.g. file://), recording the real iteration count in the
 * envelope so decryption always matches.
 *
 * Body: encrypt-then-MAC, AES-256-CBC + HMAC-SHA256 with independent keys
 * derived from 64 bytes of key material. Legacy U2FsdGVkX1 payloads are still
 * readable through the helpers in app.js.
 */
(function (root, factory) {
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (typeof window !== 'undefined') window.QPCrypto = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var PREFIX_S = 'QPV3S:';
    var PREFIX_P = 'QPV3P:';
    var WEB_ITERATIONS = 600000;
    var FALLBACK_ITERATIONS = 150000;
    var MIN_ITERATIONS = 50000;
    var MAX_ITERATIONS = 2000000;

    var keyCache = new Map();
    var CACHE_LIMIT = 24;

    function CJ() {
        var c = (root && root.CryptoJS) || (typeof CryptoJS !== 'undefined' ? CryptoJS : null);
        if (!c) throw new Error('CryptoJS unavailable');
        return c;
    }

    function toB64(wordArray) {
        return CJ().enc.Base64.stringify(wordArray);
    }

    function fromB64(str) {
        return CJ().enc.Base64.parse(str || '');
    }

    function bytesToWordArray(bytes) {
        var C = CJ();
        var words = [];
        for (var i = 0; i < bytes.length; i++) {
            words[i >>> 2] |= bytes[i] << (24 - (i % 4) * 8);
        }
        return C.lib.WordArray.create(words, bytes.length);
    }

    function b64ToBytes(b64) {
        var wa = fromB64(b64);
        var out = new Uint8Array(wa.sigBytes);
        var words = wa.words;
        for (var i = 0; i < wa.sigBytes; i++) {
            out[i] = (words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
        }
        return out;
    }

    // Split 64 bytes of key material into independent encryption/MAC keys.
    function splitKeys(material) {
        var C = CJ();
        var words = material.words;
        if (!words || material.sigBytes < 64) throw new Error('insufficient key material');
        return {
            enc: C.lib.WordArray.create(words.slice(0, 8), 32),
            mac: C.lib.WordArray.create(words.slice(8, 16), 32)
        };
    }

    function constantTimeEqual(a, b) {
        if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
        var diff = 0;
        for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
        return diff === 0;
    }

    // Stable, non-secret salt for a given scope (workspace, tab family, ...).
    function stableSalt(scope) {
        var C = CJ();
        return toB64(C.SHA256('quickpad-qpsec3-salt|' + String(scope || 'default')));
    }

    // Fresh random salt for one-shot passphrase envelopes (carried in the header).
    function newSalt() {
        return toB64(CJ().lib.WordArray.random(16));
    }

    function clearCache() {
        keyCache.clear();
    }

    function rememberKey(cacheKey, keys) {
        if (keyCache.size >= CACHE_LIMIT) {
            var oldest = keyCache.keys().next().value;
            if (oldest !== undefined) keyCache.delete(oldest);
        }
        keyCache.set(cacheKey, keys);
    }

    function fastKeys(secret, saltB64) {
        var ck = 's|' + saltB64 + '|' + secret;
        var hit = keyCache.get(ck);
        if (hit) return hit;
        var C = CJ();
        var material = C.SHA512('qpsec3-s-v1|' + secret + '|' + saltB64);
        var keys = splitKeys(material);
        rememberKey(ck, keys);
        return keys;
    }

    function hasWebCrypto() {
        try {
            return !!(root && root.crypto && root.crypto.subtle && root.TextEncoder);
        } catch (e) {
            return false;
        }
    }

    async function passKeys(secret, saltB64, iterations) {
        var iters = iterations || (hasWebCrypto() ? WEB_ITERATIONS : FALLBACK_ITERATIONS);
        var ck = 'p|' + iters + '|' + saltB64 + '|' + secret;
        var hit = keyCache.get(ck);
        if (hit) return hit;

        var material = null;
        if (hasWebCrypto()) {
            try {
                var enc = new root.TextEncoder();
                var km = await root.crypto.subtle.importKey(
                    'raw', enc.encode(String(secret)), 'PBKDF2', false, ['deriveBits']
                );
                var bits = await root.crypto.subtle.deriveBits(
                    { name: 'PBKDF2', salt: b64ToBytes(saltB64), iterations: iters, hash: 'SHA-256' },
                    km,
                    512
                );
                material = bytesToWordArray(new Uint8Array(bits));
            } catch (e) {
                material = null;
            }
        }
        if (!material) {
            // file:// or a browser without WebCrypto. Recorded in the envelope,
            // so a note written here still opens on any other device.
            var C = CJ();
            material = C.PBKDF2(String(secret), fromB64(saltB64), {
                keySize: 16,
                iterations: iters,
                hasher: C.algo.SHA256
            });
        }

        var keys = splitKeys(material);
        rememberKey(ck, keys);
        return keys;
    }

    function buildBody(plaintext, keys) {
        var C = CJ();
        var iv = C.lib.WordArray.random(16);
        var ct = C.AES.encrypt(C.enc.Utf8.parse(String(plaintext == null ? '' : plaintext)), keys.enc, {
            iv: iv,
            mode: C.mode.CBC,
            padding: C.pad.Pkcs7
        }).ciphertext;
        return { ivB64: toB64(iv), ctB64: toB64(ct) };
    }

    function sealBody(header, body, keys) {
        var C = CJ();
        var tag = C.HmacSHA256(header + ':' + body.ctB64, keys.mac);
        return header + ':' + body.ctB64 + ':' + toB64(tag);
    }

    function parseEnvelope(envelope) {
        if (typeof envelope !== 'string') return null;
        if (envelope.indexOf(PREFIX_S) === 0) {
            var s = envelope.slice(PREFIX_S.length).split(':');
            if (s.length !== 4) return null;
            return { mode: 's', salt: s[0], iv: s[1], ct: s[2], tag: s[3], header: PREFIX_S + s[0] + ':' + s[1] };
        }
        if (envelope.indexOf(PREFIX_P) === 0) {
            var p = envelope.slice(PREFIX_P.length).split(':');
            if (p.length !== 5) return null;
            if (!/^\d+$/.test(p[0])) return null;
            var iters = parseInt(p[0], 10);
            if (!isFinite(iters) || iters < MIN_ITERATIONS || iters > MAX_ITERATIONS) return null;
            return {
                mode: 'p', iterations: iters, salt: p[1], iv: p[2], ct: p[3], tag: p[4],
                header: PREFIX_P + p[0] + ':' + p[1] + ':' + p[2]
            };
        }
        return null;
    }

    function openBody(parsed, keys) {
        var C = CJ();
        var expected = C.HmacSHA256(parsed.header + ':' + parsed.ct, keys.mac);
        if (!constantTimeEqual(toB64(expected), parsed.tag)) return null;
        try {
            var dec = C.AES.decrypt(
                { ciphertext: fromB64(parsed.ct) },
                keys.enc,
                { iv: fromB64(parsed.iv), mode: C.mode.CBC, padding: C.pad.Pkcs7 }
            );
            var text = dec.toString(C.enc.Utf8);
            // A verified MAC plus invalid UTF-8 means the payload was tampered
            // with in a way only CBC padding could explain; treat as failure.
            if (dec.sigBytes > 0 && !text) return null;
            return text;
        } catch (e) {
            return null;
        }
    }

    function isEnvelope(value) {
        return typeof value === 'string' &&
            (value.indexOf(PREFIX_S) === 0 || value.indexOf(PREFIX_P) === 0);
    }

    function isPassphraseEnvelope(value) {
        return typeof value === 'string' && value.indexOf(PREFIX_P) === 0;
    }

    /* ---- compatibility policy (shared with app.js and tools/compat-test.mjs) ----
     *
     * A prefix alone is not proof of a sealed payload: a note may legitimately
     * start with "QPV3S:", "QPV3P:" or "U2FsdGVkX1". Only complete envelopes
     * are treated as ciphertext, so plaintext is never opened or re-sealed by
     * mistake. */

    var B64_PAYLOAD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
    var TAB_NAME_PREFIX = 'QPN3:';

    function isB64Part(part, minLen) {
        return typeof part === 'string' && part.length >= minLen && part.length % 4 === 0 && B64_PAYLOAD_RE.test(part);
    }

    function isEnvelopeShape(value) {
        var parsed = parseEnvelope(value);
        if (!parsed) return false;
        return isB64Part(parsed.salt, 16) && isB64Part(parsed.iv, 24) &&
            isB64Part(parsed.ct, 24) && isB64Part(parsed.tag, 44);
    }

    // Legacy CryptoJS `U2FsdGVkX1` (OpenSSL salted) blobs: base64 padding is
    // computed over the whole string, so alignment is relative to it, not to the
    // remainder after the 10-char prefix.
    function isLegacyCiphertext(value) {
        if (typeof value !== 'string' || value.indexOf('U2FsdGVkX1') !== 0) return false;
        var rest = value.slice(10);
        return value.length % 4 === 0 && rest.length >= 24 && B64_PAYLOAD_RE.test(rest);
    }

    function isSealedValue(value) {
        return isEnvelopeShape(value) || isLegacyCiphertext(value);
    }

    // Save-path policy: a tab body that is still a complete sealed payload must
    // be left untouched in the cloud instead of being re-sealed (double-wrapped).
    function shouldSkipUnreadableTab(value) {
        return isSealedValue(value);
    }

    // Executable save-card decision: either return the original text, or signal
    // skip and clear the tab's dirty flag. The app calls this instead of keeping
    // the guard branch as untestable inline control flow.
    function decideTabSave(content, dirtyTabIds, tabId) {
        if (!shouldSkipUnreadableTab(content)) return { skip: false, content: content };
        if (dirtyTabIds && typeof dirtyTabIds.delete === 'function') dirtyTabIds.delete(tabId);
        return { skip: true, content: null };
    }

    // Secret-tab body rules. A prefix alone is not enough: QPSEC1/QPSEC2 must
    // wrap a well-formed envelope or a legacy blobs, so plaintext that merely
    // starts with the marker is not hidden behind a password prompt.
    function isSecretPayload(value, secretPrefix, v2Prefix) {
        if (typeof value !== 'string') return false;
        var rest = null;
        if (value.indexOf(v2Prefix) === 0) rest = value.slice(v2Prefix.length);
        else if (value.indexOf(secretPrefix) === 0) rest = value.slice(secretPrefix.length);
        if (rest !== null) return isEnvelopeShape(rest) || isLegacyCiphertext(rest);
        return isLegacyCiphertext(value);
    }

    // Peel nested layers written by older clients. openLayer receives the
    // current value and returns the next string, null when the value is a layer
    // that cannot be opened, or undefined when it is no longer a layer.
    function unwrapLayers(value, openLayer, maxDepth) {
        if (typeof value !== 'string' || typeof openLayer !== 'function') return null;
        var limit = (typeof maxDepth === 'number' && maxDepth > 0) ? maxDepth : 4;
        var current = value;
        for (var i = 0; i < limit; i++) {
            var next = openLayer(current);
            if (next === undefined) return isSealedValue(current) ? null : current;
            if (next === null || typeof next !== 'string') return null;
            current = next;
        }
        return isSealedValue(current) ? null : current;
    }

    function decryptLegacyLayer(value, secret) {
        try {
            var C = CJ();
            var dec = C.AES.decrypt(value, secret);
            if (dec.sigBytes < 0) return null;
            if (dec.sigBytes === 0) {
                var parsed = C.format.OpenSSL.parse(value);
                return (parsed && parsed.ciphertext && parsed.ciphertext.sigBytes === 16) ? '' : null;
            }
            var text = dec.toString(C.enc.Utf8);
            return text ? text : null;
        } catch (e) { return null; }
    }

    // One owner for the QPV3S-or-legacy single-layer decision.
    function openSingleSealed(value, secret, scope) {
        if (!secret) return null;
        if (isEnvelopeShape(value)) return openFast(value, secret, scope);
        if (isLegacyCiphertext(value)) return decryptLegacyLayer(value, secret);
        return null;
    }

    // Shared opener factories. app.js and tools/compat-test.mjs both use these,
    // so the fixture suite exercises production key/scope/legacy decisions.
    function makeWorkspaceOpener(secret, scope) {
        return function (current) {
            var opened = openSingleSealed(current, secret, scope);
            if (opened !== null) return opened;
            return isSealedValue(current) ? null : undefined;
        };
    }

    function openWorkspaceLayers(value, secret, scope, maxDepth) {
        if (!secret) return null;
        return unwrapLayers(value, makeWorkspaceOpener(secret, scope), maxDepth);
    }

    // Secret tabs: QPSEC2 wraps a QPV3P envelope; older clients can wrap that in
    // legacy AES(pass). Returns the unwrapped text plus cache/warm state.
    function openSecretLayers(value, pass, secretPrefix, v2Prefix, maxDepth) {
        var state = { sawAuthenticated: false, needKeyEnvelope: null };
        if (!pass) return { opened: null, sawAuthenticated: false, needKeyEnvelope: null };
        var opener = function (current) {
            if (typeof current === 'string' && current.indexOf(v2Prefix) === 0) {
                var envelope = current.slice(v2Prefix.length);
                if (!isEnvelopeShape(envelope)) return undefined;
                var res = openPassCached(envelope, pass);
                if (!res.ok) {
                    if (res.needKey) state.needKeyEnvelope = envelope;
                    return null;
                }
                state.sawAuthenticated = true;
                return res.text;
            }
            if (isLegacyCiphertext(current)) return decryptLegacyLayer(current, pass);
            return undefined;
        };
        return {
            opened: unwrapLayers(value, opener, maxDepth),
            sawAuthenticated: state.sawAuthenticated,
            needKeyEnvelope: state.needKeyEnvelope
        };
    }

    // Single sealed value (burn notes, share links): no nesting expected.
    function openSealedValue(value, secret, scope) {
        return openSingleSealed(value, secret, scope);
    }

    // Tab names are sealed QPV3S bodies behind a QPN3 label.
    function sealTabName(name, secret, scope) {
        if (!secret) throw new Error('missing secret');
        return TAB_NAME_PREFIX + sealFast(String(name), secret, scope);
    }

    function openTabName(value, secret, scope) {
        if (typeof value !== 'string' || value.indexOf(TAB_NAME_PREFIX) !== 0) return null;
        var body = value.slice(TAB_NAME_PREFIX.length);
        if (!isEnvelopeShape(body) || !secret) return null;
        return openFast(body, secret, scope);
    }

    /* ---- high-entropy secret (workspace key, random burn/DM key) ---- */

    function sealFast(plaintext, secret, scope) {
        if (!secret) throw new Error('missing secret');
        var salt = stableSalt(scope);
        var keys = fastKeys(secret, salt);
        var header = PREFIX_S + salt + ':';
        var body = buildBody(plaintext, keys);
        return sealBody(header + body.ivB64, body, keys);
    }

    function openFast(envelope, secret, scope) {
        if (!secret) return null;
        var parsed = parseEnvelope(envelope);
        if (!parsed || parsed.mode !== 's') return null;
        var salt = scope !== undefined ? stableSalt(scope) : parsed.salt;
        if (salt !== parsed.salt) return null;
        return openBody(parsed, fastKeys(secret, salt));
    }

    /* ---- human passphrase ---- */

    async function sealPass(plaintext, passphrase, saltB64) {
        if (!passphrase) throw new Error('missing passphrase');
        var salt = saltB64 || toB64(CJ().lib.WordArray.random(16));
        var iters = hasWebCrypto() ? WEB_ITERATIONS : FALLBACK_ITERATIONS;
        var keys = await passKeys(passphrase, salt, iters);
        var header = PREFIX_P + iters + ':' + salt + ':';
        var body = buildBody(plaintext, keys);
        return sealBody(header + body.ivB64, body, keys);
    }

    async function openPass(envelope, passphrase) {
        if (!passphrase) return null;
        var parsed = parseEnvelope(envelope);
        if (!parsed || parsed.mode !== 'p') return null;
        var keys = await passKeys(passphrase, parsed.salt, parsed.iterations);
        return openBody(parsed, keys);
    }

    // Pre-derive and cache the keys for a passphrase so later saves can be synchronous.
    async function warmPass(passphrase, saltB64, iterations) {
        if (!passphrase) return false;
        var salt = saltB64 || stableSalt('passphrase');
        await passKeys(passphrase, salt, iterations || (hasWebCrypto() ? WEB_ITERATIONS : FALLBACK_ITERATIONS));
        return true;
    }

    // Synchronous open using cached passphrase keys. { ok, text, needKey }.
    function openPassCached(envelope, passphrase) {
        var parsed = parseEnvelope(envelope);
        if (!parsed || parsed.mode !== 'p') return { ok: false, text: '', needKey: false };
        if (!passphrase) return { ok: false, text: '', needKey: true };
        var keys = keyCache.get('p|' + parsed.iterations + '|' + parsed.salt + '|' + passphrase);
        if (!keys) return { ok: false, text: '', needKey: true };
        var text = openBody(parsed, keys);
        return { ok: text !== null, text: text || '', needKey: false };
    }

    // Synchronous seal using cached passphrase keys (secret-tab saves).
    function sealPassCached(plaintext, passphrase, saltB64) {
        var salt = saltB64 || stableSalt('passphrase');
        var preferred = hasWebCrypto() ? WEB_ITERATIONS : FALLBACK_ITERATIONS;
        var iters = preferred;
        var keys = keyCache.get('p|' + iters + '|' + salt + '|' + passphrase);
        if (!keys) {
            // The envelope may have been opened through the other backend; the
            // header must state the iteration count that actually produced this key.
            iters = preferred === WEB_ITERATIONS ? FALLBACK_ITERATIONS : WEB_ITERATIONS;
            keys = keyCache.get('p|' + iters + '|' + salt + '|' + passphrase);
        }
        if (!keys) return null;
        var header = PREFIX_P + iters + ':' + salt + ':';
        var body = buildBody(plaintext, keys);
        return sealBody(header + body.ivB64, body, keys);
    }

    return {
        isEnvelope: isEnvelope,
        isPassphraseEnvelope: isPassphraseEnvelope,
        isEnvelopeShape: isEnvelopeShape,
        isLegacyCiphertext: isLegacyCiphertext,
        isSealedValue: isSealedValue,
        shouldSkipUnreadableTab: shouldSkipUnreadableTab,
        decideTabSave: decideTabSave,
        isSecretPayload: isSecretPayload,
        openWorkspaceLayers: openWorkspaceLayers,
        openSecretLayers: openSecretLayers,
        openSealedValue: openSealedValue,
        sealTabName: sealTabName,
        openTabName: openTabName,
        stableSalt: stableSalt,
        newSalt: newSalt,
        sealFast: sealFast,
        openFast: openFast,
        sealPass: sealPass,
        openPass: openPass,
        warmPass: warmPass,
        openPassCached: openPassCached,
        sealPassCached: sealPassCached,
        clearCache: clearCache
    };
});
