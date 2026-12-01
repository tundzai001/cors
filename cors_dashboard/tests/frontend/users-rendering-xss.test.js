const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function evaluate(source, context, name, nextName) {
    const start = source.indexOf(`function ${name}(`);
    const end = source.indexOf(`function ${nextName}(`, start);
    assert.notEqual(start, -1, `${name} exists`);
    assert.notEqual(end, -1, `${nextName} exists`);
    vm.runInNewContext(source.slice(start, end), context);
}

test('user editor escapes device and rover names in checklist HTML', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/js/users.js'), 'utf8');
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
    evaluate(source, context, 'renderDeviceListToContainer', 'renderDeviceChecklist');
    evaluate(source, context, 'renderRoverChecklist', 'renderExtraMpsChecklist');

    context.renderDeviceListToContainer(deviceChecklist, [{ name: injected, serial: injected }]);
    context.renderRoverChecklist([injected]);
    for (const html of [deviceChecklist.innerHTML, roverChecklist.innerHTML]) {
        assert.ok(html.includes('&lt;img'));
        assert.ok(!html.includes('<img'));
    }
});
