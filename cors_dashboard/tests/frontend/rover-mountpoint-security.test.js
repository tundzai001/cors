const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../src/js/rovers-global.js'), 'utf8');
const section = (start, end) => source.slice(source.indexOf(`    function ${start}(`), source.indexOf(`    function ${end}(`));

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
    vm.runInNewContext(`${section('escapeHtml', 'normalizeUsername')}\n${section('renderAdminLiveMountpoints', 'renderCoordinatorExtraMountpoints')}\nrenderAdminLiveMountpoints();`, context);
    for (const html of [list.innerHTML, filter.innerHTML]) {
        assert.ok(html.includes('&lt;img'));
        assert.ok(html.includes('&quot;'));
        assert.ok(!html.includes('<img'));
    }
});
