const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('authenticated station popup escapes name, serial, and unknown status', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/js/react-components.js'), 'utf8');
    const escapeStart = source.indexOf('function escapeHtmlReact(');
    const escapeEnd = source.indexOf('// === PREMIUM UI COMPONENTS', escapeStart);
    const popupStart = source.indexOf('function getCorsStationPopupContent(');
    const popupEnd = source.indexOf('// === FORM COMPONENTS', popupStart);
    assert.notEqual(escapeStart, -1);
    assert.notEqual(escapeEnd, -1);
    assert.notEqual(popupStart, -1);
    assert.notEqual(popupEnd, -1);

    const context = {
        STATUS_TEXT_MAP: {online: 'ONLINE'},
        STATUS_CLASS_MAP: {online: 'bg-success'},
        getMapEffectiveStatus: device => device.status,
    };
    vm.runInNewContext(source.slice(escapeStart, escapeEnd), context);
    vm.runInNewContext(source.slice(popupStart, popupEnd), context);

    const injected = '<img src=x onerror=alert(1)>';
    const html = context.getCorsStationPopupContent(
        {name: injected, serial: injected, status: injected}, {role: 'admin'}
    );

    assert.equal((html.match(/&lt;img/g) || []).length, 3);
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('bg-secondary'));
    assert.match(source, /getCorsStationPopupContent\(device, currentUser, mapEffectiveStatus\)/);

    const valid = context.getCorsStationPopupContent(
        {name: 'Station', serial: 'BASE-1', status: 'online'}, {role: 'admin'}
    );
    assert.match(valid, /Trạm Base: Station/);
    assert.match(valid, /bg-success">ONLINE/);
    assert.match(valid, /<small>BASE-1<\/small>/);
});
