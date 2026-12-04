// Loads the browser runtime's scripts (web/*.js) into Node for the tests.
//
// They are plain scripts, not modules: each declares its pieces at the top
// level and reaches the browser through globals (window, location,
// navigator, self). load() runs one as the body of a function whose
// parameters stand in for those globals, and returns what it declared at
// the top level. It runs in the tests' own realm, so what the scripts make
// compares with assert like anything else.
//
// A script that comes to need a new browser global at load time fails here
// with a ReferenceError or TypeError naming it; add a stand-in below.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..', 'web');

// A top-level declaration, as the scripts write them: at column 0.
const DECLARATION = /^(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;

function load(name, globals = {}) {
    const filename = path.join(WEB, name);
    const source = fs.readFileSync(filename, 'utf8');
    const names = [...new Set(Array.from(source.matchAll(DECLARATION), (m) => m[1]))];
    const params = Object.keys(globals);
    const body = `${source}\n;return { ${names.join(', ')} };`;
    const run = vm.compileFunction(body, params, { filename });
    return run(...params.map((k) => globals[k]));
}

// A console that keeps quiet and keeps what was warned, for the tests that
// look.
function quietConsole() {
    const warnings = [];
    const noop = () => {};
    return {
        warnings,
        log: noop, debug: noop, info: noop,
        warn: (...args) => warnings.push(args.join(' ')),
        error: (...args) => warnings.push(args.join(' ')),
    };
}

// The page globals connection.js reaches. The window is its own parent, so
// the script's last lines -- which start a connection only inside bitba.ng's
// tab -- start nothing.
function pageGlobals() {
    const location = {
        protocol: 'https:',
        host: 'label.bitba.ng',
        origin: 'https://label.bitba.ng',
        href: 'https://label.bitba.ng/__bb/start',
        hash: '',
    };
    const window = { location, addEventListener() {}, postMessage() {} };
    window.parent = window;
    window.top = window;
    const intervals = [];
    return {
        window,
        self: window,
        location,
        document: { title: '', getElementById: () => null },
        navigator: {
            serviceWorker: { ready: Promise.resolve({ active: { postMessage() {} } }) },
        },
        // ProxyRequests starts a keepalive interval; a real one would keep
        // the test process alive.
        setInterval: (fn) => { intervals.push(fn); return intervals.length; },
        clearInterval: () => {},
        // Upload progress goes out on one. Kept, for the tests to read.
        BroadcastChannel: class {
            constructor(name) { this.name = name; this.posted = []; }
            postMessage(msg) { this.posted.push(msg); }
            close() {}
        },
        console: quietConsole(),
    };
}

// The worker globals label-sw.js reaches at load. runtime-common.js comes in
// as loadWorker's parameters rather than through importScripts.
function workerGlobals() {
    const self = {
        location: { host: 'label.bitba.ng', origin: 'https://label.bitba.ng', hash: '' },
        addEventListener() {},
        skipWaiting() {},
        clients: { claim() {} },
    };
    return {
        self,
        importScripts() {},
        caches: undefined,  // the cookie jar starts empty
        console: quietConsole(),
    };
}

// runtime-common.js, as both of the scripts below get it.
function loadCommon(self) {
    return load('runtime-common.js', { self });
}

// connection.js, with runtime-common.js loaded first, as label-start.html
// loads them.
function loadPage() {
    const globals = pageGlobals();
    const common = loadCommon(globals.self);
    return { ...load('connection.js', { ...globals, ...common }), globals };
}

// label-sw.js, with runtime-common.js as its importScripts would give it.
function loadWorker() {
    const globals = workerGlobals();
    const common = loadCommon(globals.self);
    return { ...load('label-sw.js', { ...globals, ...common }), globals };
}

module.exports = { load, loadCommon, loadPage, loadWorker };
