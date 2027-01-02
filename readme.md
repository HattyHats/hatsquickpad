# QuickPad ⚡ (v5.5 Pro — Zero-Knowledge Real-Time Scratchpad)

QuickPad is a hyper-fast, serverless, real-time scratchpad engineered for absolute privacy and frictionless productivity. Designed to eliminate the bloat of modern note-taking: **no logins, no accounts, no tracking cookies, and no data harvesting**. You open the link, type, sketch, format, and collaborate.

Because QuickPad uses strict **Zero-Knowledge Architecture**, your notes, files, drawings, and direct messages are encrypted locally on your device using **AES-256** before they ever leave browser RAM. Decryption keys are generated in the browser and carried in the URL fragment (`#`); they are never sent over network requests. Even the database administrator and relay servers cannot read your data. For one-click resume, this browser may keep the current workspace link in local storage—clear site data to remove it.

### Privacy and recovery

Open the shield beside **New note** or use **Security → Privacy & recovery**. Screen lock is off by default. When enabled, QuickPad asks for the browser-local passphrase on startup and after 1, 5, 15 or 30 minutes without activity. **Lock now** signals other tabs on the same origin. Each tab tracks inactivity separately. A screen lock obscures the interface while sync and timers can continue. It does not change workspace encryption, remove in-memory content, protect copied links or prevent access by someone who controls the browser profile. Keep separate backups before enabling it. There is no passphrase reset.

Optional device unlock uses a platform passkey with user verification and the WebAuthn PRF extension. Availability depends on the browser, authenticator and site hostname. The numeric loopback preview uses passphrases only. Removing the local unlock setting leaves the credential in your device's passkey manager.

**Save version** stores a manually triggered encrypted snapshot in IndexedDB, using its own backup passphrase. The five most recent versions per workspace are retained locally. Restoration creates copies. Timer-based notes are excluded when saving. A version saved before locking, deleting or timing a note can still contain earlier text. Use **Delete** beside a version to remove it. Download a separate encrypted backup before clearing browser storage. **Check backup** decrypts and validates the file without importing it. This does not test individual locked-note passwords or available storage. The weekly reminder tracks download requests, not successful file writes.

For local layout checks, start the Mac preview launcher and open `http://127.0.0.1:8123/tests/responsive.html`. It resizes the actual editor. Use test notes since the preview shares storage with the local site. The preview helper belongs under tests and is unnecessary on production.

### Notes library

Choose grid or list view beside search. The layout and sidebar preference stay on this device. On small screens, swipe the navigation rows to see more filters. Recent sorts by edit time. Search covers titles, labels and available note text. Locked bodies and drawings are excluded.

Use the star to favorite a note, or open **⋯ → Notebooks** and enter a path such as `Work/Ideas`. A parent notebook includes all its descendants. Choose a notebook before creating a note in the same workspace to file it there. Click an active notebook chip in the note options to remove membership. Notebooks disappear when empty.

Each notebook uses a slash-prefixed label and favorites use `★ Favorite`. Existing labels in those formats appear in these views. Each membership and favorite consumes one of eight label slots. Paths can contain up to 23 characters before the leading slash is added. These labels use workspace encryption and are visible to other editors in a shared workspace, including for password-protected notes. Avoid sensitive notebook names.

### What’s new in v5.5

Build 197 keeps a workspace empty after the last note is deleted, including after reload and on linked devices. Create a new note only when you choose to; the existing encrypted sync link remains usable.

Build 196 syncs a local note straight into its current linked encrypted workspace without a destination picker. The exact link is remembered on this device, including across reloads; opening a local note from another synced workspace makes that workspace its active sync connection. A first-time user gets one encrypted sync link automatically. A missing or burned link is never silently replaced by another shared workspace.

Build 195 opens options for saved notes directly in All notes without navigating until an action requires the owning workspace. Deletion waits for a durable local checkpoint or encrypted relay confirmation; individual read-only links are revoked and the existing workspace view is refreshed without the deleted note. An offline synced delete leaves the note intact. Removing the last note leaves a fresh, empty Untitled note.

Build 194 reduces note storage to Local only and Synced. The entire-workspace copy action is removed. Previously shared notes keep their existing sync links; Quick-Pad never silently deletes or unshares a synced note.

Build 193 cancels pending library rendering when a confirmed workspace burn replaces the editor, including when a second connected browser initiates the burn.

**Reuse a synced workspace:** Choose Local only or Synced when creating a note. To sync an existing local note, select Sync note or Keep local only. Only the chosen note moves after the destination link and encrypted relay write are confirmed; the local version is retained if anything fails or changes. QuickPad uses your current linked encrypted workspace automatically, or creates the first link if needed. Anyone with the destination's edit link can access its new notes. A missing, burned, expired or full linked workspace is rejected without erasing the original. The first synced workspace still needs a new link.

**Burn lifecycle:** A consumed one-time link now offers Open Quick-Pad to return to the normal notes library. Timed note burns leave unrelated notes intact. Whole-workspace burns wait for confirmation of the relay tombstone and report incomplete related cleanup honestly. Burn-link creation protects the original if its contents or workspace change while waiting for the relay. Copies and backups may remain.

