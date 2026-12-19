'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {startSecurityDashboard} = require('../../src/js/security.js');
const {installBrowserGlobals} = require('./support/browser-globals.cjs');

function element(id = '') {
    const classes = new Set();
    const attributes = new Map();
    return {
        id, attributes, children: [], childrenByEvent: new Map(), style: {},
        classList: {
            add: value => classes.add(value),
            remove: value => classes.delete(value),
            contains: value => classes.has(value),
            toggle(value, enabled) {
                if (enabled) classes.add(value);
                else classes.delete(value);
            },
        },
        addEventListener(type, cb) { this.childrenByEvent.set(type, cb); },
        setAttribute(key, value) { attributes.set(key, value); },
        removeAttribute(key) { attributes.delete(key); },
        appendChild(child) { this.children.push(child); },
        querySelector() { return null; },
        async fire(type, event) { await this.childrenByEvent.get(type)?.(event); },
    };
}

function fixture(t, authenticated = true) {
    const elements = new Map();
    const get = id => {
        if (id === 'offline-overlay') return null;
        if (!elements.has(id)) elements.set(id, element(id));
        return elements.get(id);
    };
    const calls = [];
    const toasts = [];
    const signals = [];
    const timers = new Map();
    const intervals = new Map();
    const sockets = [];
    const window = element('window');
    const orbit = get('trafficChart');
    const chart = [];
    orbit.parentElement = {clientWidth: 420};
    orbit.getContext = () => ({
        clearRect() {}, beginPath() {}, moveTo() {},
        lineTo(x, y) { chart.push([x, y]); },
        stroke() {}, closePath() {}, fill() {},
        createLinearGradient: () => ({addColorStop() {}}),
    });
    window.location = {hash: '#traffic'};
    window.matchMedia = () => ({matches: false});
    window.dispatchEvent = event => signals.push(event.type);
    window.CorsUI = {showToast: (type, text) => toasts.push({type, text})};
    window.ApiClient = {
        requireAuthenticatedPage: async () => authenticated ? {role: 'admin'} : null,
        hasToken: () => true,
        isAuthWebSocketClose: () => false,
        createAuthenticatedWebSocket(path) {
            const socket = {path, close() { this.closed = true; }};
            sockets.push(socket);
            return socket;
        },
        async apiFetch(url, options = {}) {
            calls.push({url, options});
            if (options.method === 'POST') return new Response(null, {status: 204});
            if (url === '/api/auth/me') return Response.json({username: 'operator', role: 'admin'});
            if (url === '/api/admin/settings') {
                return Response.json({firewall_enabled: true, vpn_detection_enabled: true, pattern_analysis_enabled: true});
            }
            if (url.startsWith('/api/admin/security/sessions')) {
                const page = Number(new URL(url, 'https://fixture.test').searchParams.get('history_page')) || 1;
                return Response.json({
                    active_sessions: [], history_sessions: [], blocked_devices: [],
                    pagination: {page, total: 30, pages: 2},
                });
            }
            assert.equal(url, '/api/admin/security/stats');
            return Response.json({
                timestamp: 1000,
                rate_limiter: {
                    blocked_ips_count: 2, permanent_blacklist_count: 1, total_ips_tracked: 20,
                    blacklisted_ips: [], temporary_blocked_ips: [], recent_blocks: [],
                    suspicious_ips: [{ip: '192.0.2.8', score: 40}], traffic_history: [2, 4, 3],
                    vpn_suspects: [{fingerprint: 'sample', user_agent: 'Test browser', ip_count: 2, risk_level: 'HIGH'}],
                    nginx_security: {enabled: true, state: 'reload_requested'}, attack_mode: false,
                },
                system_health: {
                    system: {cpu_percent: 92, memory_percent: 75, disk_percent: 30, memory_available_mb: 512, disk_free_gb: 60},
                    application: {avg_response_time_ms: 8}, uptime_human: '2 giờ',
                },
            });
        },
    };
    const document = {getElementById: get, createElement: () => element(), querySelector: get,
        querySelectorAll: () => [], body: element('body')};
    let id = 0;
    const restore = installBrowserGlobals({
        window, document, WebSocket: {CLOSED: 3}, CustomEvent: class {constructor(type) { this.type = type; }},
        setTimeout: cb => { timers.set(++id, cb); return id; },
        clearTimeout: handle => timers.delete(handle),
        setInterval: cb => { intervals.set(++id, cb); return id; },
        clearInterval: handle => intervals.delete(handle),
    });
    t.after(restore);
    return {window, get, calls, toasts, signals, chart, timers, intervals, sockets};
}

