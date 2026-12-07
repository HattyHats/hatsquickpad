/* Service-worker registration (external so the CSP can stay inline-free). */
if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
            let swRefreshing = false;
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                if (swRefreshing) return;
                swRefreshing = true;
                // Only auto-reload when no unsaved edits or active prompts exist.
                // app.js owns the dirty flags; without it, stay conservative.
                const safeToReload = typeof window.__qpCanAutoReload === 'function'
                    ? window.__qpCanAutoReload()
                    : !document.querySelector('.modal:not(.hidden)');
                if (safeToReload) {
                    window.location.reload();
                }
            });
            window.addEventListener('load', () => {
                navigator.serviceWorker.register('./sw.js')
                    .then((reg) => {
                        if (typeof reg.update === 'function') reg.update();
                    })
                    .catch(err => console.warn('SW registration warning:', err));
            });
        }
