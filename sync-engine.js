/* QuickPad sync engine.
 *
 * Pure helpers shared by app.js and the Node tests:
 *   - note body merge (three-way, duplicate-safe);
 *   - save status rules (local recovery vs confirmed cloud sync);
 *   - view link expiry, countdown, word count and Markdown outline parsing.
 *
 * Loaded before app.js and pinned with SHA-384 in boot-vendor.js.
 */
(function (global) {
    'use strict';

    function contentFingerprint(text) {
        const str = text || '';
        let hash = 0x811c9dc5;
        for (let i = 0; i < str.length; i++) {
            hash ^= str.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        return str.length.toString(36) + ':' + (hash >>> 0).toString(36);
    }

    // True when a cloud body is an echo of an older save from this device.
    // Such a body must never replace newer local text or revive deleted text.
    function isStaleSelfEchoBody(content, localContent, isSelfWriterFlag, isInitialLoadFlag, sentKeys) {
        return !!isSelfWriterFlag && !isInitialLoadFlag && content !== localContent &&
            Array.isArray(sentKeys) && sentKeys.includes(contentFingerprint(content));
    }

    // True when a snapshot carries an unacknowledged body from this device and
    // must not be merged yet. Normal notes and unlocked secret notes have a
    // readable body; a locked secret note has none and keeps its lock path.
    function shouldDelayPendingBody(options) {
        const bodyReadable = !options.isSecret || !!options.hasSecretPass;
        return bodyReadable && !!options.hasPendingWrites && !!options.isSelfWriter &&
            !options.isInitialLoad && options.content !== options.localContent;
    }

    function computeChange(oldStr, newStr) {
        if (oldStr === newStr) return null;
        let p = 0;
        const minLen = Math.min(oldStr.length, newStr.length);
        while (p < minLen && oldStr.charCodeAt(p) === newStr.charCodeAt(p)) {
            p++;
        }
        let sOld = oldStr.length;
        let sNew = newStr.length;
        while (sOld > p && sNew > p && oldStr.charCodeAt(sOld - 1) === newStr.charCodeAt(sNew - 1)) {
            sOld--;
            sNew--;
        }
        return {
            start: p,
            delCount: sOld - p,
            insertedText: newStr.substring(p, sNew)
        };
    }

    function commonPrefixLength(a, b) {
        const limit = Math.min(a.length, b.length);
        let i = 0;
        while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
        return i;
    }

    // A stored base is usable when it shares an edge with at least one side.
    // A wholly unrelated value (a reused tab id or a stale map) must not become
    // the base: it would paste both whole texts together.
    function isUsableMergeBase(base, local, remote) {
        if (!base) return true;
        return commonPrefixLength(base, local) > 0 || local.includes(base) ||
            commonPrefixLength(base, remote) > 0 || remote.includes(base);
    }

    // Three-way merge for one note body. Each remote change is added once at
    // the base position translated into the local text. The function never
    // concatenates two whole documents; the caller remembers each
    // (base, remote) pair so the same snapshot cannot be applied twice.
    function mergeLineEdits(base, local, remote) {
        const baseLines = base.replace(/\r\n/g, '\n').split('\n');
        const localLines = local.replace(/\r\n/g, '\n').split('\n');
        const remoteLines = remote.replace(/\r\n/g, '\n').split('\n');
        if (baseLines.length < 2 || baseLines.length !== localLines.length || baseLines.length !== remoteLines.length) return null;
        const merged = [];
        let changed = false;
        for (let i = 0; i < baseLines.length; i++) {
            if (localLines[i] === remoteLines[i]) {
                merged.push(localLines[i]);
            } else if (localLines[i] === baseLines[i]) {
                merged.push(remoteLines[i]);
                changed = true;
            } else if (remoteLines[i] === baseLines[i]) {
                merged.push(localLines[i]);
                changed = true;
            } else {
                return null;
            }
        }
        return changed ? merged.join('\n') : null;
    }

    // Two insertions that share this many leading characters are treated as
    // two copies of the same phrase, not as two separate edits.
    const NEAR_DUPLICATE_PREFIX = 12;

    // A cloud body can be an old copy of this note with one word changed or a
    // short old tail. The local note is longer. Merging that body pasted the
    // old words into the sentence again. This is true only when both copies
    // agree except for a small middle part, so real edits stay separate.
    // True when a remote insertion is mostly text the local note already
    // holds. Adding it would copy the same passage again.
    function insertionAlreadyInLocal(ins, local) {
        if (!ins || !local || ins.length < 12) return false;
        if (local.includes(ins)) return true;
        const anchor = ins.slice(0, 8);
        let from = 0;
        let tries = 0;
        while (from <= local.length - anchor.length && tries++ < 32) {
            const q = local.indexOf(anchor, from);
            if (q < 0) return false;
            let matched = anchor.length;
            while (matched < ins.length && q + matched < local.length &&
                local.charAt(q + matched) === ins.charAt(matched)) matched++;
            if (matched >= Math.min(ins.length, 16) && matched >= ins.length * 0.75) return true;
            from = q + 1;
        }
        return false;
    }

    // A cloud body can be an old copy of this note with one word changed or a
    // short old tail, while the local note goes on. Merging that body pasted
    // the old words into the sentence again. Only the remote side needs a
    // small changed part; the local text can have any amount of new text.
    function isNearSameNoteCopy(remote, local) {
        if (!remote || !local || local.length < remote.length || local.length < 24) return false;
        const prefix = commonPrefixLength(remote, local);
        // The old body ends with a short changed tail, and the local text goes on.
        if (prefix >= remote.length - 12) return true;
        let suffix = 0;
        const maxSuffix = Math.min(remote.length - prefix, local.length - prefix);
        while (suffix < maxSuffix &&
            remote.charAt(remote.length - 1 - suffix) === local.charAt(local.length - 1 - suffix)) suffix++;
        // The remote differs from the local text only in a small middle part.
        return remote.length - prefix - suffix <= 32;
    }

    // True when the base can become the remote body by deleting one span and
    // nothing else. That is a real collaborator deletion, not an old copy
    // with changed words, so the deletion must still apply.
    function isDeletedCopyOfBase(base, remote) {
        if (!base || !remote || base.length <= remote.length) return false;
        const prefix = commonPrefixLength(base, remote);
        let suffix = 0;
        const maxSuffix = Math.min(base.length - prefix, remote.length - prefix);
        while (suffix < maxSuffix &&
            base.charAt(base.length - 1 - suffix) === remote.charAt(remote.length - 1 - suffix)) suffix++;
        return prefix + suffix === remote.length;
    }

    function mergeConcurrentEdits(base, local, remote, localCursor = 0) {
        base = base || '';
        local = local || '';
        remote = remote || '';
        localCursor = typeof localCursor === 'number' ? localCursor : 0;
        const done = (text, cursor = localCursor) => ({
            text,
            cursor: Math.max(0, Math.min(cursor, text.length))
        });

        if (base === local) return done(remote);
        if (base === remote) return done(local);
        if (local === remote) return done(local);

        // A cloud body that is the beginning of the local text, or nearly the
        // beginning, is an older copy of this note. It holds nothing the local
        // text lacks, so merging it can only paste an old fragment again. A
        // real collaborator deletion removes one span from the base; that must
        // still apply. Exception: when the base shows the remote deleted its
        // own tail, apply that deletion too.
        // A clean local text (local equals the base) must still accept a
        // remote rewrite, so the guard needs a local change.
        const staleLocalPrefix = remote && local.length >= remote.length && local !== base &&
            (local.startsWith(remote) ||
                (isNearSameNoteCopy(remote, local) && !isDeletedCopyOfBase(base, remote)));
        if (staleLocalPrefix &&
            !(base && base.length > remote.length && base.startsWith(remote))) return done(local);

        // With no shared base, one side may already hold the other. Take the
        // superset. With a base, the three-way merge below is authoritative:
        // a local deletion can leave text that still appears in the remote
        // copy, and taking the remote would revive it.
        if (!base) {
            if (local.includes(remote)) return done(local);
            if (remote.includes(local)) return done(remote);
        }

        // If both texts keep the same line count, merge whole unchanged lines.
        // This covers two people editing different lines without turning the
        // whole note into one overlapping replacement.
        const lineMerged = mergeLineEdits(base, local, remote);
        if (lineMerged !== null) return done(lineMerged);

        const cLocal = computeChange(base, local);
        const cRemote = computeChange(base, remote);
        if (!cLocal) return done(remote);
        if (!cRemote) return done(local);

        const ins = cRemote.insertedText;
        const removed = base.substr(cRemote.start, cRemote.delCount);

        // Remote change is an insertion only. Find its place in the local text
        // and add it once, even when the local edit covers the insertion point.
        if (cRemote.delCount === 0) {
            if (!ins) return done(local);
            let p;
            if (cLocal.delCount === 0) {
                if (cLocal.start === cRemote.start) {
                    if (cLocal.insertedText === ins) return done(local);
                    if (cLocal.insertedText.includes(ins)) return done(local);
                    if (ins.includes(cLocal.insertedText)) return done(remote);
                    // The local text already starts with the same words. A
                    // stale copy of this note must not paste them a second time.
                    if (commonPrefixLength(ins, local.slice(cLocal.start)) >= NEAR_DUPLICATE_PREFIX) return done(local);
                    const first = cLocal.insertedText <= ins ? cLocal.insertedText : ins;
                    const second = cLocal.insertedText <= ins ? ins : cLocal.insertedText;
                    // Both users typed the same separator before their words. The
                    // common prefix took that separator, so put one back between
                    // the two insertions.
                    const separator = (
                        (cLocal.start > 0 && /\s/.test(base.charAt(cLocal.start - 1)) && !/\s$/.test(first) && !/^\s/.test(second)) ||
                        (cLocal.start === 0 && /[A-Za-z0-9]$/.test(first) && /^[A-Za-z0-9]/.test(second))
                    ) ? ' ' : '';
                    const merged = base.slice(0, cLocal.start) + first + separator + second + base.slice(cLocal.start);
                    const cursor = localCursor + (first === cLocal.insertedText ? 0 : first.length + separator.length);
                    return done(merged, cursor);
                }
                p = cLocal.start < cRemote.start
                    ? cRemote.start + cLocal.insertedText.length
                    : cRemote.start;
            } else if (cLocal.start + cLocal.delCount <= cRemote.start) {
                // The local change is entirely before the insertion.
                p = cRemote.start + cLocal.insertedText.length - cLocal.delCount;
            } else if (cLocal.start >= cRemote.start) {
                // The local change is entirely after the insertion.
                p = cRemote.start;
            } else {
                // The local change replaced the insertion point. Keep the
                // remote text at the start of that local replacement.
                p = cLocal.start;
            }
            p = Math.max(0, Math.min(p, local.length));
            if (local.slice(p, p + ins.length) === ins) return done(local);
            if (insertionAlreadyInLocal(ins, local)) return done(local);
            // Do not insert a near-identical phrase that the local text at the
            // insertion point already holds. This is the old-tail duplicate.
            if (commonPrefixLength(ins, local.slice(p)) >= NEAR_DUPLICATE_PREFIX) return done(local);
            const merged = local.slice(0, p) + ins + local.slice(p);
            return done(merged, localCursor >= p ? localCursor + ins.length : localCursor);
        }

        // Remote change removes text. Delete only the exact base text, and only
        // while it still sits where the base had it. Otherwise the local edit
        // wins, so a stale snapshot cannot erase or repeat the note.
        // Both sides changed the same base range. If only one side inserted
        // replacement text, keep that text; do not let a plain deletion erase
        // the other client's replacement.
        if (cLocal.start === cRemote.start && cLocal.delCount === cRemote.delCount) {
            if (cLocal.insertedText === cRemote.insertedText) return done(local);
            if (!cLocal.insertedText) return done(remote);
            if (!cRemote.insertedText) return done(local);
            // The other side's replacement is already in this text. Adding it
            // would copy the same passage again.
            const remoteAlreadyLocal = insertionAlreadyInLocal(cRemote.insertedText, local);
            const localAlreadyRemote = insertionAlreadyInLocal(cLocal.insertedText, remote);
            if (remoteAlreadyLocal || localAlreadyRemote) {
                return done(remoteAlreadyLocal ? local : remote);
            }
            // Both clients replaced the same text with different words. Keep
            // both words instead of silently dropping one side.
            const first = cLocal.insertedText;
            const second = cRemote.insertedText;
            if (commonPrefixLength(first, second) >= NEAR_DUPLICATE_PREFIX) {
                return done(first.length >= second.length ? local : remote);
            }
            const separator = (/[A-Za-z0-9]$/.test(first) && /^[A-Za-z0-9]/.test(second)) ? ' ' : '';
            const combined = base.slice(0, cLocal.start) + first + separator + second + base.slice(cRemote.start + cRemote.delCount);
            return done(combined);
        }

        const localDelta = cLocal.insertedText.length - cLocal.delCount;
        const before = cLocal.start + cLocal.delCount <= cRemote.start;
        const after = cRemote.start + cRemote.delCount <= cLocal.start;
        if (before || after) {
            const p = before ? cRemote.start + localDelta : cRemote.start;
            if (p >= 0 && p <= local.length && local.substr(p, removed.length) === removed) {
                if (ins && local.slice(p, p + ins.length) === ins) return done(local);
                const merged = local.slice(0, p) + ins + local.slice(p + removed.length);
                const cursor = localCursor >= p + removed.length
                    ? localCursor + ins.length - removed.length
                    : localCursor;
                return done(merged, cursor);
            }
        }

        // A local insertion inside the remote deletion range. Keep the inserted
        // text and remove the base characters on both sides of it.
        if (cRemote.delCount > 0 && cLocal.delCount === 0 && cLocal.insertedText &&
            cLocal.start >= cRemote.start && cLocal.start <= cRemote.start + cRemote.delCount) {
            const prefixLength = cLocal.start - cRemote.start;
            const suffixLength = cRemote.start + cRemote.delCount - cLocal.start;
            const insertAt = cLocal.start;
            const afterInsert = insertAt + cLocal.insertedText.length;
            if (insertAt >= prefixLength && afterInsert + suffixLength <= local.length) {
                const merged = ins + local.slice(insertAt, afterInsert) +
                    local.slice(afterInsert + suffixLength);
                const full = local.slice(0, cRemote.start) + merged;
                return done(full, Math.max(0, Math.min(localCursor, full.length)));
            }
        }
        return done(local);
    }

    // Snapshot entry point: remembers each (base, remote) pair per tab, so the
    // same cloud body is merged only once. Kept separate from the merge so the
    // regression test can call the same guard the app uses.
    function mergeRemoteSnapshot(tid, base, local, remote, localCursor, memo) {
        const store = memo || {};
        const mergeKey = contentFingerprint(base) + '|' + contentFingerprint(remote);
        if (store[tid] === mergeKey) {
            const text = local || '';
            const cursor = typeof localCursor === 'number' ? localCursor : 0;
            return { text, cursor: Math.max(0, Math.min(cursor, text.length)) };
        }
        store[tid] = mergeKey;
        return mergeConcurrentEdits(base, local, remote, localCursor);
    }



    function isCheckpointCurrent(checkpoint, token, revision) {
        return !!(checkpoint && checkpoint.token === token && checkpoint.revision === revision);
    }

    // Decide what the HUD save badge says. Local recovery and confirmed cloud
    // sync are separate: a local copy is never shown as a cloud save.
    function evaluateSaveStatus(input) {
        const opts = input || {};
        const status = opts.status;
        const token = opts.currentToken;
        const revision = opts.revision;
        const localCurrent = isCheckpointCurrent(opts.localCheckpoint, token, revision);
        const savedHere = localCurrent && opts.localCheckpoint.ok === true;
        const localFailed = localCurrent && opts.localCheckpoint.ok === false;
        const synced = isCheckpointCurrent(opts.cloudCheckpoint, token, revision);
        const online = opts.online !== false;
        let state, tone, label, detail;
        if (opts.isReadOnly || status === 'readonly') {
            [state, tone, label, detail] = ['readonly', 'saved', 'Read-only', 'This link cannot save changes.'];
        } else if (opts.isBurnMode || opts.isDuressUnlocked || status === 'stopped') {
            [state, tone, label, detail] = ['stopped', 'error', 'Saving off', 'Saving is not active for this view.'];
        } else if (status === 'settled' && synced) {
            [state, tone, label, detail] = ['synced', 'saved', 'Synced', 'The cloud confirmed the latest changes.'];
            if (!savedHere && localFailed) detail += ' This device could not keep an offline copy.';
        } else if (localFailed && status !== 'editing') {
            [state, tone, label, detail] = ['not-saved', 'error', 'Not saved on device', 'This browser could not store an encrypted copy. Keep this page open.'];
        } else if (status === 'quota') {
            [state, tone, label, detail] = ['quota', 'quota', savedHere ? 'Saved on this device' : 'Sync paused', 'Cloud write quota reached.'];
        } else if (status === 'waiting' || status === 'error') {
            [state, tone, label, detail] = ['waiting', status === 'error' ? 'error' : 'saving', 'Waiting to sync',
                savedHere ? 'An encrypted note copy is saved on this device; cloud sync is not confirmed.'
                    : 'Cloud sync and local saving have not yet been confirmed.'];
            if (!online) detail += ' You’re offline.';
        } else if (savedHere && status !== 'editing') {
            [state, tone, label, detail] = ['local', 'saved', 'Saved on this device', 'An encrypted note copy is stored in this browser.'];
        } else {
            [state, tone, label, detail] = ['editing', 'saving', 'Saving…', 'Checking whether the latest changes can be saved.'];
        }
        if (status === 'settled' && !savedHere && !localFailed && !synced) {
            [state, tone, label, detail] = ['unconfirmed', 'quota', 'Save not confirmed', 'No save has been confirmed in this session.'];
        }
        return { state, tone, label, detail };
    }

    function countWords(text) {
        const str = String(text || '');
        return str.trim() ? str.trim().split(/\s+/).length : 0;
    }

    function pad2(value) {
        return String(value).padStart(2, '0');
    }

    // Clock style countdown: MM:SS, or HH:MM:SS from one hour up.
    function formatCountdown(remainingMs) {
        const ms = Number(remainingMs) || 0;
        if (ms <= 0) return '00:00';
        const totalSecs = Math.floor(ms / 1000);
        const hrs = Math.floor(totalSecs / 3600);
        const mins = Math.floor((totalSecs % 3600) / 60);
        const secs = totalSecs % 60;
        return hrs > 0
            ? `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)}`
            : `${pad2(mins)}:${pad2(secs)}`;
    }

    // Short time left label for note cards, e.g. 45s, 14m, 3h 05m, 2d 4h.
    function formatTimeLeft(remainingMs) {
        const ms = Number(remainingMs) || 0;
        if (ms <= 0) return '0s';
        const totalSecs = Math.ceil(ms / 1000);
        if (totalSecs < 60) return `${totalSecs}s`;
        const mins = Math.floor(totalSecs / 60);
        if (mins < 60) return `${mins}m`;
        const hrs = Math.floor(mins / 60);
        const remMins = mins % 60;
        if (hrs < 24) return remMins ? `${hrs}h ${pad2(remMins)}m` : `${hrs}h`;
        const days = Math.floor(hrs / 24);
        return `${days}d ${hrs % 24}h`;
    }

    // A view snapshot expires only when it carries a positive expiry time and
    // the clock has passed it. No expiry means the link stays valid.
    function isViewLinkExpired(view, now) {
        if (!view || typeof view !== 'object') return false;
        const expiresAt = Number(view.expires_at) || 0;
        if (expiresAt <= 0) return false;
        return (typeof now === 'number' ? now : Date.now()) > expiresAt;
    }

    // Markdown headings outside fenced code blocks, in document order.
    // Returns { level: 1..6, text, line: zero-based line index }.
    function parseMarkdownHeadings(text) {
        const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
        const headings = [];
        let fence = null;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
            if (fenceMatch) {
                const marker = fenceMatch[1];
                if (!fence) fence = { ch: marker[0], len: marker.length };
                else if (marker[0] === fence.ch && marker.length >= fence.len) fence = null;
                continue;
            }
            if (fence) continue;
            const m = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
            if (!m) continue;
            const title = m[2]
                .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
                .replace(/[*_`~]/g, '')
                .trim();
            if (!title) continue;
            headings.push({ level: m[1].length, text: title, line: i });
        }
        return headings;
    }

    var api = {
        contentFingerprint: contentFingerprint,
        isStaleSelfEchoBody: isStaleSelfEchoBody,
        shouldDelayPendingBody: shouldDelayPendingBody,
        computeChange: computeChange,
        commonPrefixLength: commonPrefixLength,
        isUsableMergeBase: isUsableMergeBase,
        mergeConcurrentEdits: mergeConcurrentEdits,
        mergeRemoteSnapshot: mergeRemoteSnapshot,
        isCheckpointCurrent: isCheckpointCurrent,
        evaluateSaveStatus: evaluateSaveStatus,
        countWords: countWords,
        formatCountdown: formatCountdown,
        formatTimeLeft: formatTimeLeft,
        isViewLinkExpired: isViewLinkExpired,
        parseMarkdownHeadings: parseMarkdownHeadings
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (global) global.QPSync = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
