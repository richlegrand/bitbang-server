/**
 * BitBang WebSocket Shim
 *
 * Replaces the browser's WebSocket with an implementation that tunnels
 * over the BitBang SWSP data channel. Loaded into the device iframe
 * before the app's own scripts.
 *
 * Communication with the parent -- the connection frame, same origin as this
 * page -- uses postMessage. The whole vocabulary, with SocketBridge in
 * connection.js as the other end:
 *
 *   iframe -> parent  ws_open    { nonce, openId, pathname, cookies }
 *                     ws_send    { streamId, data, isText }
 *                     ws_close   { streamId, code, reason }
 *   parent -> iframe  ws_assign  { nonce, openId, streamId }
 *                     ws_opened  { streamId }
 *                     ws_message { streamId, data }
 *                     ws_closed  { streamId, code, reason }
 */

(function() {
    const NativeWebSocket = window.WebSocket;
    const parent = window.parent;
    // The connection frame is this page's own origin. Addressed to it, so a
    // page framed anywhere else posts its sockets to no one.
    const ORIGIN = location.origin;

    // Sockets the connection frame has given a stream, by streamId.
    const sockets = new Map();

    // Sockets waiting for their stream, by an id this file mints. ws_open
    // carries the id and ws_assign echoes it, so each assignment finds the
    // socket that asked for it, even with two opened to one path.
    const opening = new Map();
    let nextOpenId = 1;

    // This page load's own id, sent with every ws_open and echoed in
    // ws_assign. The frame's window outlives its pages and openIds restart
    // at 1 on each, so without it an answer meant for the previous page
    // could land on a socket of this one. The connection frame reads it here
    // too, to tell this page's ws_open from one its predecessor left behind.
    const NONCE = Array.from(crypto.getRandomValues(new Uint32Array(2)),
        (n) => n.toString(36)).join('-');
    Object.defineProperty(window, '__bbSocketNonce', { value: NONCE });

    // askPort in runtime-common.js, which a device page can't load: post msg
    // to target with a port for the answer, and resolve with the answer's
    // data, or with fallback if the post fails or nothing answers in time.
    function askPort(target, msg, timeoutMs, fallback) {
        if (!target) return Promise.resolve(fallback);
        return new Promise((resolve) => {
            const ch = new MessageChannel();
            const timer = setTimeout(() => resolve(fallback), timeoutMs);
            ch.port1.onmessage = (e) => {
                clearTimeout(timer);
                resolve(e.data);
            };
            try {
                target.postMessage(msg, [ch.port2]);
            } catch (e) {
                clearTimeout(timer);
                resolve(fallback);
            }
        });
    }

    // Ask the worker for the current cookie header for a given path. Its jar
    // is the source of truth; document.cookie is a best-effort mirror. The
    // worker serves this origin's one device, so the path is all it needs.
    function getCookiesFromSW(path) {
        return askPort(navigator.serviceWorker?.controller,
            { type: 'get_cookies', path }, 1000, null)
            .then((data) => data?.cookies || '');
    }

    // Messages from the connection frame.
    window.addEventListener('message', (event) => {
        if (event.source !== parent) return;
        const { type, nonce, openId, streamId, data, code, reason } = event.data || {};

        if (type === 'ws_assign') {
            if (nonce !== NONCE) return;
            const ws = opening.get(openId);
            if (!ws) return;
            opening.delete(openId);
            log('ws_assign received, streamId=' + streamId);
            // Closed while it waited: the app has already had its close
            // event, so all that's left is to give the stream back.
            if (ws._readyState === NativeWebSocket.CLOSED) {
                parent.postMessage({ type: 'ws_close', streamId, code: 1000, reason: '' }, ORIGIN);
                return;
            }
            ws._streamId = streamId;
            sockets.set(streamId, ws);
            return;
        }

        const ws = sockets.get(streamId);
        if (!ws) return;

        if (type === 'ws_opened') {
            log('ws_opened, streamId=' + streamId);
            ws._readyState = NativeWebSocket.OPEN;
            fire(ws, new Event('open'));
        } else if (type === 'ws_message') {
            // Binary comes from the connection frame as an ArrayBuffer. A real
            // WebSocket hands it over as a Blob unless binaryType says
            // otherwise.
            const msg = data instanceof ArrayBuffer && ws.binaryType !== 'arraybuffer'
                ? new Blob([data]) : data;
            fire(ws, new MessageEvent('message', { data: msg }));
        } else if (type === 'ws_closed') {
            log('ws_closed, streamId=' + streamId, 'code=' + code);
            sockets.delete(streamId);
            ws._readyState = NativeWebSocket.CLOSED;
            fire(ws, new CloseEvent('close', { code: code || 1000, reason: reason || '', wasClean: true }));
        }
    });

    function fire(ws, evt) {
        ws.dispatchEvent(evt);
        const handler = ws['on' + evt.type];
        if (handler) handler.call(ws, evt);
    }

    // A socket closed before it opened fails, as a real one does: error,
    // then close with 1006. Fired a tick later, since close() never runs
    // the app's handlers from inside itself.
    function failLater(ws) {
        ws._readyState = NativeWebSocket.CLOSED;
        setTimeout(() => {
            fire(ws, new Event('error'));
            fire(ws, new CloseEvent('close', { code: 1006, reason: '', wasClean: false }));
        }, 0);
    }

    // A copy of binary data's bytes, taken at send() time as a real
    // WebSocket does, so a page that reuses or transfers its buffer right
    // after sending still sends what it meant. A view is copied from its own
    // window on the buffer. A Blob can only be read later, so it stays as is.
    function snapshot(data) {
        if (ArrayBuffer.isView(data)) {
            return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        }
        if (data instanceof ArrayBuffer) return data.slice(0);
        return data;
    }

    function log(msg, ...args) {
        if (!window.__bbDebug) return;
        console.log('[ws-shim] ' + msg, ...args);
    }

    class BitBangWebSocket extends EventTarget {
        constructor(url) {
            super();
            log('constructed', url);

            this.onopen = null;
            this.onmessage = null;
            this.onclose = null;
            this.onerror = null;
            this.binaryType = 'blob';
            this._readyState = NativeWebSocket.CONNECTING;

            // The device path. This origin is the device's, so a page's
            // ws://<here>/path is just /path; the connection frame adds a
            // proxied app's target.
            let pathname;
            try {
                const parsed = new URL(url, window.location.href);
                pathname = parsed.pathname + parsed.search;
            } catch (e) {
                pathname = url;
            }

            this.url = url;

            // Ask the connection frame for a stream; ws_assign answers with its id.
            // Cookies come from the SW jar (canonical) instead of document.cookie,
            // which can be stale after AJAX Set-Cookie responses. A socket
            // closed during that wait never asks at all.
            const openId = nextOpenId++;
            getCookiesFromSW(pathname).then((cookies) => {
                if (this._readyState === NativeWebSocket.CLOSED) return;
                opening.set(openId, this);
                log('ws_open posted', pathname, 'cookies.len=' + cookies.length);
                parent.postMessage({ type: 'ws_open', nonce: NONCE, openId, pathname, cookies }, ORIGIN);
            });
        }

        get readyState() { return this._readyState; }

        send(data) {
            if (this._readyState !== NativeWebSocket.OPEN) {
                throw new DOMException('WebSocket is not open', 'InvalidStateError');
            }
            const isText = typeof data === 'string';
            const streamId = this._streamId;
            const bytes = isText ? data : snapshot(data);
            this._post(async () => ({
                type: 'ws_send', streamId, isText,
                data: bytes instanceof Blob ? await bytes.arrayBuffer() : bytes,
            }));
        }

        // Post to the connection frame behind anything already on its way. A Blob
        // takes a turn to read, and a send or close after it must wait. A
        // Blob that can't be read fails the socket, as a real one would,
        // rather than leave a gap in the stream.
        _post(make, evenIfBroken = false) {
            this._outbox = (this._outbox || Promise.resolve())
                .then(() => (this._broken && !evenIfBroken) ? null : make())
                .then((msg) => { if (msg) parent.postMessage(msg, ORIGIN); })
                .catch((e) => {
                    log('send failed', e);
                    this._broken = true;
                    this.close(1011, 'send failed');
                });
        }

        close(code, reason) {
            if (this._readyState === NativeWebSocket.CLOSING ||
                this._readyState === NativeWebSocket.CLOSED) return;
            if (this._readyState === NativeWebSocket.CONNECTING) {
                // A stream already assigned is given back now. One not yet
                // assigned is given back by ws_assign, which finds the
                // socket CLOSED.
                if (this._streamId !== undefined) {
                    sockets.delete(this._streamId);
                    parent.postMessage({ type: 'ws_close', streamId: this._streamId,
                                         code: 1000, reason: '' }, ORIGIN);
                }
                failLater(this);
                return;
            }
            // Open: the connection frame answers with ws_closed, and that fires close.
            this._readyState = NativeWebSocket.CLOSING;
            const msg = {
                type: 'ws_close',
                streamId: this._streamId,
                code: code || 1000,
                reason: reason || ''
            };
            this._post(() => msg, true);
        }

        // Sends are posted to the connection frame, held here only while a
        // Blob is read, so bufferedAmount stays 0. No subprotocol or
        // extension is negotiated with the device, and '' is what a real
        // WebSocket reports when none is.
        get bufferedAmount() { return 0; }
        get protocol() { return ''; }
        get extensions() { return ''; }

        // Standard WebSocket constants
        static get CONNECTING() { return 0; }
        static get OPEN() { return 1; }
        static get CLOSING() { return 2; }
        static get CLOSED() { return 3; }
    }

    // A real WebSocket has the constants on instances too, and
    // `ws.readyState === ws.OPEN` is how a lot of code checks.
    for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
        Object.defineProperty(BitBangWebSocket.prototype, name,
            { value: BitBangWebSocket[name], enumerable: true });
    }

    window.WebSocket = BitBangWebSocket;
})();