Run `npm run test:relay` to start a disposable local emulator, run the transfer, unified library, daily sync, burn acknowledgement and view revocation suites, and stop it. For a single test, run `npm run test:lifecycle` against a disposable Firestore emulator at 127.0.0.1:8680 (project demo-quickpad) for real two-browser encrypted transfer and burn lifecycle checks.

### Previous release (v5.4)

QuickPad includes a newer integrity-pinned DOMPurify sanitizer and disables PDF.js document-code evaluation (the upstream mitigation for CVE-2024-4367). Device-only document/image imports stage an encrypted recovery snapshot before modifying notes, using the browser’s real available storage rather than Firestore’s budget. Synced imports retain a conservative cloud size guard. Backups validate their entries before download; large private notes within the file safety limit can be restored if the browser has enough space. If a synced note is locked/deleted offline, previously published views may still be readable until the relay confirms cleanup; check Privacy & recovery after reconnecting. Canceling deletion preserves undo history. New builds offer Update now without forcing an active editor to reload.

**Archive:** Open a note card’s ⋯ menu and choose Archive note. The Archive library view keeps it available with Restore to active notes, without deleting it or changing existing sharing. Archive status is stored with encrypted note metadata and included in backups; old clients do not understand the archive filter. Timed notes cannot be newly archived.

**Personal templates:** Manage your own starting layouts from the New note dialog or save an eligible regular note as a template from its card menu. Templates are encrypted in this browser’s device vault, are not synced, and are not included in workspace backups. Choosing a template for a newly synced note shares the new note, not your stored template collection. Protected, timed and whiteboard notes are excluded from Save as template. Use Today in the notes library for one daily note per workspace and local calendar date; the storage mode remains an explicit choice.

Local regression tests: `npm test` checks engine, privacy, library metadata and reliability. `npm run test:local` exercises browser workflows with external requests blocked. For encrypted archive/daily-note integration testing, start a disposable Firestore emulator for `demo-quickpad` on 127.0.0.1:8680, then run `node tests/daily-sync.cjs` or `QP_EMULATOR=1 QP_ARCHIVE_RELAY_PORT=8680 node tests/archive-browser.cjs` (set these environment variables in your shell). Run `npm run test:unified` with the same emulator to verify the combined library and local-only isolation. These tests never target production Firebase.

**One notes library:** All notes now shows active notes from the current workspace and saved workspace caches on this browser together, with a single Local only or Synced badge (save errors and pending sync remain visible). Click any card, its pin, favorite or options button to open its original workspace automatically and perform the chosen action. All notes opens on page launch, even if the last note was a drawing. No private note is uploaded unless you explicitly choose Sync note. Other synced workspaces show their last locally saved titles; open the note to refresh and verify sync. Archive, Recent, Favorites, Pinned and Protected also include available saved summaries; Tasks, Graph, notebook editing and bulk actions stay scoped to the current workspace. This workspace and Switch workspace are available for focused work and recovery. The browser keeps an encrypted directory of edit links beyond the ten most recent shortcuts; the existing burn/duress cleanup applies. Keep original edit links and backups, since clearing site data can remove both links and local notes. Private notes cannot appear on a different device unless you explicitly sync that note.

### Previous release (v5.3)

Notes Home has a compact expandable writing dashboard and collapsible pinned notes. Ordinary whiteboards show small, local-only raster previews; protected or timed drawings and unsupported images never appear as thumbnails. Sort by workspace order, name, last edited or note size (locked sizes remain unknown). Notebooks show the number of notes, including descendants. Use **Select notes** to add or remove an ordinary label on selected regular notes only; full notes, protected notes and timed notes are left unchanged. Sorting and display preferences stay on this device. Guide updates preserve existing text, and special-character labels round-trip reliably.

### Previous release (v5.2)

The Notes dashboard is more compact on phones and desktops. Shared snapshots now require a separate write credential. New burn links expire after 24 hours or when opened in QuickPad. Replace older view and burn links.

For each published update, advance the minor version by one (5.5 → 5.6) and increment the cache build separately.

### Previous release (v5.1)

- New visitors start in a device-only workspace. **New Workspace** lets you choose **Private on this device** or **Encrypted sync**. **New note** also asks where to save the note. Choosing a different mode opens a separate workspace, and Notes Home provides a **Previous workspace** button. In a private note, **Sync note** moves just that note after encrypted sync is confirmed; all other private notes stay local. Share offers the same note-level choice. Burn-timed notes cannot change their storage. Already synced notes are marked Synced; this action does not silently revoke existing shared links or remove remote notes.
- A local checkpoint is kept if a later write runs out of storage. Quick-Pad reports failure rather than deleting other workspaces’ recovery copies. Browser storage is still not a backup: clearing site data or losing the device may remove private notes.
- A subtle size next to the editor title and on note cards shows note data before encryption. Top and Tools menus open on click or keyboard, not hover.
- Use **Workspace storage** to review estimated encrypted document size and per-note costs. For eligible synced notes, make a separate encrypted document, verify its edit link, then remove the original manually if desired. This avoids losing the original on a failed or concurrent move.
- **Edit → Undo / Redo** and the keyboard shortcuts keep bounded per-note history in the current session. History is not saved or synced; it is cleared on workspace changes and is not collected for protected notes. Overlapping collaborator changes can invalidate an undo.
- The relay sees collaboration metadata such as profile names, avatars, cursors, device identifiers and timing. Expiration and Burn do not erase external copies or backups. Browser-side cleanup requires a running tab and a connection for synced data.

