const assert = require('node:assert/strict');
const {loadDashboard} = require('../cors_dashboard/tests/frontend/support/dashboard-test-runtime.cjs');

const sockets = [];
const requests = [];
const timers = new Map();
const intervals = [];
const windowEvents = {};
const documentEvents = {};
let token = true;
let invalidated = false;
let now = 100000;
let nextTimer = 0;

class FakeDate extends Date {
    static now() { return now; }
}

class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor() { this.readyState = Socket.CONNECTING; sockets.push(this); }
    close() { this.readyState = Socket.CLOSED; this.onclose?.({code: 1000}); }
    open() { this.readyState = Socket.OPEN; this.onopen?.(); }
    receive(message) { this.onmessage?.({data: JSON.stringify(message)}); }
}

const app = loadDashboard({
    WebSocket: Socket,
    Date: FakeDate,
    window: {
        location: {protocol: 'https:', host: 'base.aitogy.com'},
        ApiClient: {
            hasToken: () => token,
            isSessionInvalidated: () => invalidated,
            createAuthenticatedWebSocket: () => new Socket(),
            isAuthWebSocketClose: () => false,
            apiFetch: (url, options) => new Promise(resolve => requests.push({url, options, resolve})),
        },
        addEventListener: (name, callback) => { windowEvents[name] = callback; },
    },
    document: {hidden: false, addEventListener: (name, callback) => { documentEvents[name] = callback; }},
    setTimeout: (callback, delay) => { timers.set(++nextTimer, {callback, delay}); return nextTimer; },
    clearTimeout: id => { timers.delete(id); },
    setInterval: callback => intervals.push(callback),
});
const {connectWebSocket, flushPendingStatusUpdates} = app.dashboard;
const state = app.window.globalState;
const tick = () => new Promise(resolve => setImmediate(resolve));
const reconnectTimers = () => [...timers].filter(([, timer]) => timer.delay >= 1000);

(async () => {
    connectWebSocket();
    connectWebSocket();
    assert.equal(sockets.length, 1, 'Do not create duplicate connecting sockets');
    sockets[0].open();
    assert.equal(requests[0].url, '/api/devices');
    assert.equal(requests[0].options.cache, 'no-store');
    sockets[0].receive({type: 'status_update', serial: 'newer', data: {
        status: 'online', status_revision: 2, server_received_at: 200,
    }});
    requests[0].resolve({ok: true, json: async () => [{serial: 'newer', status: 'offline'}, {serial: 'fresh', status: 'online'}]});
    await tick();
    flushPendingStatusUpdates();
    assert.equal(state.devices.find(device => device.serial === 'newer').status, 'online',
        'Snapshot must not overwrite a newer heartbeat');
    assert.equal(state.devices.find(device => device.serial === 'fresh').status, 'online',
        'Stations without a heartbeat still receive snapshot data');

    documentEvents.visibilitychange();
    assert.equal(sockets[0].readyState, Socket.CLOSED);
    assert.equal(sockets.length, 2, 'Visible page must reconnect immediately');
    sockets[0].onclose({code: 1006});
    assert.equal(reconnectTimers().length, 0, 'Old socket callbacks must not schedule reconnection');
    sockets[1].open();
    let delay;
    for (let i = 0; i < 12; i++) {
        sockets.at(-1).close();
        const [[id, timer]] = reconnectTimers();
        delay = timer.delay;
        timers.delete(id);
        timer.callback();
    }
    assert.equal(sockets.length, 14, 'Retries must continue beyond ten failures');
    assert.equal(delay, 30000, 'Backoff remains capped');

    now += 3600000;
    intervals[0]();
    assert.equal(sockets.length, 15, 'Timer gap must recover sleep even without a visibility event');
    sockets.at(-1).open();
    const request = requests.at(-1);
    request.resolve({ok: true, json: async () => [{serial: 'fresh', status: 'online'}]});
    await tick();
    flushPendingStatusUpdates();
    assert.equal(state.devices.find(device => device.serial === 'fresh').status, 'online');
    app.document.hidden = true;
    windowEvents.online();
    assert.equal(sockets.length, 15);
    app.document.hidden = false;
    invalidated = true;
    token = false;
    documentEvents.visibilitychange();
    assert.equal(sockets.length, 15, 'Do not reconnect after logout');
    console.log('PASS: wake reconnect, fresh snapshot, race protection, stale sockets, retry cap and logout');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(app.restore);
