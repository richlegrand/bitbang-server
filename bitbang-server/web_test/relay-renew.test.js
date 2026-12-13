// What a relayed session does as its TURN credential runs out: RelayMonitor,
// in connection.js. It ends at the expiry unless the offer said turn_renew,
// because the credential's lifetime is what caps how long one session holds
// the relay (TURN_RENEW on the server).

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadPage } = require('./load.js');

const { RelayMonitor, RELAY_ENDED_TEXT, TURN_RENEW_LEAD_MS } = loadPage();

const settle = () => new Promise((resolve) => setImmediate(resolve));

// A peer connection whose selected pair is a relay that has carried bytes.
function relayedPC() {
    const stats = new Map([
        ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
        ['p', { bytesSent: 1, bytesReceived: 1, localCandidateId: 'l', remoteCandidateId: 'r' }],
        ['l', { candidateType: 'relay' }],
        ['r', { candidateType: 'host' }],
    ]);
    return { getStats: async () => stats };
}

// A monitor on a relayed connection, with a credential expiring ten minutes
// from now, and a record of what it asked the connection to do.
function relayed(t, renew) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const did = [];
    const pc = relayedPC();
    const monitor = new RelayMonitor({
        pc: () => pc,
        ended: () => did.some((d) => d.startsWith('end')),
        reconnecting: () => false,
        renew: () => did.push('renew'),
        end: (text) => did.push(`end: ${text}`),
    }, false);
    const expiry = 600;  // seconds, as the coturn username carries it
    monitor.setCredential([{ urls: 'turn:x', username: `${expiry}:u`, credential: 'c' }], renew);
    monitor.usingRelay = true;
    monitor.armEndTimers();
    return { monitor, did, expiryMs: expiry * 1000 };
}

test('without turn_renew, a visible relayed session ends at the expiry', async (t) => {
    const { did, expiryMs } = relayed(t, undefined);
    t.mock.timers.tick(expiryMs - TURN_RENEW_LEAD_MS);
    await settle();
    assert.deepEqual(did, [], 'nothing happens at the renewal lead');
    t.mock.timers.tick(TURN_RENEW_LEAD_MS);
    await settle();
    assert.deepEqual(did, [`end: ${RELAY_ENDED_TEXT}`]);
});

test('with turn_renew, a visible relayed session renews before the expiry', async (t) => {
    const { did, expiryMs } = relayed(t, true);
    t.mock.timers.tick(expiryMs - TURN_RENEW_LEAD_MS);
    await settle();
    assert.deepEqual(did, ['renew']);
});

test('turn_renew is read from each offer, not kept from the last one', async (t) => {
    const { monitor, did, expiryMs } = relayed(t, true);
    monitor.setCredential([{ urls: 'turn:x', username: `${expiryMs / 1000}:u`, credential: 'c' }], false);
    monitor.armEndTimers();
    t.mock.timers.tick(expiryMs);
    await settle();
    assert.deepEqual(did, [`end: ${RELAY_ENDED_TEXT}`]);
});
