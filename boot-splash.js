/* Splash screen bootstrap (external so the CSP can stay inline-free). */
(function() {
            const splash = document.getElementById('splash-screen');
            const bg = document.getElementById('splash-bg');

            // Prevent splash screen from running multiple times in the same session
            try {
                if (sessionStorage.getItem('quickpad_splash_shown') === '1') {
                    if (splash) splash.style.display = 'none';
                    return;
                }
                sessionStorage.setItem('quickpad_splash_shown', '1');
            } catch(e) {}
            if (bg) {
                const snippets = [
                    "🔐 crypto.subtle.encrypt('AES-GCM')",
                    "⚡ zeroKnowledge: true",
                    "📝 # QuickPad Security Vault",
                    "🔒 key = pbkdf2(passphrase)",
                    "🌐 p2p.wormhole.connect()",
                    "🎨 canvas.draw({ neonGlow: true })",
                    "🛡️ zero-knowledge envelope",
                    "🍅 pomodoro.start({ focus: 25 })",
                    "📦 workspace.exportEncryptedHtml()",
                    "🕶️ panic.camouflage('Alt+P')",
                    "🗣️ speech.startDictation()",
                    "✨ sync.push({ e2ee: true })",
                    "🔑 sha256(fingerprint)",
                    "⚡ WebRTC.p2p.voiceChannel()"
                ];
                const themeColors = ['#00fff9', '#00ff66', '#38bdf8', '#818cf8'];
                for (let i = 0; i < 15; i++) {
                    const note = document.createElement('div');
                    note.className = 'flying-note';
                    const color = themeColors[i % themeColors.length];
                    const snip = snippets[Math.floor(Math.random() * snippets.length)];
                    note.innerHTML = `<span class="note-dot" style="background:${color}; color:${color};"></span><span>${snip}</span>`;
                    note.style.borderColor = color + '44';
                    note.style.boxShadow = `0 4px 16px rgba(0,0,0,0.45), 0 0 10px ${color}22`;
                    note.style.left = (6 + Math.random() * 86) + '%';
                    note.style.top = (6 + Math.random() * 86) + '%';
                    note.style.animationDuration = (3.2 + Math.random() * 2.2) + 's';
                    note.style.animationDelay = (-Math.random() * 4) + 's';
                    bg.appendChild(note);
                }
            }
            let dismissed = false;
            let autoTimer = null;
            function dismissSplash() {
                if (dismissed || !splash || splash.style.display === 'none') return;
                dismissed = true;
                if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
                if (splash) splash.removeEventListener('click', dismissSplash);
                window.removeEventListener('keydown', dismissSplash);
                splash.style.opacity = '0';
                setTimeout(() => {
                    splash.style.display = 'none';
                    const hasOpenModal = document.querySelector('.modal:not(.hidden), #locked-tab-overlay:not(.hidden)');
                    const ed = document.getElementById('editor');
                    if (!hasOpenModal && ed && ed.style.display !== 'none' && !ed.readOnly && document.activeElement === document.body) {
                        ed.focus();
                    }
                }, 350);
            }
            // Snappy auto dismiss after 800ms
            autoTimer = setTimeout(dismissSplash, 800);
            if (splash) splash.addEventListener('click', dismissSplash);
            window.addEventListener('keydown', dismissSplash, { once: true });
        })();
