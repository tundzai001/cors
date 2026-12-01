const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function evaluate(source, sourcePath, context, name, nextName) {
    const start = source.indexOf(`function ${name}(`);
    const end = source.indexOf(`function ${nextName}(`, start);
    assert.notEqual(start, -1, `${name} exists`);
    assert.notEqual(end, -1, `${nextName} exists`);
    const lineOffset = source.slice(0, start).split('\n').length - 1;
    vm.runInNewContext(`${'\n'.repeat(lineOffset)}${source.slice(start, end)}`, context, {
        filename: sourcePath,
    });
}

test('user editor escapes device and rover names in checklist HTML', () => {
    const sourcePath = path.resolve(__dirname, '../../src/js/users.js');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const injected = '<img src=x onerror=alert(1)>';
    const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
    const deviceChecklist = { innerHTML: '' };
    const roverChecklist = { innerHTML: '' };
    const context = {
        escapeHtml,
        roleSelect: { value: 'viewer' },
        currentUser: { role: 'viewer' },
        deviceChecklist,
        roverChecklist,
        allRovers: [{ username: injected }],
    };
    evaluate(source, sourcePath, context, 'renderDeviceListToContainer', 'renderDeviceChecklist');
    evaluate(source, sourcePath, context, 'renderRoverChecklist', 'renderExtraMpsChecklist');

    context.renderDeviceListToContainer(deviceChecklist, [{ name: injected, serial: injected }]);
    context.renderRoverChecklist([injected]);
    for (const html of [deviceChecklist.innerHTML, roverChecklist.innerHTML]) {
        assert.ok(html.includes('&lt;img'));
        assert.ok(!html.includes('<img'));
    }
});
