// The browser's side of SWSP v4 flow control: StreamCredit and SwspChannel,
// in connection.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadPage } = require('./load.js');

const {
    StreamCredit,
    SwspChannel,
    SWSP_VERSION,
    STREAM_WINDOW,
    STREAM_WINDOW_UPDATE_AT,
    SWSP_CHUNK_SIZE,
    FLAG_SYN,
    FLAG_MORE,
    FLAG_FIN,
    FLAG_DAT,
    globals,
} = loadPage();

// Lets every queued promise reaction run.
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A data channel that keeps what is sent on it, parsed.
function fakeDataChannel() {
    return {
        readyState: 'open',
        bufferedAmount: 0,
        frames: [],
        send(buffer) { this.frames.push(SwspChannel.parseFrame(buffer)); },
        close() { this.readyState = 'closed'; },
    };
}

// A channel on an open transport, running `version`.
function channel(version) {
    const dc = fakeDataChannel();
    const swsp = new SwspChannel();
    swsp.attach(dc);
    swsp.version = version;
    return { swsp, dc };
}

function controls(dc) {
    return dc.frames
        .filter((f) => f.streamId === 0)
        .map((f) => JSON.parse(new TextDecoder().decode(f.payload)));
}

function frame(streamId, flags, byteLength) {
    return { streamId, flags, payload: new ArrayBuffer(byteLength) };
}

// A whole window's worth of data frames, each as large as a frame gets.
function windowOfFrames(flags = FLAG_DAT) {
    const frames = [];
    for (let n = 0; n < STREAM_WINDOW; n += SWSP_CHUNK_SIZE) {
        frames.push([flags, new Uint8Array(SWSP_CHUNK_SIZE)]);
    }
    return frames;
}

// Spend a stream's initial window.
async function spendWindow(swsp, streamId) {
    for (const [flags, payload] of windowOfFrames()) {
        assert.equal(await swsp.sendOnStream(streamId, flags, payload), true);
    }
}

test('the constants are the protocol\'s', () => {
    // swsp.md section 6, and the Go side's internal/protocol/swsp.go: these
    // have to agree with every listener, so they are not tuning.
    assert.equal(SWSP_VERSION, 4);
    assert.equal(STREAM_WINDOW, 1024 * 1024);
    assert.equal(STREAM_WINDOW_UPDATE_AT, STREAM_WINDOW / 2);
    assert.equal(SWSP_CHUNK_SIZE, 16384);
    assert.deepEqual([FLAG_DAT, FLAG_SYN, FLAG_MORE, FLAG_FIN], [0, 1, 2, 4]);
});

// -- The frame ---------------------------------------------------------------

test('a frame is a little-endian header and the payload', () => {
    const buffer = SwspChannel.createFrame(0x01020304, FLAG_SYN | FLAG_FIN, new Uint8Array([7, 8, 9]));
    assert.deepEqual(Array.from(new Uint8Array(buffer)),
        [4, 3, 2, 1, 5, 0, 3, 0, 7, 8, 9]);
});

test('a frame round-trips strings, buffers and views', () => {
    const text = SwspChannel.parseFrame(SwspChannel.createFrame(3, FLAG_SYN, '{"é":1}'));
    assert.equal(text.streamId, 3);
    assert.equal(text.flags, FLAG_SYN);
    assert.equal(new TextDecoder().decode(text.payload), '{"é":1}');

    const raw = SwspChannel.parseFrame(SwspChannel.createFrame(4, FLAG_DAT, new Uint8Array([1, 2]).buffer));
    assert.deepEqual(Array.from(new Uint8Array(raw.payload)), [1, 2]);

    // A view sends its own bytes, not its whole buffer: the WebSocket path
    // hands subarrays of a larger message.
    const whole = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const view = SwspChannel.parseFrame(SwspChannel.createFrame(5, FLAG_MORE, whole.subarray(2, 4)));
    assert.deepEqual(Array.from(new Uint8Array(view.payload)), [2, 3]);

    const empty = SwspChannel.parseFrame(SwspChannel.createFrame(6, FLAG_FIN, new Uint8Array(0)));
    assert.equal(empty.payload.byteLength, 0);
});