### 🌐 Live Website: [https://www.quickpad.org/](https://www.quickpad.org/)

---

## ✨ What's New in Version 5.0 Pro

- **Sync engine module:** Note merge, save status rules, countdown, view expiry and outline parsing now live in `sync-engine.js` (pinned with SRI in `boot-vendor.js`) with a dedicated unit test (`tests/sync-engine.mjs`).
- **Notes home card info:** Each card shows a word count (normal notes only), last edited time, a live sync badge (`Synced`, `Waiting to sync`, `On this device`) and chips for shared view links and burn timers.
- **Accessibility and comfort:** Settings adds Light and High Contrast themes and a Reduce Motion switch (also follows the system preference until changed) that stops glitch text, flares, the screensaver, the laser pointer and CSS animations. Press `?` for a keyboard shortcut cheat sheet. View → Headings Outline (`Alt+U`) lists Markdown headings outside code blocks and jumps to the chosen heading.
- **Revocable, expiring view links:** The Share dialog has an expiry selector (Never, 1 hour, 24 hours, 7 days, 30 days) and Revoke & New Link. Expired or revoked links clear the decrypted page and show that the link ended. Expiry is enforced by the QuickPad page clock; an expired snapshot is cleared from Firestore on the next save or Share open, not by a server timer.
- **Single-note view links and per-note burn timers:** Each note menu can create a read-only link for only that note (with its own key and expiry, revocable at any time) and set a burn timer (1–43,200 minutes). When the timer ends, the note is deleted automatically without a confirmation dialog. Timers run while a QuickPad tab has the workspace open; a timer that passes while all tabs are closed deletes the note on the next open. Locked or secret notes cannot get a single-note view link. Both features need a live saved workspace link.
- **Clear save status:** Local recovery and confirmed cloud sync are reported separately. Check the save status before switching devices.
- **Restore selected notes:** Use File Actions → Restore Quick-Pad Backup to review a backup and import chosen notes as new copies. Replacing the whole workspace is separate and requires confirmation.
- **Local draft recovery:** When you leave with pending edits, QuickPad attempts an encrypted local checkpoint without waiting for cloud sync. This is a recovery copy in that browser, not a confirmed cloud save or a substitute for a backup.

## ✨ What's New in Version 4.9 Pro

- 🔐 **Read-only links are separate-key snapshots.** A view link now carries its own view key, not the edit key. The live notes are sealed with the edit key; the view page can decrypt only a sealed snapshot of the current notes. Old view links that carried an edit key are rejected.
- 🗂️ **Live notes use a one-way document id.** Firestore sees `workspace_<sha256(edit-key)>`, never the edit key itself. The key stays in the URL fragment on the client, so the database still cannot decrypt notes.
- 🛡️ **Firestore rules split the two documents.** The bare workspace id is legacy read-only. Live note reads, writes, deletes, and strokes need the one-way live id. The sealed view snapshot has its own view-key-derived id. The rules are in `firestore.rules` and need to be applied to the Firebase project (the deployed rules currently still allow burn-note updates, which the repo rules deny).
- 🧪 **Read-only flow test.** The test suite now opens a view link, checks that it cannot edit or expose the live note, checks that the view page sends no writes, and checks that old edit-key view links fail.

## ✨ What's New in Version 4.8 Pro

- 🔐 **Authenticated QPV3 Encryption Engine (`qp-crypto.js`):** Notes, whiteboards, live strokes, tab names (`QPN3`), burn notes, DMs, protected share links, and P2P Wormhole signaling are all sealed with authenticated **AES-256-CBC + HMAC-SHA256** envelopes (`QPV3S` SHA-512 key schedule for workspace keys; `QPV3P` PBKDF2-SHA256 at 600,000 iterations for passphrase-protected tabs and links) with automatic backward-compatible unwrapping of legacy notes.
- 🗒️ **Grid-First Notes Home on Every Device:** QuickPad opens on a Google Keep-style card grid. There is no tab strip: open a note card to edit, and use the **Notes** button or `Alt+G` to return to the grid. Pins, colors, labels, search, rename and delete live on the cards. Phones show a two-column grid.
- 🛡️ **100% Self-Hosted Zero-CDN Runtime & Fail-Closed SRI Boot:** Every script, font, and stylesheet (KaTeX, Highlight.js, Marked, DOMPurify, CryptoJS, Firebase, Mermaid, PDF.js, Mammoth, Fira Code, Inter, Lora) is served directly from this origin, pinned with SHA-384 Subresource Integrity hashes, and enforced under a strict inline-free `script-src 'self'` CSP across `_headers` and `vercel.json`.
- 🧪 **Isolated `sandbox.html` Code Runner (Online & Offline):** JavaScript, HTML, and SVG execution runs inside a dedicated sandboxed origin document with strict network-blocked CSP (`connect-src 'none'`, `default-src 'none'`) and full offline Service Worker v168 support.
- 📱 **Tablet & Mobile Touch Ergonomics:** Touch-friendly Rename (`✏️`) and Delete (`🗑️`) actions inside each note card menu, notched-device `safe-area-inset` HUD support, and `16px` mobile inputs to prevent iOS Safari auto-zoom.

