# QuickPad ⚡ (v4.8 Pro — Zero-Knowledge Real-Time Scratchpad)

QuickPad is a hyper-fast, serverless, real-time scratchpad engineered for absolute privacy and frictionless productivity. Designed to eliminate the bloat of modern note-taking: **no logins, no accounts, no tracking cookies, and no data harvesting**. You open the link, type, sketch, format, and collaborate.

Because QuickPad uses strict **Zero-Knowledge Architecture**, your notes, files, drawings, and direct messages are encrypted locally on your device using **AES-256** before they ever leave browser RAM. Decryption keys are generated in the browser and carried in the URL fragment (`#`); they are never sent over network requests. Even the database administrator and relay servers cannot read your data. For one-click resume, this browser may keep the current workspace link in local storage—clear site data to remove it.

### 🌐 Live Website: [https://www.quickpad.org/](https://www.quickpad.org/)

---

## ✨ What's New in Version 4.8 Pro

- 🔐 **Authenticated QPV3 Encryption Engine (`qp-crypto.js`):** Notes, whiteboards, live strokes, tab names (`QPN3`), burn notes, DMs, protected share links, and P2P Wormhole signaling are all sealed with authenticated **AES-256-CBC + HMAC-SHA256** envelopes (`QPV3S` SHA-512 key schedule for workspace keys; `QPV3P` PBKDF2-SHA256 at 600,000 iterations for passphrase-protected tabs and links) with automatic backward-compatible unwrapping of legacy notes.
- 🗒️ **Grid-First Notes Home on Every Device:** QuickPad opens on a Google Keep-style card grid. There is no tab strip: open a note card to edit, and use the **Notes** button or `Alt+G` to return to the grid. Pins, colors, labels, search, rename and delete live on the cards. Phones show a two-column grid.
- 🛡️ **100% Self-Hosted Zero-CDN Runtime & Fail-Closed SRI Boot:** Every script, font, and stylesheet (KaTeX, Highlight.js, Marked, DOMPurify, CryptoJS, Firebase, Mermaid, PDF.js, Mammoth, Fira Code, Inter, Lora) is served directly from this origin, pinned with SHA-384 Subresource Integrity hashes, and enforced under a strict inline-free `script-src 'self'` CSP across `_headers` and `vercel.json`.
- 🧪 **Isolated `sandbox.html` Code Runner (Online & Offline):** JavaScript, HTML, and SVG execution runs inside a dedicated sandboxed origin document with strict network-blocked CSP (`connect-src 'none'`, `default-src 'none'`) and full offline Service Worker v160 support.
- 📱 **Tablet & Mobile Touch Ergonomics:** Touch-friendly Rename (`✏️`) and Delete (`🗑️`) actions inside each note card menu, notched-device `safe-area-inset` HUD support, and `16px` mobile inputs to prevent iOS Safari auto-zoom.

---

## ✨ Version 4.6 Pro Highlights

- 📑 **Notes Grid Navigation:** Every note lives in one card grid on every screen size. Open a card to edit, pin important notes to the top, and use search or label chips to find a note fast.
- ⚡ **Cipher Decryption Wave on Tab Switch:** Switching between notes in either Pane 1 or Pane 2 plays a smooth, real-time cyber-glyph decryption wave without interrupting background auto-saves or HUD word/character metrics.
- 📐 **Clean Single-Row Header:** The header holds the brand, the **Notes** button and the action menu, with no note tabs crowding the top bar on any screen size.
- 🍎 **Native macOS Quick Keys & Shortcut Overhaul:** Deep support for Mac keyboard ergonomics (`⌥ Option + M`, `⌥ Option + S`, `⌥ Option + 2`, `⌥ Option + 1`, `⌥ Option + N`) with dynamic Mac/Windows UI badges (`⌥` / `⌘` vs `Alt` / `Ctrl`), preserving native OS window/tab shortcuts and AltGr character entry.
- 👥 **Real-Time Isolated Multi-Pane Tab Sync:** Tabs created, deleted, or synchronized remotely update secondary split-note dropdown menus immediately without closing and reopening Pane 2.
- 🎯 **Tab-Isolated Laser Pointers & Collaborative Presence:** Multi-user laser pointers and visual presence are strictly isolated to their active note tab, preventing cross-tab pointer pollution during multi-note collaboration.
- ⚡ **Zero-Leak Offline QR Codes & Hardened PWA Cache Engine (v160):** 100% client-side offline QR code rendering (keys never leave the browser), hardened Service Worker v160 excluding sensitive query URLs from cache storage, and clean instant PWA updates.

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
- 🔐 **Password-Protected Read-Only Sharing:** Share read-only notes protected by custom or randomly generated passcodes. The decryption key is client-encrypted so observers must enter the password to decrypt the note locally.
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
- 🔥 **Burn Notes & Self-Destruct Timers:** Create one-time burn links that wipe from the database the moment they are opened, or configure expiring workspaces with real-time countdown badges.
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
- 📁 **File Export & Import:** Download notes as Markdown (`.md`), plain text (`.txt`), encrypted HTML (`.html`), beautiful PNG image cards (`.png`), or export complete multi-tab workspace backups (`.json`). JSON backups are intentionally unencrypted so they can be re-imported without a second secret—store those files securely.