test('a parsed payload is its own copy', () => {
    const buffer = SwspChannel.createFrame(1, FLAG_DAT, new Uint8Array([1, 2, 3]));
    const { payload } = SwspChannel.parseFrame(buffer);
    new Uint8Array(buffer)[8] = 99;
    assert.deepEqual(Array.from(new Uint8Array(payload)), [1, 2, 3]);
});

// -- StreamCredit --------------------------------------------------------------

test('the SYN opens a window in each direction', async () => {
    const credit = new StreamCredit();
    assert.equal(await credit.reserve(STREAM_WINDOW), true);

    let released = null;
    credit.reserve(1).then((ok) => { released = ok; });
    await settle();
    assert.equal(released, null);

    credit.raiseSendLimit(STREAM_WINDOW + 1);
    await settle();
    assert.equal(released, true);
});

test('a raised limit lets waiting senders through in order, as far as it goes', async () => {
    const credit = new StreamCredit();
    await credit.reserve(STREAM_WINDOW);
    const order = [];
    credit.reserve(10).then(() => order.push('a'));
    credit.reserve(10).then(() => order.push('b'));
    await settle();

    credit.raiseSendLimit(STREAM_WINDOW + 15);
    await settle();
    assert.deepEqual(order, ['a']);

    credit.raiseSendLimit(STREAM_WINDOW + 20);
    await settle();
    assert.deepEqual(order, ['a', 'b']);
});

test('limits are cumulative: a late or repeated update grants nothing', async () => {
    const credit = new StreamCredit();
    credit.raiseSendLimit(STREAM_WINDOW + 100);
    credit.raiseSendLimit(STREAM_WINDOW + 100);
    credit.raiseSendLimit(STREAM_WINDOW);
    assert.equal(credit.sendLimit, STREAM_WINDOW + 100);
    assert.equal(await credit.reserve(STREAM_WINDOW + 100), true);

    let released = null;
    credit.reserve(1).then((ok) => { released = ok; });
    credit.raiseSendLimit(STREAM_WINDOW + 50);
    await settle();
    assert.equal(released, null);
});

test('closing releases waiting senders, and refuses later ones', async () => {
    const credit = new StreamCredit();
    await credit.reserve(STREAM_WINDOW);
    const waiting = credit.reserve(1);
    credit.close();
    assert.equal(await waiting, false);
    assert.equal(await credit.reserve(0), false);
});

test('receive credit is returned a half window at a time, as a cumulative limit', () => {
    const credit = new StreamCredit();
    assert.equal(credit.consume(STREAM_WINDOW_UPDATE_AT - 1), 0);
    assert.equal(credit.consume(1), STREAM_WINDOW_UPDATE_AT + STREAM_WINDOW);
    assert.equal(credit.receiveLimit, STREAM_WINDOW_UPDATE_AT + STREAM_WINDOW);
    assert.equal(credit.consume(STREAM_WINDOW_UPDATE_AT - 1), 0);
    assert.equal(credit.consume(STREAM_WINDOW), 3 * STREAM_WINDOW - 1);
});

test('a peer past its window is logged once, and its data kept', () => {
    const credit = new StreamCredit();
    const warned = globals.console.warnings.length;
    credit.arrived(STREAM_WINDOW, 9);
    assert.equal(globals.console.warnings.length, warned);
    credit.arrived(1, 9);
    credit.arrived(1, 9);
    assert.equal(credit.received, STREAM_WINDOW + 2);
    assert.equal(globals.console.warnings.length, warned + 1);
    assert.match(globals.console.warnings.at(-1), /stream 9: peer sent past its window/);
});

// -- SwspChannel ---------------------------------------------------------------

test('stream ids start at 1 and are never reused, across transports', () => {
    const { swsp } = channel(4);
    assert.equal(swsp.newStreamId(), 1);
    assert.equal(swsp.newStreamId(), 2);
    swsp.detach();
    swsp.attach(fakeDataChannel());
    assert.equal(swsp.newStreamId(), 3);
});

test('attaching a data channel asks it for ArrayBuffers', () => {
    const dc = fakeDataChannel();
    new SwspChannel().attach(dc);
    assert.equal(dc.binaryType, 'arraybuffer');
});

