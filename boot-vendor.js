/* QuickPad vendor loader.
 *
 * All libraries are served from this origin and pinned with subresource
 * integrity. Chromium refuses an integrity check on file:// (the response is
 * not CORS-enabled), so a page opened straight from disk loads the same local
 * files without the pin and works as before. Over http(s) every vendor file,
 * sync-engine.js and qp-crypto.js is verified before it executes.
 *
 * The hash list must be regenerated if any pinned file in vendor/, sync-engine.js or qp-crypto.js changes.
 */
(function () {
    'use strict';

    var SCRIPTS = [
        { src: 'vendor/firebase-app-compat.js', sri: 'sha384-AQ3POAMqIhwS81FrUH95ekxqBZHeP5tG2JfEL3+7GuTtfRLWnrRh32UxwzM+//A9' },
        { src: 'vendor/firebase-firestore-compat.js', sri: 'sha384-qn4Jh88HhJA8dplNQyGjOh9OGI4izVhrfj/qIFgaKcdgOE06pXqIKGlsCILZcLAC' },
        { src: 'vendor/crypto-js.min.js', sri: 'sha384-S3wQ/l0OsbJoFeJC81UIr3JOlx/OzNJpRt1bV+yhpWQxPAahfpQtpxBSfn+Isslc' },
        { src: 'vendor/marked.min.js', sri: 'sha384-/TQbtLCAerC3jgaim+N78RZSDYV7ryeoBCVqTuzRrFec2akfBkHS7ACQ3PQhvMVi' },
        { src: 'vendor/purify.min.js', sri: 'sha384-nszIONF2FGC59kn+pPFaRa6WUNGwsZgXZiJxJwQbym+TzcH7smolUviLgpPbNx7V' },
        { src: 'vendor/highlight.min.js', sri: 'sha384-F/bZzf7p3Joyp5psL90p/p89AZJsndkSoGwRpXcZhleCWhd8SnRuoYo4d0yirjJp' },
        { src: 'vendor/katex/katex.min.js', sri: 'sha384-XjKyOOlGwcjNTAIQHIpgOno0Hl1YQqzUOEleOLALmuqehneUG+vnGctmUb0ZY0l8' },
        { src: 'vendor/katex/auto-render.min.js', sri: 'sha384-+VBxd3r6XgURycqtZ117nYw44OOcIax56Z4dCRWbxyPt0Koah1uHoK0o4+/RRE05' },
        { src: 'qp-crypto.js', sri: 'sha384-lisqdu1I5Gx7GK9uTb0ESmH8fCDsj5vhxZPexkDHZMUBFpw+rL0mXXLksk0pUNAv' },
        { src: 'sync-engine.js', sri: 'sha384-24qkCck2r5EvxVxPoVa1W/vmscBoXEaOwJ74SFOpjm/FkADN+PZTG5jRrMHAg2i/' },
        { src: 'app.js?v=183', sri: null },
        // Loaded on demand by app.js (mermaid diagrams, .pdf and .docx import).
        { src: 'vendor/mermaid.min.js', sri: 'sha384-WmdflGW9aGfoBdHc4rRyWzYuAjEmDwMdGdiPNacbwfGKxBW/SO6guzuQ76qjnSlr', lazy: true },
        { src: 'vendor/pdf.min.js', sri: 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e', lazy: true },
        { src: 'vendor/mammoth.browser.min.js', sri: 'sha384-nFoSjZIoH3CCp8W639jJyQkuPHinJ2NHe7on1xvlUA7SuGfJAfvMldrsoAVm6ECz', lazy: true }
    ];

    var enforceSri = location.protocol !== 'file:';
    var head = document.head || document.documentElement;

    // app.js reads this map so on-demand libraries get the same pin as the eager ones.
    var HASHLIST = {};
    for (var n = 0; n < SCRIPTS.length; n++) {
        if (SCRIPTS[n].sri) HASHLIST[SCRIPTS[n].src] = SCRIPTS[n].sri;
    }
    window.QP_VENDOR_SRI = enforceSri ? HASHLIST : {};

    for (var i = 0; i < SCRIPTS.length; i++) {
        (function (entry) {
            if (entry.lazy) return;
            var script = document.createElement('script');
            script.async = false; // keep execution order while fetching in parallel
            script.src = entry.src;
            if (enforceSri && entry.sri) script.integrity = entry.sri;
            script.onerror = function () {
                // app.js fails closed when a dependency is missing; report and continue.
                try { console.error('QuickPad: failed to load ' + entry.src); } catch (e) {}
            };
            head.appendChild(script);
        })(SCRIPTS[i]);
    }
})();
