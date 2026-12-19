/* Service-worker registration (external so the CSP can stay inline-free). */
if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
            // A first install already has the current shell. Only reload for upgrades.
            let swRefreshing = false;
            let controlled = !!navigator.serviceWorker.controller;
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                if (!controlled) {
                    controlled = true;
                    return;
                }
                if (swRefreshing) return;
                swRefreshing = true;
                // Only auto-reload when no unsaved edits or active prompts exist.
                // app.js owns the dirty flags; without it, stay conservative.
                const safeToReload = typeof window.__qpCanAutoReload === 'function'
                    ? window.__qpCanAutoReload()
                    : false;
                if (safeToReload) {
                    window.location.reload();
                }
            });
            window.addEventListener('load', () => {
                navigator.serviceWorker.register('./sw.js')
                    .catch(err => console.warn('SW registration warning:', err));
            });
        }