---

## ✨ Version 4.6 Pro Highlights

- 📑 **Notes Grid Navigation:** Every note lives in one card grid on every screen size. Open a card to edit, pin important notes to the top, and use search or label chips to find a note fast.
- ⚡ **Cipher Decryption Wave on Tab Switch:** Switching between notes in either Pane 1 or Pane 2 plays a smooth, real-time cyber-glyph decryption wave without interrupting background auto-saves or HUD word/character metrics.
- 📐 **Clean Single-Row Header:** The header holds the brand, the **Notes** button and the action menu, with no note tabs crowding the top bar on any screen size.
- 🍎 **Native macOS Quick Keys & Shortcut Overhaul:** Deep support for Mac keyboard ergonomics (`⌥ Option + M`, `⌥ Option + S`, `⌥ Option + 2`, `⌥ Option + 1`, `⌥ Option + N`) with dynamic Mac/Windows UI badges (`⌥` / `⌘` vs `Alt` / `Ctrl`), preserving native OS window/tab shortcuts and AltGr character entry.
- 👥 **Real-Time Isolated Multi-Pane Tab Sync:** Tabs created, deleted, or synchronized remotely update secondary split-note dropdown menus immediately without closing and reopening Pane 2.
- 🎯 **Tab-Isolated Laser Pointers & Collaborative Presence:** Multi-user laser pointers and visual presence are strictly isolated to their active note tab, preventing cross-tab pointer pollution during multi-note collaboration.
- ⚡ **Zero-Leak Offline QR Codes & Hardened PWA Cache Engine (v168):** 100% client-side offline QR code rendering (keys never leave the browser), the service worker does not cache sensitive query URLs, and updates only clean up older QuickPad caches.

---

## 🚀 Version 4.4 Pro Features

- 🔥 **Overhauled Self-Destruct Burn Notes:** Create one-time encrypted burn links with dedicated copy dialogs. True zero-knowledge client-side decryption key in URL hash (`#key`), safe server-side wiping upon first open, and your active workspace stays alive and unharmed.
- ⚡ **Seamless Splash Screen & Fast Launch:** Eliminates double-loading with session caching and seamless background PWA updates.
- 🛡️ **Brand Badge Privacy Inspector:** Clean header integration placing the zero-knowledge security shield directly next to the QuickPad brand name, saving maximum horizontal space for tabs.
- 📄 **Multi-Format Document Upload & Editing:** Directly open, parse, and edit Microsoft Word (`.docx`), PDF documents (`.pdf`), Rich Text (`.rtf`), Markdown (`.md`), Code files, and plain text. Drag and drop any document straight into your workspace.
- 🔄 **Chrome App & PWA Session Persistence:** Opening QuickPad from your desktop, dock, or Chrome Apps automatically resumes your active note right where you left off.
- 🚀 **Clean Canvas Start & On-Demand Example Guide:** Fresh workspaces start completely clean and distraction-free. Load the interactive feature guide anytime via Settings, File menu, About dialog, or Command Palette (`⌘K`).
- 🛡️ **100% Free, Private & Ad-Free:** Zero paywalls, zero accounts, zero tracking cookies, and zero ad networks. Pure, untracked productivity.

---

## 🌟 Version 4.2 Pro Features

- 🖍️ **Multi-Color Text Highlighting:** Highlight selected text with a custom 10-color quick palette (Yellow, Lime, Green, Teal, Cyan, Pink, Coral, Orange, Purple, Silver) with one-click clear support directly from the floating formatting toolbar.
- 🖼️ **Multi-Part Long Note PNG Export:** Long notes are now automatically paginated into elegant multi-part card images with prev/next navigation, individual part download, and a "Download All PNGs" batch export.
- 📄 **Direct Plain Text (.txt) & Markdown (.md) Export:** Directly download notes in `.txt` or `.md` format from the export card dialog.
- 🎯 **Responsive Active Line Focus Dimming:** Hemingway typewriter focus dimming and active line indicator now adaptively track cursor positions and visual line wraps across all viewport widths and split-screen modes.

---

## 🚀 Version 4.0 Pro Features

