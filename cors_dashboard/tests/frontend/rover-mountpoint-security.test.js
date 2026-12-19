const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/rovers-global.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const section = (start, end, async = false) => {
    const marker = `    ${async ? 'async ' : ''}function ${start}(`;
    const startIndex = source.indexOf(marker);
    const endIndex = source.indexOf(`    function ${end}(`, startIndex);
    const lineOffset = source.slice(0, startIndex).split('\n').length - 1;
    return {
        filename: sourcePath,
        code: `${'\n'.repeat(lineOffset)}${source.slice(startIndex, endIndex)}`,
    };
};
const evaluate = (code, context) => vm.runInNewContext(code.code, context, {
    filename: code.filename,
});

test('caster fields are rendered as text in live mountpoint selectors', () => {
    const injected = '"<img src=x onerror=alert(1)>';
    const list = { innerHTML: '' };
    const filter = { value: 'all', innerHTML: '' };
    const box = { classList: { remove() {} }, querySelector: () => ({}) };
    const nodes = {
        'admin-live-mountpoints-box': box,
        'admin-live-mountpoints-list': list,
        'live-mp-host-filter': filter,
    };
    const context = {
        document: { getElementById: id => nodes[id] || null },
        currentUser: { role: 'admin' },
        getAllCasterSources: () => [{ host: injected, mountpoint: injected, identifier: injected }],
        applyLiveMpFilter() {},
    };
    evaluate(section('escapeHtml', 'normalizeUsername'), context);
    evaluate(section('renderAdminLiveMountpoints', 'renderCoordinatorExtraMountpoints'), context);
    context.renderAdminLiveMountpoints();
    for (const html of [list.innerHTML, filter.innerHTML]) {
        assert.ok(html.includes('&lt;img'));
        assert.ok(html.includes('&quot;'));
        assert.ok(!html.includes('<img'));
    }
});

test('caster blocklist escapes all untrusted text and data attributes', async () => {
    const injected = '"<img src=x onerror=alert(1)>';
    const container = { innerHTML: '', querySelectorAll: () => [] };
    const context = {
        document: { getElementById: id => id === 'blocklist-mapping-container' ? container : null },
        API_HEADERS: {},
        apiFetchRaw: async () => ({ ok: true, json: async () => [{
            username: injected, mountpoint: injected, blocked_at: 0, blocked_by: injected, reason: injected,
        }] }),
    };
    evaluate(section('escapeHtml', 'normalizeUsername'), context);
    evaluate(section('renderBlocklistMapping', 'shouldSkipMountpointRefresh', true), context);
    await context.renderBlocklistMapping();
    assert.ok(container.innerHTML.includes('&lt;img'));
    assert.ok(container.innerHTML.includes('&quot;'));
    assert.ok(!container.innerHTML.includes('<img'));
});

test('rover page starts authenticated polling and binds controls after user lookup', async t => {
    const { createRoverPage } = require('../../src/js/rovers-global.js');
    const calls = [];
    const timers = [];
    t.mock.method(globalThis, 'setInterval', (_callback, delay) => timers.push(delay));

    const makeInput = () => ({
        value: '30',
        listeners: new Map(),
        classList: { toggle() {} },
        addEventListener(event, handler) { this.listeners.set(event, handler); },
    });
    const elements = Object.fromEntries(['new', 'edit'].flatMap(prefix =>
        ['expiry', 'expiry-count', 'expiry-unit', 'expiry-custom'].map(name => [prefix + '-' + name, makeInput()])));
    elements['filter-station'] = makeInput();
    const documentListeners = new Map();
    const document = {
        getElementById: id => elements[id] ?? null,
        querySelectorAll: () => [],
        addEventListener(event, handler) { documentListeners.set(event, handler); },
    };
    const responses = new Map([
        ['/api/auth/me', {role: 'admin', username: 'fixture'}],
        ['/api/caster/config', {hosts: []}],
        ['/api/devices', []],
        ['/api/rovers/all', []],
        ['/api/caster/users', {items: []}],
        ['/api/admin/caster-sources', {all: []}],
    ]);
    const window = {
        location: {search: ''},
        ApiClient: {
            async apiFetch(url, options) {
                assert.equal(options.headers.Authorization, 'Bearer fixture');
                assert.ok(responses.has(url), 'fixture covers every expected boot request');
                calls.push(url);
                return {ok: true, json: async () => responses.get(url)};
            },
        },
    };

    const page = createRoverPage({window, document, token: 'fixture'});
    assert.deepEqual(calls, []);
    assert.deepEqual(timers, []);
    await page.start();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(calls[0], '/api/auth/me');
    assert.deepEqual(new Set(calls), new Set(responses.keys()));
    assert.deepEqual(timers, [5000, 1000]);
    assert.ok(documentListeners.has('visibilitychange'));
    assert.ok(documentListeners.has('click'));
    assert.ok(elements['filter-station'].listeners.has('change'));
    assert.ok(elements['new-expiry'].listeners.has('change'));
    assert.ok(elements['edit-expiry-unit'].listeners.has('change'));
});
