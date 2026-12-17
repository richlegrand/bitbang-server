/**
 * BitBang device shim
 *
 * Injected ahead of every device page in a device origin, by the label worker
 * (label-sw.js), before the page's own scripts. See
 * bitbang-docs/device-origins.md. What survives of xhr-shim.js, which existed
 * mostly to hide that device pages shared bitba.ng's origin -- prefix
 * rewriting, prefix stripping -- and none of that applies here: this origin is
 * the device's, and a page's /api/... is already the right URL.
 *
 * What is left:
 *   1. The document.cookie mirror of the worker's cookie jar.
 *   2. Sync XHR forced to async (a sync XHR bypasses the service worker, so it
 *      could never reach the device).
 *   3. Links and window.open that would leave the frame for a new tab, sent to
 *      bitba.ng's page instead (bb-open), which opens /<uid>#<code><path> -- an
 *      ordinary bitba.ng page with its own connection. A label URL opened
 *      top-level has nothing to connect with (label.go).
 *   4. The label worker kept in place: a page's own worker registration is a
 *      no-op, and unregistering ours is refused.
 *   5. Moves within the page (pushState, a hash write, back) told to the
 *      connection frame (bb-location), so bitba.ng's address bar follows.
 *
 * None of this is a security boundary. Device script can undo any of it, and
 * nothing it gains by doing so reaches past its own device.
 */