- 🛡️ **Zero-Knowledge & Privacy Inspector:** Click the floating shield in the header to view a real-time cryptographic audit. Features split-screen plaintext vs. ciphertext comparison, the exact envelope format and random IV/salt parameters in use, a plain-language list of the non-secret metadata that does travel (cursors, timestamps, tab order), and one-click log export.
- ✍️ **Floating Text Formatting Mini-Toolbar:** Medium/Notion-style contextual formatting bar appears automatically whenever you highlight text. Format bold, italics, headings, strikethrough, checklists, links, inline code, and blockquotes with zero markdown memory required.
- 🎨 **Social Note & Code Card Generator:** Turn any note or code snippet into a gorgeous, high-resolution (retina 2x) image card with custom themes (*Cyber Cyan, Matrix Neon, Sunset Crimson, Neon Nebula, Midnight Slate*), macOS window chrome, tab title, and watermark. One-click PNG download or direct clipboard copy for Twitter/X, Discord, and documentation.
- 🔐 **Password-Protected View Links:** Share a view page protected by a custom or randomly generated passcode. The view link carries a separate snapshot key, never the edit key, so it cannot be turned into an edit link. The snapshot is sealed with that key; the passcode protects the key.
- 🍅 **Pomodoro Focus Timer in the HUD:** Integrated 25-minute focus and 5-minute break cycles built directly into the bottom status bar with play/pause/reset controls and procedural Web Audio acoustic chime bells.
- 🏷️ **Rename From the Note Card:** Open a card menu and choose **Rename note** to change its name, including switching a note to or from a whiteboard (`.draw`).
- ⏱️ **Word Count & Reading Time HUD:** Real-time word counter and estimated reading time indicator displayed alongside character count in the live HUD.
- 💾 **Explicit Auto-Save & Sync Status Indicator:** Live visual indicator badge in the HUD displaying real-time sync status (`🟡 Syncing...` while typing, switching to `🟢 ✓ Encrypted & Saved` after debounced local and remote persistence).

---

## 🔐 Core Security & Privacy Architecture

- 🔒 **Zero-Knowledge URLs:** AES-256 encryption keys are generated in the browser and travel in the URL hash (`#`). Hashes are never transmitted across HTTP requests, so the database only ever stores and syncs scrambled ciphertext. This browser may retain the current workspace link locally for fast resume; clear site data to remove it.
- 💬 **Encrypted Peer-to-Peer DMs:** **RSA-OAEP 2048-bit** encrypted direct messaging with ephemeral AES hybrid session keys. Click any collaborator's avatar to open an end-to-end encrypted private chat.
- 🖼️ **Ghost Image Steganography:** Conceal AES-256 encrypted or plaintext notes inside ordinary PNG images using Least Significant Bit (LSB) pixel encoding. Drag and drop any Ghost PNG to extract hidden notes instantly.
- ⚡ **WebRTC P2P "AirDrop" Wormhole:** Direct browser-to-browser encrypted file transfers of unlimited size with 0% server storage, WebRTC data channels, and live transfer progress gauges.
- 🕶️ **Panic Boss Key & Duress Decoy Vault:** Instant stealth camouflage (`Alt+P` or double-tap `Esc`) swaps the screen to an authentic Q3 corporate status report. Set a secret Duress PIN to open a convincing benign decoy vault under coercion.
- 🔥 **Burn Notes & Self-Destruct Timers:** Create one-time burn links that replace the live body with a consumed marker after opening in QuickPad, or configure expiring workspaces with real-time countdown badges.
- 🔐 **Self-Decrypting HTML Vault Exporter:** Export complete multi-tab workspaces into zero-dependency standalone `.html` files that decrypt offline in any web browser with your passphrase.
- 🔒 **Nested Secret Notes (Vault-in-a-Vault):** Lock individual notes from their card menu behind secondary passphrases for multi-tenant privacy.

---

## 🎨 Encrypted Whiteboard & Rich Media

