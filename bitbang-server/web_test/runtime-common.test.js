const test = require('node:test');
const assert = require('node:assert/strict');

const { loadCommon } = require('./load.js');

const {
    parseFragment,
    targetPrefix,
    extractDTLSFingerprint,
    CandidateQueue,
    UPLOAD_CREDIT,
} = loadCommon({ location: { hash: '' } });

test('a fragment with only a head', () => {
    assert.deepEqual(parseFragment('#Ab9_-'), {
        head: 'Ab9_-', target: '', flagString: '', flags: {},
        devicePath: '/', deviceSearch: '', deviceHash: '',
    });
    // With or without its '#', and nothing at all.
    assert.equal(parseFragment('Ab9_-').head, 'Ab9_-');
    assert.equal(parseFragment('').head, '');
    assert.equal(parseFragment(undefined).devicePath, '/');
});

test('a fragment with every part', () => {
    const f = parseFragment('#uid@printer.local:8080!debug,msg_timeout=2.5/path/x?y=1#top');
    assert.deepEqual(f, {
        head: 'uid',
        target: 'printer.local:8080',
        flagString: '!debug,msg_timeout=2.5',
        flags: { debug: true, msg_timeout: '2.5' },
        devicePath: '/path/x',
        deviceSearch: '?y=1',
        deviceHash: '#top',
    });
});

test('the device URL is passed on verbatim after the first slash', () => {
    // A '!' or '@' in the device URL is the device's, not a flag or target.
    const f = parseFragment('#code/a!b@c?q=!x#h@!');
    assert.equal(f.target, '');
    assert.deepEqual(f.flags, {});
    assert.equal(f.devicePath, '/a!b@c');
    assert.equal(f.deviceSearch, '?q=!x');
    assert.equal(f.deviceHash, '#h@!');
    assert.equal(parseFragment('#code/').devicePath, '/');
    assert.equal(parseFragment('#code/?only=query').devicePath, '/');
});

test('a target is percent-decoded, and kept as given when it will not decode', () => {
    assert.equal(parseFragment('#uid@a%20b').target, 'a b');
    assert.equal(parseFragment('#uid@%E0%A4').target, '%E0%A4');
});

test('empty flags are skipped', () => {
    assert.deepEqual(parseFragment('#c!,relay,,norelay=/').flags,
        { relay: true, norelay: '' });
});

test('parseUrlFlags reads the current location', () => {
    const self = { location: { hash: '#c!debug' } };
    const { parseUrlFlags } = loadCommon(self);
    assert.deepEqual(parseUrlFlags(), { debug: true });
    self.location.hash = '#c!nocookiejar';
    assert.deepEqual(parseUrlFlags(), { nocookiejar: true });
});

test('a target is a path prefix, and no target is none', () => {
    assert.equal(targetPrefix('printer.local'), '/printer.local');
    assert.equal(targetPrefix(''), '');
    assert.equal(targetPrefix(undefined), '');
});

test('the DTLS fingerprint is the sha-256 line, upper-cased', () => {
    const sdp = [
        'v=0',
        'a=fingerprint:sha-1 11:22',
        'a=fingerprint:sha-256 ab:cd:0f',
        'a=setup:actpass',
    ].join('\r\n');
    assert.equal(extractDTLSFingerprint(sdp), 'AB:CD:0F');
    assert.equal(extractDTLSFingerprint('a=fingerprint:sha-256 AA:BB\n'), 'AA:BB');
    assert.equal(extractDTLSFingerprint('v=0\r\n'), '');
    assert.equal(extractDTLSFingerprint(null), '');
});

test('queued candidates drain in arrival order, once', () => {
    const q = new CandidateQueue();
    q.pushLocal('l1');
    q.pushLocal('l2');
    q.pushRemote('r1');

    const sent = [];
    q.drainLocal((m) => sent.push(m));
    q.drainLocal((m) => sent.push(m));
    assert.deepEqual(sent, ['l1', 'l2']);

    const added = [];
    q.drainRemote((c) => added.push(c));
    q.drainRemote((c) => added.push(c));
    assert.deepEqual(added, ['r1']);
});

test('the worker may run a mebibyte of upload ahead of the frame', () => {
    assert.equal(UPLOAD_CREDIT, 1024 * 1024);
});
