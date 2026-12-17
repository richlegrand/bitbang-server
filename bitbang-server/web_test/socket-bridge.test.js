// The device page's WebSockets through the data channel: SocketBridge, in
// connection.js. The page is played by a fake window that keeps what it is
// posted.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadPage } = require('./load.js');

const {
    SocketBridge,
    SwspChannel,
    STREAM_WINDOW,
    STREAM_WINDOW_UPDATE_AT,
    SWSP_CHUNK_SIZE,
    FLAG_SYN,
    FLAG_MORE,
    FLAG_FIN,
    FLAG_DAT,
} = loadPage();

const settle = () => new Promise((resolve) => setImmediate(resolve));
const decode = (payload) => JSON.parse(new TextDecoder().decode(payload));
const encode = (value) => new TextEncoder().encode(JSON.stringify(value)).buffer;

function session(version, prefix = '') {
    const dc = {
        readyState: 'open',
        bufferedAmount: 0,
        frames: [],
        send(buffer) { this.frames.push(SwspChannel.parseFrame(buffer)); },
        close() { this.readyState = 'closed'; },
    };
    const swsp = new SwspChannel();
    swsp.attach(dc);
    swsp.version = version;
    const sockets = new SocketBridge(swsp, { targetPrefix: () => prefix }, false);
    const page = {
        __bbSocketNonce: 'n1',
        posted: [],
        postMessage(msg, origin) { this.posted.push({ msg, origin }); },
        types() { return this.posted.map((p) => p.msg.type); },
        last() { return this.posted.at(-1).msg; },
    };
    return {
        dc, swsp, sockets, page,
        controls: () => dc.frames.filter((f) => f.streamId === 0).map((f) => decode(f.payload)),
        frames: (streamId) => dc.frames.filter((f) => f.streamId === streamId),
        open(pathname, extra = {}) {
            sockets.onPageMessage({ type: 'ws_open', nonce: 'n1', openId: 'o1', pathname, ...extra }, page);
            return page.posted.findLast((p) => p.msg.type === 'ws_assign').msg.streamId;
        },
        device(streamId, flags, payload) {
            sockets.onFrame({ streamId, flags, payload });
        },
    };
}

test('opening a socket sends its SYN, with the target put back on its path', () => {
    const s = session(4, '/octopi.local');
    const id = s.open('/sockjs/websocket', { cookies: 'a=1' });
    assert.equal(id, 1);
    const [syn] = s.frames(1);
    assert.equal(syn.flags, FLAG_SYN);
    assert.deepEqual(decode(syn.payload), {
        type: 'websocket', pathname: '/octopi.local/sockjs/websocket', cookies: 'a=1',
    });
    // To the page's own origin, and opened only once the device says so.
    assert.deepEqual(s.page.posted, [{
        msg: { type: 'ws_assign', nonce: 'n1', openId: 'o1', streamId: 1 }, origin: 'https://label.bitba.ng',
    }]);
    s.device(1, FLAG_SYN, new ArrayBuffer(0));
    assert.deepEqual(s.page.last(), { type: 'ws_opened', streamId: 1 });
});

test('a socket opened with no channel is refused rather than left waiting', () => {
    const s = session(4);
    s.dc.readyState = 'closed';
    s.open('/ws');
    assert.deepEqual(s.page.types(), ['ws_assign', 'ws_closed']);
    assert.equal(s.page.last().code, 1006);
    assert.equal(s.dc.frames.length, 0);
});

test('a magic path opens a typed stream, its query values parsed as JSON where they can be', () => {
    const s = session(4, '/ignored');
    const id = s.open('/__bitbang/shell?cols=80&cmd=%5B%22bash%22%5D&login=true&name=pi');
    assert.deepEqual(decode(s.frames(id)[0].payload), {
        type: 'shell', cols: 80, cmd: ['bash'], login: true, name: 'pi',
    });
    assert.deepEqual(s.page.types(), ['ws_assign', 'ws_opened']);

    s.open('/__bitbang/');
    assert.deepEqual(s.page.last(), {
        type: 'ws_closed', streamId: 2, code: 1008, reason: 'bitbang: empty type in magic path',
    });
});