const settled = () => new Promise(resolve => setImmediate(resolve));

test('security dashboard loads and renders authenticated metrics and paginates session history', async t => {
    const f = fixture(t);
    await startSecurityDashboard();
    await settled();
    assert.equal(f.get('user-info').textContent, 'operator [ADMIN]');
    assert.equal(f.get('system-status-badge').textContent, 'Đang bảo vệ');
    assert.equal(f.get('proxy-block-status').textContent, 'Nginx: đã gửi cập nhật danh sách chặn');
    assert.equal(f.get('cpu-val').textContent, '92%');
    assert.equal(f.get('cpu-bar').className, 'progress-bar bg-danger');
    assert.equal(f.get('ram-bar').className, 'progress-bar bg-warning');
    assert.ok(f.chart.length > 5 && f.chart.every(pair => pair.every(Number.isFinite)));
    assert.match(f.get('vpn-intel-body').children[0].innerHTML, /Test browser/);
    assert.equal(f.get('suspicious-ips-container').children.length, 1);

    await f.get('sessions-history-tab').fire('click');
    await settled();
    assert.equal(f.get('sessions-page-label').textContent, 'Trang 1/2 · 20 phiên/trang');
    assert.equal(f.get('sessions-prev').disabled, true);
    assert.equal(f.get('sessions-next').disabled, false);
    await f.get('sessions-next').fire('click');
    await settled();
    assert.equal(f.get('sessions-page-label').textContent, 'Trang 2/2 · 20 phiên/trang');
    assert.equal(f.get('sessions-next').disabled, true);
    assert.equal(f.calls.filter(call => call.url === '/api/admin/settings').length, 1, 'Reuse settings between polls');

    await f.get('refresh-btn').fire('click');
    await settled();
    assert.equal(f.get('refresh-btn').disabled, false);
    assert.deepEqual(f.signals, ['cors:analytics-refresh']);
    assert.equal(f.calls.filter(call => call.url === '/api/admin/settings').length, 2);

    const firewall = f.get('firewall-switch');
    firewall.type = 'checkbox';
    firewall.classList.add('form-check-input');
    firewall.checked = false;
    await f.get('.accordion-body').fire('change', {target: firewall});
    const change = f.calls.at(-1);
    assert.equal(change.url, '/api/admin/settings');
    assert.deepEqual(JSON.parse(change.options.body), {firewall_enabled: false});
    assert.equal(firewall.disabled, false);
    assert.equal(f.toasts.at(-1).type, 'success');
});

test('security dashboard updates visitor counts and stops polling on disconnect from the page', async t => {
    const f = fixture(t);
    await startSecurityDashboard();
    await settled();
    const socket = f.sockets[0];
    assert.equal(socket.path, '/ws/updates');
    socket.onmessage({data: JSON.stringify({type: 'visitor_update', count: 12})});
    assert.equal(f.get('live-visitors-count').textContent, 12);
    assert.equal(f.get('live-visitors-count').style.transform, 'scale(1.2)');
    const pulse = [...f.timers.values()][0];
    pulse();
    assert.equal(f.get('live-visitors-count').style.transform, 'scale(1)');
    await f.window.fire('cors:session-expired');
    assert.equal(socket.closed, true);
    assert.equal(f.intervals.size, 1);
    await f.window.fire('beforeunload');
    assert.equal(f.intervals.size, 0);
});

test('unauthenticated startup does not request security data or start background work', async t => {
    const f = fixture(t, false);
    await startSecurityDashboard();
    assert.deepEqual(f.calls, []);
    assert.equal(f.intervals.size, 0);
    assert.equal(f.sockets.length, 0);
});
