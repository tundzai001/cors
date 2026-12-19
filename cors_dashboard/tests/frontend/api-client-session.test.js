const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/api-client.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function loadClient({userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/123.0 Safari/537.36',
    fetchStatus = 200, storageGet, RTCPeerConnection} = {}) {
    const local = new Map();
    const session = new Map();
    const events = [];
    const requests = [];
    const sockets = [];
    const location = {
        pathname: '/private', origin: 'http://localhost:8000', protocol: 'http:', host: 'localhost:8000',
        reload() { this.reloaded = true; }, replace(url) { this.replaced = url; },
    };
    const store = values => ({
        getItem(key) { if (storageGet) return storageGet(values, key); return values.get(key) || null; },
        setItem(key, value) { values.set(key, String(value)); },
        removeItem(key) { values.delete(key); },
    });
    class FakeWebSocket {
        constructor(url) { this.url = url; this.handlers = {}; this.sent = []; sockets.push(this); }
        addEventListener(name, handler) { this.handlers[name] = handler; }
        send(value) { this.sent.push(value); }
    }
    class CustomEvent {
        constructor(type, options) { this.type = type; this.detail = options?.detail; }
    }
    const window = {
        location, history: {replaceState() {}}, ApiRoutes: {auth: {me: '/api/auth/me'}},
        crypto: {getRandomValues(array) { array.fill(7); return array; }},
        dispatchEvent(event) { events.push(event); }, addEventListener() {},
    };
    const context = vm.createContext({
        window, document: {hidden: true, addEventListener() {}}, navigator: {userAgent, maxTouchPoints: 0},
        localStorage: store(local), sessionStorage: store(session), CustomEvent, WebSocket: FakeWebSocket,
        AbortController, Uint8Array, URL, console: {debug() {}, warn() {}},
        setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1,
        fetch: async (...args) => {
            requests.push(args);
            return {status: fetchStatus, ok: fetchStatus < 400, json: async () => ({id: 7})};
        },
    });
    if (RTCPeerConnection) context.window.RTCPeerConnection = RTCPeerConnection;
    vm.runInContext(source, context, {filename: sourcePath});
    return {api: window.ApiClient, context, events, location, local, session, requests, sockets};
}

test('API client stores one token, adds device headers, and clears tokens on logout', async () => {
    const {api, local, session, requests} = loadClient();
    api.setToken('session-key');
    assert.equal(api.getToken(), 'session-key');
    assert.equal(local.has('access_token'), false);
    const headers = api.authHeaders({Accept: 'application/json'});
    assert.equal(headers.Authorization, 'Bearer session-key');
    assert.equal(headers['X-Device-Id'], 'dev_070707070707070707070707');
    assert.equal(headers['X-Device-Name'], encodeURIComponent('Windows 10/11 · Chrome'));
    assert.equal(headers.Accept, 'application/json');
    api.setToken('remembered-key', true);
    assert.equal(local.get('access_token'), 'remembered-key');
    assert.equal(session.has('access_token'), false);
    await api.logout();
    assert.equal(api.hasToken(), false);
    assert.equal(requests.at(-1)[0], '/api/auth/logout');
});

test('API client handles public and private 401 responses and websocket auth failures', async () => {
    const publicClient = loadClient({fetchStatus: 401});
    publicClient.api.setToken('guest-key');
    await assert.rejects(publicClient.api.apiFetch('/api/public/stations', {}, 0), /Unauthorized/);
    assert.equal(publicClient.api.isSessionInvalidated(), false);
    await assert.rejects(publicClient.api.apiFetch(Symbol('invalid-url'), {}, 0), /Unauthorized/);
    assert.equal(publicClient.api.isSessionInvalidated(), true);
    assert.equal(publicClient.location.replaced, '/');
    assert.equal(publicClient.events.at(-1).detail.reason, 'unauthorized');

    const wsClient = loadClient();
    wsClient.api.setToken('socket-key');
    const socket = wsClient.api.createAuthenticatedWebSocket('/ws/test');
    assert.equal(socket.url, 'ws://localhost:8000/ws/test');
    socket.handlers.open();
    assert.deepEqual(JSON.parse(socket.sent[0]), {type: 'auth', token: 'socket-key'});
    socket.handlers.close({code: 1008, reason: 'policy'});
    assert.equal(wsClient.api.isSessionInvalidated(), true);
    assert.equal(wsClient.events.at(-1).detail.reason, 'websocket_auth_failed');
    assert.equal(wsClient.api.createAuthenticatedWebSocket(), null);
});

test('API client reports local address when available and degrades safely when browser APIs fail', async () => {
    class Peer {
        createDataChannel() {}
        createOffer() { return Promise.resolve({type: 'offer'}); }
        async setLocalDescription() {
            this.onicecandidate({candidate: {candidate: 'candidate:1 1 UDP 1 192.0.2.44 9999 typ host'}});
        }
        close() { this.closed = true; }
    }
    const client = loadClient({RTCPeerConnection: Peer});
    assert.equal(await client.api.detectLocalIP(), '192.0.2.44');
    assert.deepEqual(JSON.parse(JSON.stringify(await client.api.getClientMeta())), {
        device_id: 'dev_070707070707070707070707',
        device_name: 'Windows 10/11 · Chrome',
        local_ip: '192.0.2.44',
    });

    const failedStorage = loadClient({storageGet(values, key) {
        if (key === 'cors_device_id') throw new Error('storage blocked');
        return values.get(key) || null;
    }});
    assert.equal(failedStorage.api.getDeviceId(), 'dev_unknown');

    const failedPeer = loadClient({RTCPeerConnection: class { constructor() { throw new Error('unavailable'); } }});
    assert.equal(await failedPeer.api.detectLocalIP(), null);
});

test('API client only treats policy or authentication WebSocket closes as logout', () => {
    const {api} = loadClient();
    assert.equal(api.isAuthWebSocketClose(null), false);
    assert.equal(api.isAuthWebSocketClose({code: 1008}), true);
    assert.equal(api.isAuthWebSocketClose({code: 1006}), false);
    assert.equal(api.isAuthWebSocketClose({code: 1012, reason: 'Server restart'}), false);
    assert.equal(api.isAuthWebSocketClose({reason: 'AUTHENTICATION required'}), true);
    assert.equal(api.isAuthWebSocketClose({reason: 'Token expired'}), true);
    assert.equal(api.isAuthWebSocketClose({reason: 'UNAUTHORIZED session'}), true);
});