test('a message goes out typed and in frame-sized pieces, all but the last marked MORE', async () => {
    const s = session(4);
    const id = s.open('/ws');
    const text = 'x'.repeat(2 * SWSP_CHUNK_SIZE + 100);
    s.sockets.onPageMessage({ type: 'ws_send', streamId: id, isText: true, data: text }, s.page);
    s.sockets.onPageMessage({ type: 'ws_send', streamId: id, isText: false, data: new Uint8Array([1, 2]).buffer }, s.page);
    await settle();

    const data = s.frames(id).slice(1);
    assert.deepEqual(data.map((f) => [f.flags, f.payload.byteLength]), [
        [FLAG_DAT | FLAG_MORE, SWSP_CHUNK_SIZE],
        [FLAG_DAT | FLAG_MORE, SWSP_CHUNK_SIZE],
        [FLAG_DAT, 101],
        [FLAG_DAT, 3],
    ]);
    assert.equal(new Uint8Array(data[0].payload)[0], 0);  // text
    assert.deepEqual(Array.from(new Uint8Array(data[3].payload)), [1, 1, 2]);  // binary
});

test('a page sending faster than the device takes it waits, in order, behind the credit', async () => {
    const s = session(4);
    const id = s.open('/ws');
    const big = new Uint8Array(STREAM_WINDOW).buffer;
    s.sockets.onPageMessage({ type: 'ws_send', streamId: id, isText: false, data: big }, s.page);
    s.sockets.onPageMessage({ type: 'ws_send', streamId: id, isText: true, data: 'after' }, s.page);
    s.sockets.onPageMessage({ type: 'ws_close', streamId: id, code: 4000, reason: 'bye' }, s.page);
    await settle();

    // A window's worth is out; the message's last byte, and everything
    // behind it, waits.
    const sent = () => s.frames(id).slice(1).reduce((n, f) => n + f.payload.byteLength, 0);
    assert.equal(sent(), STREAM_WINDOW);
    // The page hears its close at once, as a real socket's would be.
    assert.deepEqual(s.page.last(), { type: 'ws_closed', streamId: id, code: 4000, reason: 'bye' });

    s.swsp.raiseSendLimit(id, STREAM_WINDOW + 1 + 1 + 5);
    await settle();
    const tail = s.frames(id).slice(-3);
    assert.deepEqual(tail.map((f) => [f.flags, f.payload.byteLength]),
        [[FLAG_DAT, 1], [FLAG_DAT, 6], [FLAG_FIN, 0]]);
    assert.equal(new TextDecoder().decode(tail[1].payload.slice(1)), 'after');
    assert.equal(s.swsp.credit.has(id), false);
});

test('a message in pieces is delivered whole, and its pieces credited as they arrive', () => {
    const s = session(4);
    const id = s.open('/ws');
    s.device(id, FLAG_SYN, new ArrayBuffer(0));

    // A message larger than the window: unless the pieces count as they
    // come, it could never finish. The type byte rides in the first.
    const pieces = STREAM_WINDOW / SWSP_CHUNK_SIZE;
    for (let i = 0; i < pieces; i++) {
        const piece = new Uint8Array(SWSP_CHUNK_SIZE).fill(0x61);  // 'a'
        if (i === 0) piece[0] = 0;  // text
        s.device(id, FLAG_DAT | FLAG_MORE, piece.buffer);
    }
    assert.deepEqual(s.page.types(), ['ws_assign', 'ws_opened']);
    assert.deepEqual(s.controls().map((c) => c.max_bytes), [
        STREAM_WINDOW_UPDATE_AT + STREAM_WINDOW,
        2 * STREAM_WINDOW_UPDATE_AT + STREAM_WINDOW,
    ]);

    s.device(id, FLAG_DAT, new TextEncoder().encode('b').buffer);
    const msg = s.page.last();
    assert.equal(msg.type, 'ws_message');
    assert.equal(msg.data, 'a'.repeat(STREAM_WINDOW - 1) + 'b');
});