(function() {
    // Only in a device origin's content frame. A label host serves this file
    // to nothing else, but a copy loaded anywhere else has nothing to do.
    if (window.parent === window) return;

    // -- Cookie sync ---------------------------------------------------------
    //
    // The service worker's jar is the truth about cookies: it is what goes out
    // on requests to the device, and it is persisted. document.cookie is a
    // mirror, kept so app code that reads cookies directly -- a CSRF token, a
    // preference -- sees current values. Three things write the mirror: the
    // jar the service worker hands this file in its preamble, X-BB-Set-Cookie on
    // each fetch or XHR response, and a broadcast from the service worker
    // whenever the jar changes, which is what keeps other tabs current.
    //
    // One rule makes that safe: a mirror never writes back. The setter further
    // down forwards writes to the jar, because the app writing document.cookie
    // is a real change the jar has to hear about -- but mirror writes go round
    // it (mirrorCookie). Otherwise the jar would hear every mirrored cookie
    // back as an app write, and the broadcast carries the whole jar.
    //
    // The mirror is kept here, in this page, and document.cookie reads it --
    // never the browser's own document.cookie. That one holds whatever any
    // page on bitba.ng set with Domain=bitba.ng ("cookie tossing"): another
    // device's page could plant a value there for this device's page to read.
    // What this page reads comes only from this device's jar and this page's
    // own writes. (WebKit also refuses document.cookie in a label frame until
    // the label host has been visited top-level, which it never is; the mirror
    // was first kept here for that.)
    //
    // A list of { name, value, path, expires }, one per name and path, as in
    // the worker's jar. The mirror is a convenience for app
    // code that reads cookies itself; requests carry the jar's cookies
    // whatever happens here.

    var nativeCookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    // The mirror, as the jar holds its cookies: one per name and path, a
    // rewritten one moved to the end.
    var shadow = [];

    // Whether document.cookie below reads the mirror. Where it can't be
    // installed, document.cookie stays native and the mirror is written there,
    // as it always was before.
    var overridden = false;

    // The jar's rules, as label-sw.js's parseCookie, storeCookies and
    // getCookieHeader apply them; this file can't load that one, so keep the
    // two in step. Name and value are kept untrimmed, a cookie is keyed by
    // name and path, an invalid Max-Age is ignored, Max-Age beats Expires,
    // the lifetime is capped at 400 days, an empty or "" value deletes, a
    // path matches at a '/' boundary, and longer paths are read first.
    var MAX_COOKIE_LIFETIME_MS = 400 * 24 * 60 * 60 * 1000;

    function shadowSet(str) {
        var parts = String(str).split(';');
        var nameValue = parts[0].trim();
        var eq = nameValue.indexOf('=');
        if (eq < 0) return;
        var name = nameValue.slice(0, eq);
        var value = nameValue.slice(eq + 1);
        var path = '/', expires = null;
        for (var i = 1; i < parts.length; i++) {
            var a = parts[i].trim(), ae = a.indexOf('=');
            var k = (ae < 0 ? a : a.slice(0, ae)).trim().toLowerCase();
            var v = ae < 0 ? undefined : a.slice(ae + 1).trim();
            if (k === 'path') {
                path = v || '/';
            } else if (k === 'max-age') {
                var sec = parseInt(v, 10);
                if (!isNaN(sec)) expires = Date.now() + sec * 1000;
            } else if (k === 'expires' && expires === null) {
                var t = new Date(v).getTime();
                if (!isNaN(t)) expires = t;
            }
        }
        if (expires !== null) expires = Math.min(expires, Date.now() + MAX_COOKIE_LIFETIME_MS);
        for (var j = 0; j < shadow.length; j++) {
            if (shadow[j].name === name && shadow[j].path === path) {
                shadow.splice(j, 1);
                break;
            }
        }
        if (value === '' || value === '""' || (expires !== null && expires <= Date.now())) return;
        shadow.push({ name: name, value: value, path: path, expires: expires });
    }

    function pathMatches(here, path) {
        if (here.indexOf(path) !== 0) return false;
        if (path.charAt(path.length - 1) === '/') return true;
        var rest = here.slice(path.length);
        return rest === '' || rest.charAt(0) === '/';
    }

    function shadowGet() {
        var now = Date.now(), here = location.pathname;
        var valid = shadow.filter(function(c) {
            return (c.expires === null || c.expires > now) && pathMatches(here, c.path);
        });
        // Stable, so cookies of one path length stay in the order they were set.
        valid.sort(function(a, b) { return b.path.length - a.path.length; });
        return valid.map(function(c) { return c.name + '=' + c.value; }).join('; ');
    }

    // Write the mirror without forwarding. Where the forwarding accessor could
    // not be installed, document.cookie is native, so the mirror goes there.
    function mirrorCookie(str) {
        if (overridden) shadowSet(str);
        else document.cookie = str;
    }

    // The worker renames device-set Set-Cookie headers to X-BB-Set-Cookie (a
    // worker can't put Set-Cookie on a response it builds). We mirror them
    // into document.cookie *synchronously in the same .then chain / event-loop
    // tick* as the response arrives -- guaranteeing app code that reads
    // document.cookie immediately after a fetch/XHR sees the fresh value.
    function applyCookieHeader(headerValue) {
        if (!headerValue) return;
        try {
            var list = JSON.parse(headerValue);
            for (var i = 0; i < list.length; i++) {
                mirrorCookie(list[i]);
            }
        } catch (e) {}
    }

    // Forward the app's own writes to the worker so the jar hears app-side
    // changes (preferences, JS-set tokens), and answer reads from the mirror.
    // Installed before anything fills the mirror, so mirrorCookie knows where
    // to write.
    try {
        if (nativeCookie && nativeCookie.configurable) {
            Object.defineProperty(document, 'cookie', {
                get: function() { return shadowGet(); },
                set: function(value) {
                    shadowSet(value);
                    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
                    if (sw) sw.postMessage({ type: 'cookie_write', value: String(value) });
                },
                configurable: true,
            });
            overridden = true;
        }
    } catch (e) {}

    // The jar as it stood when this page was served, from the worker's
    // preamble. Written with mirrorCookie, so none of it echoes back.
    var initial = window.__bbCookies;
    if (initial && initial.length) {
        for (var ci = 0; ci < initial.length; ci++) mirrorCookie(initial[ci]);
    }

    // The broadcast. A BroadcastChannel is per origin, so only this device's
    // pages hear it. Strings ready to write (mirrorStrings in label-sw.js),
    // expiry included, so the mirror is faithful as well as harmless.
    try {
        var cookieChannel = new BroadcastChannel('bitbang-cookies');
        cookieChannel.onmessage = function(event) {
            var cookies = (event.data && event.data.cookies) || [];
            for (var i = 0; i < cookies.length; i++) {
                if (typeof cookies[i] === 'string') mirrorCookie(cookies[i]);
            }
        };
    } catch (e) {}

    // -- Patch XMLHttpRequest ------------------------------------------------

    // Wrap the constructor so our readystatechange listener registers before
    // any app code can attach its own. Listeners fire in registration order,
    // so ours runs first -- document.cookie is fresh by the time the app's
    // handler reads it.
    var OrigXHR = window.XMLHttpRequest;
    function WrappedXHR() {
        var xhr = new OrigXHR();
        xhr.addEventListener('readystatechange', function() {
            if (xhr.readyState === 4) {
                applyCookieHeader(xhr.getResponseHeader('X-BB-Set-Cookie'));
            }
        });
        return xhr;
    }
    WrappedXHR.prototype = OrigXHR.prototype;
    WrappedXHR.UNSENT = 0;
    WrappedXHR.OPENED = 1;
    WrappedXHR.HEADERS_RECEIVED = 2;
    WrappedXHR.LOADING = 3;
    WrappedXHR.DONE = 4;
    window.XMLHttpRequest = WrappedXHR;

    var origOpen = OrigXHR.prototype.open;
    OrigXHR.prototype.open = function(method, url) {
        // Force async=true. Sync XHR bypasses the service worker entirely
        // (per spec), so it can never reach the WebRTC data channel. Most
        // apps (including jQuery with async:false) handle async responses
        // via callbacks and work fine either way.
        if (arguments.length > 2 && arguments[2] === false) {
            arguments[2] = true;
        }
        return origOpen.apply(this, arguments);
    };

    // -- Patch fetch ---------------------------------------------------------

    var origFetch = window.fetch;
    if (origFetch) {
        window.fetch = function(input, init) {
            // Our .then runs before the caller's, so document.cookie is
            // synced before any app handler sees the response.
            return origFetch.call(this, input, init).then(function(response) {
                applyCookieHeader(response.headers.get('X-BB-Set-Cookie'));
                return response;
            });
        };
    }

    // -- Keep the label worker -----------------------------------------------
    //
    // An app that registers a worker of its own would fail anyway -- a label
    // host serves no script but ours, so the browser rejects the registration
    // -- but an app may treat that failure as fatal. It is told it worked, and
    // gets the label worker's registration. Unregistering the label worker,
    // a routine "clear out stale workers" at app startup, is refused the same
    // way: without it, nothing on this origin reaches the device until the
    // connection frame registers it again.
    if (navigator.serviceWorker) {
        navigator.serviceWorker.register = function(scriptURL) {
            console.log('[bitBang]Ignored a service worker registration from the device page:', scriptURL);
            return Promise.resolve(navigator.serviceWorker.ready);
        };
    }
    var Registration = window.ServiceWorkerRegistration;
    if (Registration && Registration.prototype.unregister) {
        var origUnregister = Registration.prototype.unregister;
        Registration.prototype.unregister = function() {
            var w = this.active || this.waiting || this.installing;
            if (w && new URL(w.scriptURL).pathname === '/__bitbang__/label-sw.js') {
                console.log('[bitBang]Refused to unregister the bitBang worker');
                return Promise.resolve(true);
            }
            return origUnregister.apply(this, arguments);
        };
    }

    // -- New tabs ------------------------------------------------------------
    //
    // A page of this origin opened in a tab of its own has no connection: the
    // connection belongs to bitba.ng's page, which holds the code. So whatever
    // would open one -- a target=_blank link, a ctrl- or middle-click, a
    // window.open -- is sent to bitba.ng's page as a path, and it opens
    // /<uid>#<code><path>, a full bitba.ng page with its own connection. The
    // connection frame relays it (bb-open), adding a proxied app's target.
    //
    // Links elsewhere -- another site -- open as they always would.
    //
    // What can't be caught -- "Open link in new tab" from the context menu,
    // dragging a link to the tab bar -- lands on a label URL top-level, which
    // gets a page saying to open the device from its link.

    function samePath(href) {
        try {
            var u = new URL(href, location.href);
            if (u.origin !== location.origin) return null;
            return u.pathname + u.search + u.hash;
        } catch (e) {
            return null;
        }
    }

    function openViaBitbang(path) {
        window.parent.postMessage({ type: 'bb-open', path: path, newTab: true }, location.origin);
    }

    var origWindowOpen = window.open;
    window.open = function(url, target, features) {
        var t = (target || '_blank').toLowerCase();
        // Into this frame or a named frame of the page: an ordinary
        // navigation, which the worker serves.
        if (t === '_self' || t === '_parent' || t === '_top' ||
            (t !== '_blank' && t.charAt(0) !== '_')) {
            return origWindowOpen.apply(window, arguments);
        }
        var path = samePath(url === undefined || url === '' ? 'about:blank' : url);
        if (path === null) return origWindowOpen.apply(window, arguments);
        openViaBitbang(path);
        // There is no window to hand back: the new tab is bitba.ng's, and
        // another origin's. An app that uses the return value only to check
        // the popup wasn't blocked is told it was.
        return null;
    };

    // The link a click landed on, if it is one.
    function linkOf(event) {
        var el = event.target;
        while (el && el.nodeType === 1) {
            if ((el.tagName === 'A' || el.tagName === 'AREA') && el.hasAttribute('href')) return el;
            el = el.parentNode;
        }
        return null;
    }

    function onLinkActivate(event) {
        if (event.defaultPrevented) return;
        var a = linkOf(event);
        if (!a || a.hasAttribute('download')) return;
        var newTab = event.type === 'auxclick'
            ? event.button === 1
            : (event.button === 0 && (event.ctrlKey || event.metaKey || event.shiftKey
                || (a.target || '').toLowerCase() === '_blank'));
        if (!newTab) return;
        var path = samePath(a.href);
        if (path === null) return;
        event.preventDefault();
        openViaBitbang(path);
    }

    // Bubble phase, on window: after the app's own handlers, so an app that
    // handles the click itself (and prevents the default) is left alone, as
    // the browser would leave it. An app that stops propagation without
    // preventing the default gets the browser's new tab, and the label URL's
    // "open from your link" page.
    window.addEventListener('click', onLinkActivate);
    window.addEventListener('auxclick', onLinkActivate);

    // -- The address ---------------------------------------------------------
    //
    // bitba.ng's address bar follows this frame, so refresh and bookmarks
    // land back on the same page. The connection frame reports where the
    // frame is on every load (ContentFrame.report); a move within the page
    // is told it here, as bb-location, and it reads the address itself.
    //
    // hashchange and popstate cover hash writes and back/forward. A router
    // moves with history.pushState and replaceState, which fire neither, so
    // those are wrapped too -- here, before the page's own scripts run. The
    // connection frame used to wrap them on load, which missed a router that
    // had already kept its own reference to pushState, as a bundled one may:
    // it moved, and the address bar stayed where it was.
    function moved() {
        try { window.parent.postMessage({ type: 'bb-location' }, location.origin); } catch (e) {}
    }
    window.addEventListener('hashchange', moved);
    window.addEventListener('popstate', moved);
    ['pushState', 'replaceState'].forEach(function(m) {
        var orig = history[m];
        if (typeof orig !== 'function') return;
        history[m] = function() {
            var r = orig.apply(this, arguments);
            moved();
            return r;
        };
    });
})();
