// HTTP through the data channel: ProxyRequests, in connection.js. The worker
// end of each request's port is played by a fake that keeps what it is sent.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadPage, loadCommon } = require('./load.js');

const {
    ProxyRequests,
    SwspChannel,
    STREAM_WINDOW,
    STREAM_WINDOW_UPDATE_AT,
    SWSP_CHUNK_SIZE,
    FLAG_SYN,
    FLAG_FIN,
    FLAG_DAT,
} = loadPage();
const { UPLOAD_CREDIT } = loadCommon({ location: { hash: '' } });

const settle = () => new Promise((resolve) => setImmediate(resolve));
const decode = (payload) => JSON.parse(new TextDecoder().decode(payload));

// A session running `version`, its data channel, and the requests on it.
// The 30 s request timer runs on mocked time.
function session(t, version, prefix = '') {
    t.mock.timers.enable({ apis: ['setTimeout'] });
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
    let deadChannels = 0;
    const hooks = {
        targetPrefix: () => prefix,
        channelDead: () => { deadChannels++; },
    };
    const requests = new ProxyRequests(swsp, hooks, false);
    return {
        dc, swsp, requests,
        deadChannels: () => deadChannels,
        progress: () => requests.progress.posted.map((m) => m.type),
        controls: () => dc.frames.filter((f) => f.streamId === 0).map((f) => decode(f.payload)),
        data: (streamId) => dc.frames.filter((f) => f.streamId === streamId && !(f.flags & FLAG_SYN)),
    };
}

// The label worker's end of a request's port.
function workerPort() {
    return {
        posted: [],
        onmessage: null,
        postMessage(msg) { this.posted.push(msg); },
        // The worker says something to connection.js.
        say(msg) { this.onmessage({ data: msg }); },
        types() { return this.posted.map((m) => m.type); },
    };
}

function get(s, url = 'https://label.bitba.ng/') {
    const port = workerPort();
    s.requests.start({ method: 'GET', url, headers: {}, hasBody: false }, port);
    return port;
}

function post(s, contentLength, headers = {}) {
    const port = workerPort();
    s.requests.start({
        method: 'POST', url: 'https://label.bitba.ng/upload', headers, hasBody: true, contentLength,
    }, port);
    return port;
}

// The device's frames.
function respond(s, streamId, status, headers = {}, flags = FLAG_SYN) {
    s.requests.onFrame({
        streamId, flags, payload: new TextEncoder().encode(JSON.stringify({ status, headers })).buffer,
    });
}
function body(s, streamId, byteLength, flags = FLAG_DAT) {
    s.requests.onFrame({ streamId, flags, payload: new Uint8Array(byteLength).fill(7).buffer });
}

test('a request without a body is one frame, with the target put back on its path', (t) => {
    const s = session(t, 4, '/printer.local');
    const port = workerPort();
    s.requests.start({
        method: 'GET', url: 'https://label.bitba.ng/api/job?x=1', headers: { accept: '*/*' }, hasBody: false,
    }, port);

    assert.equal(s.dc.frames.length, 1);
    const [syn] = s.dc.frames;
    assert.equal(syn.streamId, 1);
    assert.equal(syn.flags, FLAG_SYN | FLAG_FIN);
    assert.deepEqual(decode(syn.payload), {
        type: 'http', method: 'GET', pathname: '/printer.local/api/job?x=1', headers: { accept: '*/*' },
    });
    assert.equal(s.requests.has(1), true);
});

test('a response is handed to the worker as it comes', (t) => {
    const s = session(t, 4);
    const port = get(s);
    respond(s, 1, 201, { 'content-type': 'text/plain' });
    body(s, 1, 3);
    body(s, 1, 2, FLAG_FIN);

    assert.deepEqual(port.types(), ['proxy_headers', 'proxy_chunk', 'proxy_chunk', 'proxy_end']);
    assert.deepEqual(port.posted[0], {
        type: 'proxy_headers', status: 201, headers: { 'content-type': 'text/plain' },
    });
    assert.deepEqual(Array.from(port.posted[1].data), [7, 7, 7]);
    assert.equal(port.posted[2].data.byteLength, 2);
    assert.equal(s.requests.has(1), false);
    assert.equal(s.swsp.credit.has(1), false);
});