- 🎨 **Encrypted Neon Whiteboard Canvas (`.draw` Tabs):** Create `.draw` tabs to sketch architecture diagrams, wireframes, and handwritten notes on an HTML5 canvas with neon glow brushes, eraser, and undo. Whiteboard sketches are encrypted as PNG data URLs and persist seamlessly across tab switches, page reloads, and multi-device sync.
- 🖼️ **Zero-Knowledge Encrypted Image Paste & Upload:** Paste clipboard screenshots (`Ctrl+V` / `⌘V`), drag and drop image files, or upload directly from camera/disk; automatically compressed and encrypted with AES-256.
- 📐 **Live Mermaid.js Diagrams & KaTeX Math:** Render vector architecture diagrams, flowcharts, sequence graphs (` ```mermaid `), and mathematical formulas (`$E=mc^2$`, `$$\int...$$`) directly in the live preview.
- 📊 **Live Markdown Interactive Polls:** Create voting cards using `[poll: Question | Opt A | Opt B]`. Collaborators vote with real-time percentage bars synced across devices via Firestore.

---

## ⚡ Live Collaboration & Real-Time Presence

- ⚡ **Instant Multi-Device Sync:** Share your workspace URL to collaborate in real-time with remote cursors, active tab badges, and customized user profiles.
- 🔦 **Collaborator Laser Pointer (`Alt+L`) & Presenter Spotlight (`Alt+O`):** Leave glowing, decaying neon laser trails across everyone's screens in real time, or focus audience attention with an interactive spotlight that dims surrounding text.
- 🎙️ **Encrypted Voice Walkie-Talkie & Anonymous Voice Mask:** Push-to-talk audio channel between active collaborators with client-side real-time DSP pitch/formant voice masking and animated speaking visualizer rings.
- 🗣️ **Voice Speech Dictation:** Speech-to-text streamed directly into notes via the browser's built-in Web Speech API (note: audio handling depends on your browser/OS speech engine).
- 🎉 **Live Cursor Emoji Flares (`Ctrl+1..5`):** Send rising reaction particles (`🔥 💡 🚀 🔒 👏`) that float upwards directly from your cursor position for your collaborators to see in real-time.
- 📷 **Custom Avatar Photo Upload:** Upload personal avatar photos directly from your computer or phone camera/library—auto-cropped to square and optimized for instant peer sync.
- 🔗 **Dedicated Quick Share & Offline QR Codes:** One-touch modal with instant workspace URL copying, 100% offline client-side QR Code generator (zero third-party API calls so URL keys never leak), password-protected read-only links, and view-only mode toggles.

---

## 💻 Developer & Writing Power Suite

- ▶️ **Live Sandboxed Code Runner (`⌘Enter`):** Execute JavaScript in a secure sandbox with intercepted console logs (`console.log`, `warn`, `error`) and render HTML/SVG previews live in an interactive console drawer.
- ⚡ **Inline Slash Command Snippet Expander (`/`):** Type `/` on any line to trigger a floating palette for rapid insertion of tables, polls, meeting notes, code blocks, diagrams, and timestamps.
- 📜 **Typewriter Scroll (`Alt+T`) & Focus Dimming (`Alt+H`):** Keep your active typing line locked in the vertical center of the screen, with optional focus dimming that softly fades surrounding text.
- 🔊 **Synthesized Mechanical Switch Audio:** Procedural Web Audio API sound engine with zero audio files! Choose between *Thock (Lubed Linear)*, *Click (Blue Switch)*, *Model M (Buckling Spring)*, or *Cyber 8-Bit*.
- ⚡ **Cipher Matrix Glitch & WPM Streak:** Hollywood-style decryption animation on load/tab switch, plus a real-time WPM typing momentum meter with blazing cyan flame glow at 80+ WPM.
- 🔍 **Find & Replace (`⌘F` / `Ctrl+F`):** Rapid in-document search with match count, match navigation, single replace, and bulk replace all.
- ⌨️ **Command Palette (`⌘K` / `Ctrl+K`):** Instant keyboard command center to trigger any action, format, download, or switch tabs effortlessly.
- ☑️ **Interactive Markdown Task Meter:** Real-time HUD counter detects `- [ ]` markdown checkboxes and displays active completion percentages (`☑️ 3/5 (60%)`).
- 🍅 **Customizable Pomodoro Focus Timer:** Integrated sprint timer in the bottom HUD with audio chime completion notifications. Click the timer display anytime to customize the sprint duration (1–360 minutes) to match your workflow.
- 📁 **File Export & Import:** Download notes as Markdown (`.md`), plain text (`.txt`), encrypted HTML (`.html`), beautiful PNG image cards (`.png`), or export complete multi-tab workspace backups (`.json`). Choose Encrypted Workspace Backup to keep notes and titles private in the exported file. Save its passphrase separately; it cannot be recovered. Plain JSON has a warning before download and remains importable. Restored locked notes still need their original passwords. Timed-burn notes are excluded. The note menu also has a Download note action for an explicitly confirmed unencrypted text, Markdown or whiteboard image file. Backups contain notes, not chat or sharing links.

---

## 📱 Responsive PWA & Shrunk Screen Adaptation

- 🖥️ **Adaptive Multi-Stage Desktop Responsiveness:** Automatically collapses top menu buttons into sleek glass icon buttons and streamlines the bottom HUD into an ultra-clean 28px status bar with an interactive `⚡ Tools` dropup menu, ensuring tabs and notes have maximum breathing room with zero overflow.
- 📲 **Fluid Touch Navigation:** The bottom Live HUD supports smooth drag-and-swipe horizontal scrolling with hidden scrollbars, optimized for smartphones, tablets, and desktops alike.
- 📴 **Progressive Web App (PWA v176):** Full offline caching with Service Worker v176, background sync resilience, and installability to home screens on iOS, Android, macOS, and Windows.
- 🌗 **Split View & Markdown:** Side-by-side live Markdown preview with automated syntax highlighting via Highlight.js and interactive task list checkboxes.
- 🔤 **Typography Controls:** Switch between Monospace (`Fira Code`), Sans-Serif (`Inter`), and Serif (`Lora`) typography with instant font size scaling (`A-` / `A+`).
- 🎨 **Custom Themes & Screensaver:** 6 cyber neon themes, custom hex background picker, and customizable idle Matrix screensaver.
- 🔗 **View Links:** Share a special `?view=` link that opens a sealed read-only snapshot, with optional passcode encryption. The link uses a different key from the edit link. Live notes live under a one-way id (`workspace_<sha256(edit-key)>`); the edit key stays in the URL fragment and is never sent to Firestore. The sealed snapshot lives at a view-key-derived id (`workspace_view_<sha256(view-key)>`); the bare id is legacy read-only. Firestore rules refuse note writes and deletes on the bare id.

---

## ⌨️ Keyboard Shortcuts Reference

| Shortcut | Action |
| :--- | :--- |
| `⌘K` / `Ctrl+K` | Open Command Palette |
| `⌘F` / `Ctrl+F` | Open Find & Replace |
| `⌘S` / `Ctrl+S` | Force Immediate Encrypted Save |
| `⌘B` / `Ctrl+B` | Bold Selection |
| `⌘I` / `Ctrl+I` | Italicize Selection |
| `⌘Enter` / `Ctrl+Enter` | Run Live Code in Sandbox Console |
| `/` (at start of line) | Open Inline Snippet & Template Expander |
| `Alt+G` / `⌥G` | Open All Notes Grid (Notes Home) |
| `Alt+1` / `⌥1` | Single Note View |
| `Alt+2` / `⌥2` | Toggle 2-Note Side-by-Side Split View |
| `Alt+N` / `⌥N` | Create New Note Tab |
| `Alt+M` / `⌥M` | Toggle Markdown Preview (active pane) |
| `Alt+S` / `⌥S` | Toggle Markdown Split View |
| `Alt+Z` / `⌥Z` | Toggle Zen Mode |
| `Alt+T` / `⌥T` | Toggle Typewriter Scroll (Centers active line) |
| `Alt+H` / `⌥H` | Toggle Focus Dimming (Fades background text) |
| `Alt+O` / `⌥O` | Toggle Presenter Spotlight |
| `Alt+L` / `⌥L` | Toggle Collaborator Laser Pointer |
| `Alt+U` / `⌥U` | Toggle Markdown Headings Outline |
| `?` (outside text fields) | Open the Keyboard Shortcuts Cheat Sheet |
| `Ctrl+1..5` | Trigger Live Cursor Emoji Flare (`🔥 💡 🚀 🔒 👏`) |
| `Alt+P` / `⌥P` or Double `Esc` | Stealth Panic Camouflage Mode (Boss Key) |
| `Space` (Held in Voice Mask modal) | Push-to-Talk (When Voice Walkie-Talkie is Active) |
| `Esc` | Dismiss topmost open dialog, menu, bar, or overlay |

---

## 🛡️ Security Architecture & Privacy

QuickPad is engineered for **zero trust and total anonymity**. It uses a serverless architecture where cloud storage functions purely as an encrypted relay.

*   **Zero-Knowledge URLs:** Decryption keys never leave the client device; the server cannot access or decrypt payload content.
*   **Relayed Peer Privacy:** Relayed notes, whiteboards, and DMs never expose your IP address to collaborators (direct WebRTC P2P Wormhole file beams negotiate peer-to-peer routes only when you explicitly initiate/accept a transfer).
*   **Authenticated Encryption:** Notes, whiteboard canvases, live strokes and tab names are sealed locally in a **QPV3 envelope** (AES-256-CBC + HMAC-SHA256, fresh IV per payload). Workspace keys use a SHA-512 key schedule; passphrase-protected tabs and standalone vaults use **PBKDF2-SHA256 at 600,000 iterations** (150,000-recorded fallback where WebCrypto is unavailable). Direct messages are encrypted using **RSA-OAEP 2048-bit with SHA-256** and CSPRNG hybrid session keys. Tabs written by older releases keep their original CryptoJS bodies and plaintext names until that tab is next saved, then upgrade to QPV3. Legacy CryptoJS vaults carry no integrity tag, so a wrong passphrase can yield garbage instead of a clean rejection; QPV3 vaults reject a wrong key.
*   **No Third-Party Code at Runtime:** Every script library is served from this origin and pinned with a subresource-integrity hash (including Mermaid, PDF.js and Mammoth, which load on demand). Fonts and stylesheets are self-hosted too; SRI cannot cover `@font-face`, and stylesheet hashes would have to be skipped for `file://` pages, so those rely on the strict `script-src 'self'` Content-Security-Policy (with `X-Frame-Options: DENY`, `nosniff` and a no-referrer policy on hosts that apply the bundled `_headers`/`vercel.json`).
*   **Burn Cleanup:** Once a workspace is burned or reaches expiration, an active Quick-Pad tab attempts to remove live tabs, strokes, and keys. Cleanup may need a connection or another visit; copies and host backups can still exist. Burn is not a guarantee of forensic erasure.

### Firestore Security Rules for builds 182 and 183

Use the entire local `firestore.rules` file. The site upload does not deploy these rules. The browser sends a separate write credential to a client-unreadable receipt document in the same commit as each protected write. New addresses bind to the credential from creation. A view URL contains a different key from the editor. Possession of the edit link grants editing and revocation rights. No account or verified identity is involved. Database administrators can access receipt credentials. Each commit adds writes and rule lookups that can increase usage.

New view snapshots use the earlier of their link deadline and the workspace deadline at publication. New burn links expire after 24 hours. Opening one in QuickPad replaces its body with a consumed marker. Expiry denies future reads and does not physically purge stored ciphertext. Recipients can keep copies. Workspace timer cleanup still depends on a connected editor.

### Verify before publication

Run `npm test` and `npm run test:rules` with Node 22, a Java 21 JDK and the locked development dependencies installed via `npm ci`. On macOS open `tests/QuickPad-Verify.command` to run these checks. If needed it installs the locked tools in a temporary folder. The Firestore suite uses demo-quickpad on localhost. Avoid the old test:live suite against production. Test a new editor, a second editor, a view-only recipient, expiry, revocation, drawing and a disposable burn link on a staging project.

### Upgrade from build 181

1. Back up notes and previous rules, finish syncing and close older tabs. Plan a sync interruption.
2. After verification, replace the full Firestore Database → Rules text with `firestore.rules` and publish. Deploy the matching site immediately and reload all devices. Old clients will no longer save cloud changes.
3. Replace old view and burn links. Existing hashed edit documents keep their address. The first writer who knows an existing legacy document address binds its credential. For sensitive data create a fresh synced workspace and distribute its new edit link only to trusted editors. Bare legacy documents are read-only migration sources. If an old link has no existing hashed document, save a fresh synced copy. Device-only notes remain local.

---

## 🛠️ How to Self-Host

QuickPad is a static PWA (Progressive Web App). There is no Node.js build step or backend required!

1. Clone or download this repository.
2. Create a [Firebase](https://firebase.google.com/) account and initialize a Firestore Database.
3. Replace the `firebaseConfig` object in `app.js` with your own Firebase project credentials.
4. Apply the contents of `firestore.rules` in your Firebase Console.
5. Deploy the folder directly to Netlify, Vercel, Cloudflare Pages, or any static host.


**Integrity hashes:** every script in `vendor/`, `qp-crypto.js` and `sync-engine.js` is pinned with a SHA-384 hash in `boot-vendor.js` (fail-closed by design over HTTP/HTTPS). If you modify any pinned file, regenerate its hash (`openssl dgst -sha384 -binary <file> | openssl base64 -A`) and update `boot-vendor.js` before deploying. If `sync-engine.js` is missing or blocked, the app stops at startup instead of running without the merge engine.

**Header files:** `_headers` (Netlify, Cloudflare Pages) and `vercel.json` carry the full CSP, `X-Frame-Options`, HSTS and `nosniff`. GitHub Pages and Firebase Hosting ignore both files: the meta CSP still applies there, but framing protection (`X-Frame-Options` / `frame-ancestors`) is not sent, so they are not equivalent hardened hosts.

**Upgrading an existing deployment:** releases from before the QPV3 format (the deployed v119 build) cannot read new-style notes. After deploying, **reload every open QuickPad tab before typing in it**. A tab left running the old code that saves over a new note wraps it in a legacy `U2FsdGVkX1` layer; the new build unwraps that automatically on load, and it refuses to re-seal a body it cannot decrypt, but a reload is what prevents the old tab from ever writing that wrapper. Existing tabs are upgraded one at a time, only when that tab is next saved (normally when it is edited); opening a workspace does not sweep and re-encrypt every tab.

---

## ☕ 100% Free, Private & Open

QuickPad is completely free with no paywalls, subscriptions, tracking cookies, or ads.

* 🔒 **Zero-Knowledge by Design:** Encryption keys are generated in the client and carried in the URL hash fragment (`#`). Per internet standard **RFC 3986 §3.5**, browsers never send URL hashes to any server. The browser may store the current workspace link locally for resume; clear site data to remove it. Your plaintext notes never leave your device unencrypted.
* 🛡️ **Zero Tracking or Telemetry:** No third-party ad networks, no data harvesting, and no trackers. Pure, untracked productivity.

---

## 🤝 Contributing & License
Information should be free. Build tools that respect user freedom and privacy. Licensed under the [GNU General Public License v3.0 (GPLv3)](license).

### Templates and Tasks

Choose **New note → Start with** for a daily planner, meeting notes, project plan, research notes, video script or article outline. Blank notes remain the default. Whiteboards use a blank canvas. The usual storage choice applies to every template.

Open **Tasks** in the library to search checklist text and note titles, filter by label or completion, and jump to a line. Change `- [ ]` to `- [x]` in the note to complete an item. Progress covers the matching tasks across the current workspace. This list is computed in memory. It skips fenced code blocks, whiteboards and password-protected notes, including unlocked ones.

### Linked notes and the knowledge graph

Use **View → Quick switcher** or **Option/Alt+J**. Search by filename or title, then use the arrow keys and Enter to open a note. In the single-note editor, **+ Link** inserts a reference after the current selection. You can also type `[[Production plan]]` or `[[Production plan.md]]`. Follow a link in Markdown Preview, or open **View → Links & backlinks**.

**Graph** in the library opens a map of the selected note. Select a neighbor to explore its connections or the center to open the note. Larger groups show six neighbors per page. The note picker can jump to a different group.

QuickPad computes relationships locally from the current workspace. Drawings and protected notes are excluded. Link text is part of the source note, so anyone who receives the source can read that text. Use full filenames when titles overlap. Renaming a target leaves the original text unchanged. Check **Links → Unresolved** to find references that need updating.

### Writing dashboard

The dashboard in All notes resumes the most recently updated unprotected text note. Word and task totals omit drawings and protected notes. Open the gear or **Settings → Writing & dashboard** to hide it, choose shortcuts or change single-editor and Zen typography. Preferences stay in this browser. The dashboard adds no activity log.
