// The label worker's ends of a proxied request: the body it hands
// connection.js (UploadCredit, sendBody) and the response it hands the page
// (PulledBody), in label-sw.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadWorker, loadCommon } = require('./load.js');

const {
    UploadCredit,
    sendBody,
    PulledBody,
    CONSUMED_REPORT_BYTES,
    BUFFERED_BODY_PIECE,
    readUnstreamableBody,
} = loadWorker();
const { UPLOAD_CREDIT } = loadCommon({ location: { hash: '' } });

const settle = () => new Promise((resolve) => setImmediate(resolve));
const KiB = 1024;

// connection.js's end of a request's port.
function framePort() {
    return {
        posted: [],
        postMessage(msg) { this.posted.push(msg); },
        types() { return this.posted.map((m) => m.type); },
        sizes() { return this.posted.filter((m) => m.type === 'upload_chunk').map((m) => m.data.byteLength); },
    };
}

// A request whose body streams as these chunks, each read only when the
// worker asks for it.
function streamedRequest(chunks) {
    const request = { cancelled: false };
    request.body = new ReadableStream({
        pull(controller) {
            if (chunks.length) controller.enqueue(chunks.shift());
            else controller.close();
        },
        cancel() { request.cancelled = true; },
    }, { highWaterMark: 0 });
    return request;
}

// -- The body --------------------------------------------------------------------

test('the worker hands over a body as far as its credit goes', async () => {
    const upload = new UploadCredit();
    assert.equal(await upload.take(UPLOAD_CREDIT), true);

    let taken = null;
    upload.take(1).then((ok) => { taken = ok; });
    await settle();
    assert.equal(taken, null);

    upload.raise(UPLOAD_CREDIT);  // stale: no more than it had
    await settle();
    assert.equal(taken, null);

    upload.raise(UPLOAD_CREDIT + 1);
    await settle();
    assert.equal(taken, true);
});

test('a piece that starts inside the credit goes whole', async () => {
    // Credit is checked before a piece, so the worker can run ahead by at
    // most one piece, and a piece is never split.
    const upload = new UploadCredit();
    assert.equal(await upload.take(3 * UPLOAD_CREDIT), true);
    let taken = null;
    upload.take(1).then((ok) => { taken = ok; });
    await settle();
    assert.equal(taken, null);
});

test('stopping an upload lets go of a waiting piece and cancels the body\'s reader', async () => {
    const upload = new UploadCredit();
    let cancelled = false;
    upload.reader = { cancel: () => { cancelled = true; return Promise.resolve(); } };
    await upload.take(UPLOAD_CREDIT);
    const waiting = upload.take(1);
    upload.stop();
    assert.equal(await waiting, false);
    assert.equal(cancelled, true);
    assert.equal(await upload.take(0), false);
});

test('a streamed body goes over as it is read, then upload_end', async () => {
    const port = framePort();
    const request = streamedRequest([new Uint8Array(3), new Uint8Array(5)]);
    await sendBody(request, null, port, new UploadCredit());
    assert.deepEqual(port.types(), ['upload_chunk', 'upload_chunk', 'upload_end']);
    assert.deepEqual(port.sizes(), [3, 5]);
});

test('a streamed body waits on connection.js, and is not read ahead of it', async () => {
    const port = framePort();
    const chunks = Array.from({ length: 6 }, () => new Uint8Array(512 * KiB));
    const request = streamedRequest(chunks);
    const upload = new UploadCredit();
    const done = sendBody(request, null, port, upload);
    await settle();
    assert.deepEqual(port.sizes(), [512 * KiB, 512 * KiB]);
    // The one read that found the credit spent is all that is held here.
    assert.equal(chunks.length, 3);

    upload.raise(2 * UPLOAD_CREDIT);
    await settle();
    assert.equal(port.sizes().length, 4);

    upload.raise(4 * UPLOAD_CREDIT);
    await done;
    assert.equal(port.sizes().length, 6);
    assert.equal(port.types().at(-1), 'upload_end');
});

test('a stopped upload is not ended as if it were complete', async () => {
    const port = framePort();
    const request = streamedRequest(Array.from({ length: 4 }, () => new Uint8Array(UPLOAD_CREDIT)));
    const upload = new UploadCredit();
    const done = sendBody(request, null, port, upload);
    await settle();
    upload.stop();
    await done;
    assert.deepEqual(port.types(), ['upload_chunk']);
    assert.equal(request.cancelled, true);
});