test('a download is credited back as the worker\'s reader takes it, not as it arrives', (t) => {
    const s = session(t, 4);
    const port = get(s);
    respond(s, 1, 200);
    for (let n = 0; n < STREAM_WINDOW; n += SWSP_CHUNK_SIZE) body(s, 1, SWSP_CHUNK_SIZE);
    assert.equal(port.types().filter((type) => type === 'proxy_chunk').length, STREAM_WINDOW / SWSP_CHUNK_SIZE);
    assert.deepEqual(s.controls(), []);

    port.say({ type: 'proxy_consumed', bytes: STREAM_WINDOW_UPDATE_AT - 1 });
    assert.deepEqual(s.controls(), []);
    port.say({ type: 'proxy_consumed', bytes: 1 });
    assert.deepEqual(s.controls(), [{
        type: 'window_update', stream_id: 1, max_bytes: STREAM_WINDOW_UPDATE_AT + STREAM_WINDOW,
    }]);
});

test('a cancelled download stops the device in a v4 session', (t) => {
    const s = session(t, 4);
    const port = get(s);
    respond(s, 1, 200);
    port.say({ type: 'proxy_cancel' });

    assert.deepEqual(s.controls(), [{
        type: 'stream_reset', stream_id: 1, code: 'cancelled', message: 'the reader went away',
    }]);
    assert.equal(s.requests.has(1), false);
    body(s, 1, 10);
    assert.deepEqual(port.types(), ['proxy_headers']);
});

test('a cancelled download in a v3 session is dropped as it arrives', (t) => {
    const s = session(t, 3);
    const port = get(s);
    respond(s, 1, 200);
    port.say({ type: 'proxy_cancel' });

    assert.deepEqual(s.controls(), []);
    body(s, 1, 10);
    assert.deepEqual(port.types(), ['proxy_headers']);
    assert.equal(s.requests.has(1), true);
    body(s, 1, 0, FLAG_FIN);
    assert.equal(s.requests.has(1), false);
    assert.deepEqual(port.types(), ['proxy_headers']);
});

test('no answer in 30 s fails the request and resets its stream', (t) => {
    const s = session(t, 4);
    const port = get(s);
    t.mock.timers.tick(29_999);
    assert.deepEqual(port.types(), []);
    t.mock.timers.tick(1);

    assert.deepEqual(port.posted, [{ type: 'proxy_error', message: 'Request timeout' }]);
    assert.deepEqual(s.controls(), [{
        type: 'stream_reset', stream_id: 1, code: 'timeout', message: 'no response within 30s',
    }]);
    assert.equal(s.requests.has(1), false);
});

test('once the headers are in, a quiet response is not timed out', (t) => {
    const s = session(t, 4);
    const port = get(s);
    respond(s, 1, 200);
    t.mock.timers.tick(10 * 60_000);
    assert.deepEqual(port.types(), ['proxy_headers']);
    assert.equal(s.requests.has(1), true);
});

test('a request on a dead channel is refused, and the reconnect kicked', (t) => {
    const s = session(t, 4);
    s.dc.readyState = 'closed';
    const port = get(s);
    assert.deepEqual(port.posted, [{ type: 'proxy_error', message: 'Data channel not open' }]);
    assert.equal(s.deadChannels(), 1);
    assert.equal(s.dc.frames.length, 0);
});

test('an upload goes out in frame-sized pieces, and the worker may hand over more', async (t) => {
    const s = session(t, 4);
    const port = post(s, 40_000, { 'content-type': 'application/octet-stream' });
    assert.deepEqual(decode(s.dc.frames[0].payload), {
        type: 'http', method: 'POST', pathname: '/upload',
        headers: { 'content-type': 'application/octet-stream' },
        contentLength: 40_000, contentType: 'application/octet-stream',
    });
    assert.equal(s.dc.frames[0].flags, FLAG_SYN);

    port.say({ type: 'upload_chunk', data: new Uint8Array(40_000) });
    await settle();
    assert.deepEqual(s.data(1).map((f) => [f.flags, f.payload.byteLength]),
        [[FLAG_DAT, 16384], [FLAG_DAT, 16384], [FLAG_DAT, 7232]]);
    assert.deepEqual(port.posted, [{ type: 'upload_credit', max: 40_000 + UPLOAD_CREDIT }]);
    assert.deepEqual(s.requests.progress.posted, [{ type: 'uploadProgress', loaded: 40_000, total: 40_000 }]);

    port.say({ type: 'upload_end' });
    await settle();
    const fin = s.data(1).at(-1);
    assert.equal(fin.flags, FLAG_FIN);
    assert.equal(fin.payload.byteLength, 0);

    respond(s, 1, 200, {}, FLAG_SYN | FLAG_FIN);
    assert.deepEqual(s.progress(), ['uploadProgress', 'uploadComplete', 'uploadSuccess']);
    assert.deepEqual(port.types(), ['upload_credit', 'proxy_headers', 'proxy_end']);
});