---

## 📱 Responsive PWA & Shrunk Screen Adaptation

- 🖥️ **Adaptive Multi-Stage Desktop Responsiveness:** Automatically collapses top menu buttons into sleek glass icon buttons and streamlines the bottom HUD into an ultra-clean 28px status bar with an interactive `⚡ Tools` dropup menu, ensuring tabs and notes have maximum breathing room with zero overflow.
- 📲 **Fluid Touch Navigation:** The bottom Live HUD supports smooth drag-and-swipe horizontal scrolling with hidden scrollbars, optimized for smartphones, tablets, and desktops alike.
- 📴 **Progressive Web App (PWA v160):** Full offline caching with Service Worker v160, background sync resilience, and installability to home screens on iOS, Android, macOS, and Windows.
- 🌗 **Split View & Markdown:** Side-by-side live Markdown preview with automated syntax highlighting via Highlight.js and interactive task list checkboxes.
- 🔤 **Typography Controls:** Switch between Monospace (`Fira Code`), Sans-Serif (`Inter`), and Serif (`Lora`) typography with instant font size scaling (`A-` / `A+`).
- 🎨 **Custom Themes & Screensaver:** 6 cyber neon themes, custom hex background picker, and customizable idle Matrix screensaver.
- 🔗 **Read-Only Links:** Share a special `?view=` link that allows observers to watch live without write permissions, with optional passcode encryption.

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
*   **Zero-Trace Ephemeral Storage:** Once a tab, workspace, or burn note is deleted or reaches expiration, ciphertext and subcollection data are wiped from the database.

### Firestore Security Rules
To prevent web scrapers from mass-downloading ciphertext, the database explicitly bans listing documents. A user can only access a workspace if they know the exact cryptographically random Token ID.

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /workspaces/{workspaceId} {
      allow get, create, update, delete: if true;
      allow list: if false; // CRITICAL: Blocks scraping

      match /strokes/{strokeId} {
        allow get, list, create, delete: if true; // Scoped to known workspaceId
      }
    }
    match /burn_notes/{burnId} {
      allow get, create, update, delete: if true;
      allow list: if false; 
    }
  }
}
```

---

## 🛠️ How to Self-Host

QuickPad is a static PWA (Progressive Web App). There is no Node.js build step or backend required!

1. Clone or download this repository.
2. Create a [Firebase](https://firebase.google.com/) account and initialize a Firestore Database.
3. Replace the `firebaseConfig` object in `app.js` with your own Firebase project credentials.
4. Apply the Firestore Security Rules shown above in your Firebase Console.
5. Deploy the folder directly to Netlify, Vercel, Cloudflare Pages, or any static host.

**Integrity hashes:** every script in `vendor/` and `qp-crypto.js` is pinned with a SHA-384 hash in `boot-vendor.js` (fail-closed by design over HTTP/HTTPS). If you modify any pinned file, regenerate its hash (`openssl dgst -sha384 -binary <file> | openssl base64 -A`) and update `boot-vendor.js` before deploying.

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
