const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('public station popup escapes the station name', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/js/main.js'), 'utf8');
    const start = source.indexOf('function escapeHtmlMain(');
    const end = source.indexOf('\nfunction isMainPublicRoute(', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);

    const context = {};
    vm.runInNewContext(source.slice(start, end), context);
    const injected = '<img src=x onerror=alert(1)>';
    const html = `<strong>${context.escapeHtmlMain(injected)}</strong>`;

    assert.ok(html.includes('&lt;img'));
    assert.ok(!html.includes('<img'));
    assert.match(source, /<strong[^>]*>\$\{escapeHtmlMain\(st\.name \|\| st\.serial \|\| 'Station'\)\}<\/strong>/);
});
