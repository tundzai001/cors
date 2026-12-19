const assert = require('node:assert/strict');
const { test } = require('node:test');
const createZaloSettings = require('../../src/js/zalo-settings.js');
const { installBrowserGlobals } = require('./support/browser-globals.cjs');

function createElement() {
    const classes = new Set();
    const listeners = new Map();
    return {
        value: '', children: [],
        classList: {
            add: (...names) => names.forEach(name => classes.add(name)),
            remove: (...names) => names.forEach(name => classes.delete(name)),
            contains: name => classes.has(name),
            replace(before, after) {
                if (classes.delete(before)) classes.add(after);
            },
            toggle(name, enabled) {
                if (enabled) classes.add(name);
                else classes.delete(name);
            },
        },
        addEventListener: (name, callback) => listeners.set(name, callback),
        fire: (name, event) => listeners.get(name)(event),
    };
}

function fixture(role) {
    const fields = new Map();
    const getElementById = id => {
        if (!fields.has(id)) fields.set(id, createElement());
        return fields.get(id);
    };
    getElementById('zalo-system-section').querySelector = () => getElementById('system-label');
    const document = {
        getElementById,
        querySelectorAll: selector => selector === '.group-otp-station:checked' ? [{value: 'BASE-1'}] : [],
        addEventListener: (name, callback) => getElementById('document').addEventListener(name, callback),
    };
    const bindings = '/mock/bindings';
    const status = '/mock/bots';
    const reference = '/mock/reference';
    const groupOtp = '/mock/group-otp';
    const requests = [], toasts = [], clipboard = [], intervals = [], cleared = [];
    let systemUnavailable = false;
    const window = {
        ApiRoutes: {
            auth: {zaloBindings: bindings, zaloGroupLinkCode: groupOtp},
            admin: {zaloSystem: status, referenceNetworkSettings: reference},
        },
        ApiClient: {
            requireAuthenticatedPage: async () => role ? {role, username: 'fixture'} : null,
            async apiFetch(url, options = {}) {
                requests.push({url, options});
                const responses = {
                    [bindings]: {items: [], stations: [{serial: 'BASE-1', name: '<Base>'}],
                        is_admin: role === 'admin', system_enabled: false},
                    [status]: {enabled: false, available: !systemUnavailable, sdk_available: true,
                        token_configured: !systemUnavailable,
                        bots: [{key: 'tun', name: 'Fixture Bot', owner: 'Fixture Owner', token_configured: !systemUnavailable}]},
                    [reference]: {rtcm_check_enabled: false, web_check_interval_seconds: 30, rtcm_check_interval_seconds: 900},
                    [groupOtp]: {code: 'TEST-OTP', expires_at: Math.floor(Date.now() / 1000) + 60},
                };
                assert.ok(Object.hasOwn(responses, url), `Unexpected fixture request: ${url}`);
                return {ok: true, json: async () => responses[url]};
            },
        },
        CorsUI: {showToast: (level, text) => toasts.push({level, text})},
        setInterval: (callback, delay) => intervals.push({callback, delay}),
    };
    const restore = installBrowserGlobals({
        bootstrap: {Modal: class Modal {
            constructor(element) { this.element = element; }
        }},
        navigator: {clipboard: {writeText: async value => { clipboard.push(value); }}},
        setInterval: window.setInterval,
        clearInterval: timer => cleared.push(timer),
    });
    return {app: createZaloSettings(window, document), get: getElementById, restore,
        requests, toasts, clipboard, intervals, cleared, bindings, status, reference, groupOtp,
        setSystemUnavailable() { systemUnavailable = true; }};
}

test('an unauthenticated Zalo page does not fetch dashboard data or start polling', async () => {
    const ui = fixture(null);
    try {
        await ui.app.initialize();
        assert.deepEqual(ui.requests, []);
        assert.deepEqual(ui.intervals, []);
    } finally {
        ui.restore();
    }
});

test('a viewer loads personal bindings but never requests administrator status', async () => {
    const ui = fixture('viewer');
    try {
        await ui.app.initialize();
        assert.deepEqual(ui.requests.map(request => request.url), [ui.bindings]);
        assert.match(ui.get('zalo-page-subtitle').textContent, /fixture \(viewer\)/);
        assert.equal(ui.get('cors-check-section').classList.contains('d-none'), true);
        assert.equal(ui.get('otp-toggle-btn').disabled, true);
    } finally {
        ui.restore();
    }
});

test('an admin receives escaped station labels, bot availability, and scoped group OTP actions', async () => {
    const ui = fixture('admin');
    try {
        await ui.app.initialize();
        assert.deepEqual(ui.requests.map(request => request.url), [ui.bindings, ui.status, ui.reference]);
        assert.equal(ui.get('cors-check-section').classList.contains('d-none'), false);
        assert.equal(ui.get('zalo-system-badge').textContent, 'Đã tắt');
        assert.equal(ui.get('zalo-system-toggle').disabled, false);
        assert.match(ui.get('zalo-bot-overview').innerHTML, /Fixture Bot/);
        assert.match(ui.get('group-otp-station-checklist').innerHTML, /&lt;Base&gt;/);
        assert.equal(ui.intervals[0].delay, 5000);

        ui.setSystemUnavailable();
        await ui.get('zalo-system-refresh').fire('click');
        assert.equal(ui.get('zalo-system-badge').textContent, 'Thiếu token');
        assert.equal(ui.get('zalo-system-toggle').disabled, true);
        assert.match(ui.get('zalo-system-description').textContent, /Chưa cấu hình token/);

        await ui.get('copy-public-cors').fire('click');
        assert.deepEqual(ui.clipboard, ['/cors']);
        assert.equal(ui.toasts.at(-1).level, 'success');

        ui.get('group-otp-type').value = 'group_public';
        ui.get('group-otp-scope').value = 'selected';
        await ui.get('generate-group-otp').fire('click');
        const otpRequest = ui.requests.at(-1);
        assert.equal(otpRequest.url, ui.groupOtp);
        assert.equal(otpRequest.options.method, 'POST');
        assert.deepEqual(JSON.parse(otpRequest.options.body), {
            binding_type: 'group_public', station_scope_mode: 'selected', allowed_bases: ['BASE-1'],
        });
        assert.equal(ui.get('group-otp-command').textContent, '/register TEST-OTP');
        assert.equal(ui.get('group-otp-result').classList.contains('d-none'), false);
        assert.equal(ui.intervals.at(-1).delay, 250);

        ui.get('group-otp-type').value = 'cors_public';
        ui.get('group-otp-type').fire('change');
        assert.equal(ui.get('group-otp-result').classList.contains('d-none'), true);
        assert.equal(ui.get('copy-group-otp').disabled, true);
        assert.deepEqual(ui.cleared, [2]);
    } finally {
        ui.restore();
    }
});