test('a device that is slow to take an upload holds it, and the worker with it', async (t) => {
    const s = session(t, 4);
    const port = post(s, STREAM_WINDOW + SWSP_CHUNK_SIZE);
    port.say({ type: 'upload_chunk', data: new Uint8Array(STREAM_WINDOW + SWSP_CHUNK_SIZE) });
    await settle();
    assert.equal(s.data(1).reduce((n, f) => n + f.payload.byteLength, 0), STREAM_WINDOW);
    assert.deepEqual(port.posted, []);

    // The device's window_update.
    s.swsp.raiseSendLimit(1, STREAM_WINDOW + SWSP_CHUNK_SIZE);
    await settle();
    assert.equal(s.data(1).reduce((n, f) => n + f.payload.byteLength, 0), STREAM_WINDOW + SWSP_CHUNK_SIZE);
    assert.deepEqual(port.posted, [{ type: 'upload_credit', max: STREAM_WINDOW + SWSP_CHUNK_SIZE + UPLOAD_CREDIT }]);
});

test('a v3 session sends an upload without waiting on the device', async (t) => {
    const s = session(t, 3);
    const port = post(s, 2 * STREAM_WINDOW);
    port.say({ type: 'upload_chunk', data: new Uint8Array(2 * STREAM_WINDOW) });
    await settle();
    assert.equal(s.data(1).reduce((n, f) => n + f.payload.byteLength, 0), 2 * STREAM_WINDOW);
    assert.deepEqual(port.types(), ['upload_credit']);
});

// An upload held for credit, ended by the device's stream_reset as
// BitBangConnection.onStreamReset hands it on.
async function resetWhileHeld(t) {
    const s = session(t, 4);
    const port = post(s, 2 * STREAM_WINDOW);
    port.say({ type: 'upload_chunk', data: new Uint8Array(2 * STREAM_WINDOW) });
    await settle();
    s.swsp.dropCredit(1);
    s.requests.onReset(1, 'too large');
    await settle();
    return { s, port };
}

test('an upload the device resets fails with the device\'s reason', async (t) => {
    const { s, port } = await resetWhileHeld(t);
    assert.deepEqual(port.posted[0], { type: 'proxy_error', message: 'too large' });
    assert.equal(s.progress()[0], 'uploadFailed');
    assert.equal(s.requests.has(1), false);
});

test('an upload ended while it waits for credit says so once', {
    todo: 'the held send then fails too, and failUpload reports it again '
        + '(likewise after the 30 s timer or failAll)',
}, async (t) => {
    const { s, port } = await resetWhileHeld(t);
    assert.deepEqual(port.posted, [{ type: 'proxy_error', message: 'too large' }]);
    assert.deepEqual(s.progress(), ['uploadFailed']);
});

test('a channel that goes fails every open request at once', (t) => {
    const s = session(t, 4);
    const download = get(s);
    const upload = post(s, 10);
    s.requests.failAll('Connection lost');

    assert.deepEqual(download.posted, [{ type: 'proxy_error', message: 'Connection lost' }]);
    assert.deepEqual(upload.posted, [{ type: 'proxy_error', message: 'Connection lost' }]);
    assert.deepEqual(s.progress(), ['uploadFailed']);
    assert.equal(s.requests.has(1), false);
    assert.equal(s.requests.has(2), false);
    t.mock.timers.tick(60_000);
    assert.equal(download.posted.length, 1);
});
