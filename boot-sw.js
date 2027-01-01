/* Service-worker registration. Never interrupt a note or reload unexpectedly. */
if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    (() => {
        let controlled = !!navigator.serviceWorker.controller;
        let notice = null;
        let lastCheck = 0;
        let registration = null;
        let checking = false;

        function showUpdate() {
            if (!notice) {
                notice = document.createElement('section');
                notice.id = 'qp-update-notice';
                notice.setAttribute('aria-label', 'QuickPad update available');
                notice.className = 'qp-update-notice';
                const label = document.createElement('span');
                label.textContent = 'New QuickPad update ready';
                label.setAttribute('role', 'status');
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = 'Update now';
                button.addEventListener('click', () => {
                    const safe = typeof window.__qpCanAutoReload === 'function' && window.__qpCanAutoReload();
                    if (!safe) {
                        label.textContent = 'Finish editing, save and close dialogs first.';
                        return;
                    }
                    window.location.reload();
                });
                const later = document.createElement('button');
                later.type = 'button';
                later.textContent = 'Later';
                later.addEventListener('click', () => {
                    label.textContent = 'Update ready';
                    notice.classList.add('compact');
                    later.hidden = true;
                });
                notice.append(label, button, later);
                document.body.appendChild(notice);
            }
            notice.hidden = false;
        }
        function controllerBuild(worker) {
            return new Promise(resolve => {
                if (!worker || typeof MessageChannel === 'undefined') return resolve(null);
                const channel = new MessageChannel();
                const finish = value => { clearTimeout(timer); channel.port1.close(); resolve(value); };
                const timer = setTimeout(() => finish(null), 1000);
                channel.port1.onmessage = event => finish(event.data);
                try { worker.postMessage('QP_BUILD', [channel.port2]); }
                catch (_) { finish(null); }
            });
        }
        navigator.serviceWorker.addEventListener('controllerchange', async () => {
            if (!controlled) { controlled = true; return; }
            const version = document.querySelector('link[href^="style.css?v="]')?.getAttribute('href')?.match(/v=(\d+)$/)?.[1];
            const incoming = await controllerBuild(navigator.serviceWorker.controller);
            if (version && incoming === 'quickpad-v' + version) return;
            if (document.body) showUpdate();
            else window.addEventListener('DOMContentLoaded', showUpdate, { once: true });
        });

        async function checkForUpdate() {
            if (!registration || checking || document.hidden || !navigator.onLine || Date.now() - lastCheck < 60000) return;
            checking = true;
            lastCheck = Date.now();
            try { await registration.update(); } catch (_) {} finally { checking = false; }
        }
        window.addEventListener('load', async () => {
            try {
                registration = await navigator.serviceWorker.register('./sw.js');
                lastCheck = Date.now();
                document.addEventListener('visibilitychange', checkForUpdate);
                window.addEventListener('online', checkForUpdate);
                setInterval(checkForUpdate, 15 * 60 * 1000);
            } catch (err) { console.warn('SW registration warning:', err); }
        });
    })();
}