test('a binary message arrives as an ArrayBuffer of just its bytes', () => {
    const s = session(4);
    const id = s.open('/ws');
    s.device(id, FLAG_DAT, new Uint8Array([1, 9, 8]).buffer);
    const msg = s.page.last();
    assert.equal(msg.type, 'ws_message');
    assert.ok(msg.data instanceof ArrayBuffer);
    assert.deepEqual(Array.from(new Uint8Array(msg.data)), [9, 8]);
});

test('the device\'s close carries its code and reason, and a bad one reads as 1006', () => {
    const s = session(4);
    const id = s.open('/ws');
    s.device(id, FLAG_FIN, encode({ code: 1001, reason: 'going away' }));
    assert.deepEqual(s.page.last(), { type: 'ws_closed', streamId: id, code: 1001, reason: 'going away' });
    assert.equal(s.sockets.has(id), false);
    assert.equal(s.swsp.credit.has(id), false);

    const other = s.open('/ws');
    s.device(other, FLAG_FIN, new TextEncoder().encode('not json').buffer);
    assert.deepEqual(s.page.last(), { type: 'ws_closed', streamId: other, code: 1006, reason: '' });
});

test('a magic stream passes bytes through, and its FIN payload is the close reason', () => {
    const s = session(4);
    const id = s.open('/__bitbang/fileops');
    s.device(id, FLAG_SYN, encode({ error: 'no such file' }));
    assert.deepEqual(s.page.last(), { type: 'ws_message', streamId: id, data: '{"error":"no such file"}' });
    s.device(id, FLAG_DAT, new Uint8Array([0, 1, 2]).buffer);
    assert.deepEqual(Array.from(new Uint8Array(s.page.last().data)), [0, 1, 2]);
    s.device(id, FLAG_FIN, encode({ status: 0 }));
    assert.deepEqual(s.page.last(), { type: 'ws_closed', streamId: id, code: 1000, reason: '{"status":0}' });
});

test('a reset or a lost channel closes the page\'s sockets', () => {
    const s = session(4);
    const a = s.open('/ws');
    const b = s.open('/ws');
    s.sockets.onReset(a, 'target closed');
    assert.deepEqual(s.page.last(), { type: 'ws_closed', streamId: a, code: 1011, reason: 'target closed' });

    s.sockets.closeAll();
    assert.deepEqual(s.page.last(), { type: 'ws_closed', streamId: b, code: 1006, reason: '' });
    assert.equal(s.sockets.has(b), false);
});

test('a ws_open from a page the frame has left opens nothing, and isn\'t answered', () => {
    const s = session(4);
    s.page.__bbSocketNonce = 'n2';  // the next page has taken over
    s.sockets.onPageMessage({ type: 'ws_open', nonce: 'n1', openId: 1, pathname: '/ws' }, s.page);
    s.sockets.onPageMessage({ type: 'ws_open', openId: 1, pathname: '/ws' }, s.page);
    assert.deepEqual(s.page.posted, []);
    assert.equal(s.dc.frames.length, 0);
});

test('a page\'s load ends the streams an earlier page opened, and keeps its own', async () => {
    const s = session(4);
    s.page.document = 'old';
    const gone = s.open('/ws');
    s.page.document = 'new';
    const kept = s.open('/ws');
    s.sockets.closeGone('new');
    await settle();
    assert.equal(s.sockets.has(gone), false);
    assert.equal(s.sockets.has(kept), true);
    assert.deepEqual(s.frames(gone).map((f) => f.flags), [FLAG_SYN, FLAG_FIN]);
});