test('a body that had to be read whole goes over in pieces, behind the same credit', async () => {
    const port = framePort();
    const whole = new Uint8Array(BUFFERED_BODY_PIECE * 5 + 10);
    whole[BUFFERED_BODY_PIECE] = 1;
    const upload = new UploadCredit();
    const done = sendBody({}, whole, port, upload);
    await settle();
    assert.deepEqual(port.sizes(), Array(UPLOAD_CREDIT / BUFFERED_BODY_PIECE).fill(BUFFERED_BODY_PIECE));
    // Copies, since each is transferred.
    assert.notEqual(port.posted[1].data.buffer, whole.buffer);
    assert.equal(port.posted[1].data[0], 1);

    upload.raise(2 * UPLOAD_CREDIT);
    await done;
    assert.deepEqual(port.sizes().slice(-2), [BUFFERED_BODY_PIECE, 10]);
    assert.equal(port.types().at(-1), 'upload_end');
});

test('an empty body is just its end', async () => {
    const port = framePort();
    await sendBody({}, new Uint8Array(0), port, new UploadCredit());
    assert.deepEqual(port.types(), ['upload_end']);
});

// -- The response ----------------------------------------------------------------

test('a response is pulled: nothing counts as consumed until the reader takes it', async () => {
    const port = framePort();
    const body = new PulledBody(port);
    const reader = body.stream(null).getReader();
    body.push(new Uint8Array(10));
    body.push(new Uint8Array(20));
    await settle();
    assert.deepEqual(port.posted, []);

    assert.equal((await reader.read()).value.byteLength, 10);
    // Something is still waiting behind it, and 10 bytes are not worth a
    // message yet.
    assert.deepEqual(port.posted, []);
    assert.equal((await reader.read()).value.byteLength, 20);
    // Caught up: what the reader has is reported at once.
    assert.deepEqual(port.posted, [{ type: 'proxy_consumed', bytes: 30 }]);
});

test('a reader that keeps up reports what it takes, a report at a time', async () => {
    const port = framePort();
    const body = new PulledBody(port);
    const reader = body.stream(null).getReader();
    for (let i = 0; i < 5; i++) body.push(new Uint8Array(40 * KiB));
    for (let i = 0; i < 5; i++) await reader.read();
    assert.deepEqual(port.posted.map((m) => m.bytes), [80 * KiB, 80 * KiB, 40 * KiB]);
    assert.ok(80 * KiB >= CONSUMED_REPORT_BYTES);
});

test('a read before anything arrives waits for it', async () => {
    const port = framePort();
    const body = new PulledBody(port);
    const reader = body.stream(null).getReader();
    const read = reader.read();
    await settle();
    body.push(new Uint8Array([4, 2]));
    assert.deepEqual(Array.from((await read).value), [4, 2]);
    body.end();
    assert.equal((await reader.read()).done, true);
});

test('the preamble comes first, and costs the device nothing', async () => {
    const port = framePort();
    const body = new PulledBody(port);
    const reader = body.stream('<script>').getReader();
    body.push(new Uint8Array([1]));
    body.end();
    assert.equal(new TextDecoder().decode((await reader.read()).value), '<script>');
    assert.deepEqual(Array.from((await reader.read()).value), [1]);
    assert.equal((await reader.read()).done, true);
    assert.deepEqual(port.posted, [{ type: 'proxy_consumed', bytes: 1 }]);
});

test('a reader that goes away says so, and what was waiting is dropped', async () => {
    const port = framePort();
    const body = new PulledBody(port);
    const reader = body.stream(null).getReader();
    body.push(new Uint8Array(100));
    await reader.cancel();
    assert.deepEqual(port.posted, [{ type: 'proxy_cancel' }]);
    assert.equal(body.pending.length, 0);
});

test('a failed request errors the reader, even one waiting', async () => {
    const port = framePort();
    const body = new PulledBody(port);
    const reader = body.stream(null).getReader();
    const read = reader.read();
    await settle();
    body.fail('Connection lost');
    await assert.rejects(read, /Connection lost/);
});

// The buffered path, for a browser with no Request.body. The e2e suite used
// to cover it through Firefox, until Firefox gained Request.body (it has it
// by 162).
test('a request with a body to stream is not read whole', async () => {
    let read = false;
    const request = { body: {}, arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } };
    assert.equal(await readUnstreamableBody(request), null);
    assert.equal(read, false);
});

test('without Request.body, the body is read whole, byte for byte', async () => {
    const bytes = new TextEncoder().encode('sécret-🔑');
    const request = { arrayBuffer: async () => bytes.buffer.slice(0) };
    assert.deepEqual(await readUnstreamableBody(request), bytes);
});

test('a body that cannot be read goes as empty rather than hanging the page', async () => {
    const request = { arrayBuffer: async () => { throw new TypeError('already used'); } };
    assert.deepEqual(await readUnstreamableBody(request), new Uint8Array(0));
});