test('a control message is a SYN on stream 0, and goes nowhere without a channel', () => {
    const { swsp, dc } = channel(4);
    assert.equal(swsp.sendControl({ type: 'ping' }), true);
    assert.equal(dc.frames[0].flags, FLAG_SYN);
    assert.deepEqual(controls(dc), [{ type: 'ping' }]);

    dc.readyState = 'closing';
    assert.equal(swsp.sendControl({ type: 'ping' }), false);
    assert.equal(new SwspChannel().sendControl({ type: 'ping' }), false);
});

test('a v3 session sends without credit and never speaks of it', async () => {
    const { swsp, dc } = channel(3);
    assert.equal(swsp.flowControl, false);
    swsp.openCredit(1);
    assert.equal(swsp.credit.size, 0);

    const chunk = new Uint8Array(SWSP_CHUNK_SIZE);
    for (let sent = 0; sent < 2 * STREAM_WINDOW; sent += chunk.byteLength) {
        assert.equal(await swsp.sendOnStream(1, FLAG_DAT, chunk), true);
    }
    swsp.onArrived(frame(1, FLAG_DAT, STREAM_WINDOW), true);
    swsp.resetStream(1, 'cancelled', 'gone');
    assert.deepEqual(controls(dc), []);
});

test('a v4 session holds a send that is past the stream\'s credit', async () => {
    const { swsp, dc } = channel(4);
    assert.equal(swsp.flowControl, true);
    swsp.openCredit(1);

    await spendWindow(swsp, 1);
    const before = dc.frames.length;
    const chunk = new Uint8Array(SWSP_CHUNK_SIZE);

    let result = null;
    swsp.sendOnStream(1, FLAG_DAT, chunk).then((ok) => { result = ok; });
    await settle();
    assert.equal(result, null);
    assert.equal(dc.frames.length, before);

    // The device's window_update, for another stream and then this one.
    swsp.raiseSendLimit(2, STREAM_WINDOW * 4);
    await settle();
    assert.equal(result, null);
    swsp.raiseSendLimit(1, STREAM_WINDOW + SWSP_CHUNK_SIZE);
    await settle();
    assert.equal(result, true);
    assert.equal(dc.frames.length, before + 1);
});

test('a SYN costs no credit, and a stream without credit sends nothing', async () => {
    const { swsp, dc } = channel(4);
    swsp.openCredit(1);
    await spendWindow(swsp, 1);
    const sent = dc.frames.length;
    let synSent = null;
    swsp.sendOnStream(1, FLAG_SYN, new Uint8Array(100)).then((ok) => { synSent = ok; });
    await settle();
    assert.equal(synSent, true);
    assert.equal(dc.frames.length, sent + 1);

    assert.equal(await swsp.sendOnStream(7, FLAG_DAT, new Uint8Array(1)), false);
    assert.equal(dc.frames.length, sent + 1);
});

test('a send is dropped once the channel has closed', async () => {
    const { swsp, dc } = channel(4);
    swsp.openCredit(1);
    dc.readyState = 'closed';
    assert.equal(await swsp.sendOnStream(1, FLAG_DAT, new Uint8Array(1)), false);
    assert.equal(dc.frames.length, 0);
});

test('what is consumed on arrival is granted back a half window at a time', () => {
    const { swsp, dc } = channel(4);
    swsp.openCredit(1);
    swsp.onArrived(frame(1, FLAG_SYN, 64), true);  // a SYN is free
    for (let i = 0; i < STREAM_WINDOW_UPDATE_AT / SWSP_CHUNK_SIZE - 1; i++) {
        swsp.onArrived(frame(1, FLAG_DAT, SWSP_CHUNK_SIZE), true);
    }
    assert.deepEqual(controls(dc), []);

    swsp.onArrived(frame(1, FLAG_DAT, SWSP_CHUNK_SIZE), true);
    assert.deepEqual(controls(dc), [{
        type: 'window_update', stream_id: 1, max_bytes: STREAM_WINDOW_UPDATE_AT + STREAM_WINDOW,
    }]);
});

