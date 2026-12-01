const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('Rover table escapes user-controlled row fields', () => {
    const sourcePath = path.resolve(__dirname, '../../src/js/rovers-global.js');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const start = source.indexOf('function createRoverRowElement(');
    const end = source.indexOf('function patchEditedRoverRow(', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    const context = {
        document: { createElement: () => ({ dataset: {}, style: {}, innerHTML: '' }) },
        escapeHtml: value => String(value).replace(/[&<>"']/g, char => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        })[char]),
        normalizeUsername: value => String(value).toLowerCase(),
        getRoverRowIcons: () => ({ dbBadge: '', showPosIcon: '', autoSaveFixedPointsIcon: '', autoSaveSessionsIcon: '' }),
        parseCasterHosts: () => [],
        getRoverServerBadges: () => '',
        normalizeMountpointList: values => values,
        getRoverConnectionInfo: () => ({ allActiveConns: [], activeConnsHtml: '' }),
        getRoverRowStatus: () => ({ expiresHtml: '', syncHtml: '', sessionHtml: '', blockedHtml: '' }),
        getRoverActionHtml: () => '',
        getRoverConnectionLimit: () => '',
        selectedRoverKeys: new Set(),
        getRoverKey: () => 'key',
    };
    const lineOffset = source.slice(0, start).split('\n').length - 1;
    vm.runInNewContext(`${'\n'.repeat(lineOffset)}${source.slice(start, end)}`, context, {
        filename: sourcePath,
    });
    const injected = '<img src=x onerror=alert(1)>';
    const row = context.createRoverRowElement({
        username: injected, password: injected, mountpoints: [injected], type: 'db', caster_infos: [],
    });
    assert.ok(row.innerHTML.includes('&lt;img'));
    assert.ok(!row.innerHTML.includes('<img'));
});
