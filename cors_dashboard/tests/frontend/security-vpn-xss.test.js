const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('VPN intelligence escapes fingerprint, user agent, and risk label', () => {
    const sourcePath = path.resolve(__dirname, '../../src/js/security.js');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const start = source.indexOf('function renderVpnIntelligence(');
    const end = source.indexOf('function handleAttackMode(', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    const rows = [];
    const context = {
        vpnTableBody: { innerHTML: '', appendChild: row => rows.push(row) },
        escapeHtml: value => String(value).replace(/[&<>"']/g, char => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        })[char]),
        document: { createElement: () => ({ innerHTML: '' }) },
    };
    const lineOffset = source.slice(0, start).split('\n').length - 1;
    vm.runInNewContext(`${'\n'.repeat(lineOffset)}${source.slice(start, end)}`, context, {
        filename: sourcePath,
    });
    const injected = '<img src=x onerror=alert(1)>';
    context.renderVpnIntelligence([{ fingerprint: injected, user_agent: injected, risk_level: injected, ip_count: 1 }]);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].innerHTML.includes('&lt;img'));
    assert.ok(!rows[0].innerHTML.includes('<img'));
});