test('what is not consumed on arrival is granted back only when it is', () => {
    const { swsp, dc } = channel(4);
    swsp.openCredit(1);
    swsp.onArrived(frame(1, FLAG_DAT, STREAM_WINDOW), false);
    assert.deepEqual(controls(dc), []);

    swsp.onConsumed(1, STREAM_WINDOW_UPDATE_AT);
    assert.deepEqual(controls(dc), [{
        type: 'window_update', stream_id: 1, max_bytes: STREAM_WINDOW_UPDATE_AT + STREAM_WINDOW,
    }]);

    // Nothing for a stream that has gone, or for nothing consumed.
    swsp.onConsumed(1, 0);
    swsp.onConsumed(2, STREAM_WINDOW);
    assert.equal(controls(dc).length, 1);
});

test('resetting a stream tells the device and lets go of its sender', async () => {
    const { swsp, dc } = channel(4);
    swsp.openCredit(1);
    await spendWindow(swsp, 1);
    const waiting = swsp.sendOnStream(1, FLAG_DAT, new Uint8Array(1));
    dc.frames.length = 0;

    swsp.resetStream(1, 'cancelled', 'the reader went away');
    assert.equal(await waiting, false);
    assert.equal(swsp.credit.has(1), false);
    assert.deepEqual(controls(dc), [{
        type: 'stream_reset', stream_id: 1, code: 'cancelled', message: 'the reader went away',
    }]);
});

test('a transport going lets go of every sender and forgets the version', async () => {
    const { swsp, dc } = channel(4);
    swsp.openCredit(1);
    swsp.openCredit(2);
    await spendWindow(swsp, 1);
    await spendWindow(swsp, 2);
    const waiting = [
        swsp.sendOnStream(1, FLAG_DAT, new Uint8Array(1)),
        swsp.sendOnStream(2, FLAG_DAT, new Uint8Array(1)),
    ];

    swsp.detach();
    assert.deepEqual(await Promise.all(waiting), [false, false]);
    assert.equal(dc.readyState, 'closed');
    assert.equal(swsp.credit.size, 0);
    assert.equal(swsp.version, 0);
    assert.equal(swsp.state, 'missing');
});

test('a socket\'s sends keep their order while one waits for credit', async () => {
    const { swsp, dc } = channel(4);
    const stream = {};
    swsp.openCredit(1);
    const sizes = () => dc.frames.map((f) => f.payload.byteLength);
    const full = windowOfFrames().map(() => SWSP_CHUNK_SIZE);

    // A window's worth, and one piece more that has to wait for credit.
    swsp.queueOnStream(stream, 1, [...windowOfFrames(), [FLAG_DAT, new Uint8Array(7)]]);
    swsp.queueOnStream(stream, 1, [[FLAG_DAT | FLAG_MORE, new Uint8Array(10)], [FLAG_DAT, new Uint8Array(5)]]);
    const last = swsp.queueOnStream(stream, 1, [[FLAG_FIN, new Uint8Array(0)]]);
    await settle();
    assert.deepEqual(sizes(), full);

    // Enough for the held piece and the next one only: the FIN, which is
    // free, still waits behind the piece after them.
    swsp.raiseSendLimit(1, STREAM_WINDOW + 17);
    await settle();
    assert.deepEqual(sizes(), [...full, 7, 10]);

    swsp.raiseSendLimit(1, STREAM_WINDOW + 22);
    await last;
    assert.deepEqual(dc.frames.slice(-3).map((f) => [f.flags, f.payload.byteLength]),
        [[FLAG_DAT | FLAG_MORE, 10], [FLAG_DAT, 5], [FLAG_FIN, 0]]);
});

test('a queue on a stream that ends stops at the first frame it cannot send', async () => {
    const { swsp, dc } = channel(4);
    const stream = {};
    swsp.openCredit(1);
    swsp.queueOnStream(stream, 1, windowOfFrames());
    const rest = swsp.queueOnStream(stream, 1, [[FLAG_DAT, new Uint8Array(1)], [FLAG_FIN, new Uint8Array(0)]]);
    await settle();
    const sent = dc.frames.length;

    swsp.dropCredit(1);
    await rest;
    assert.equal(dc.frames.length, sent);
    assert.equal(dc.frames.some((f) => f.flags & FLAG_FIN), false);
});
