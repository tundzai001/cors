const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('authenticated station popup escapes name, serial, and unknown status', () => {
    const sourcePath = path.resolve(__dirname, '../../src/js/react-components.js');
    const source = fs.readFileSync(sourcePath, 'utf8');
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
    const escapeOffset = source.slice(0, escapeStart).split('\n').length - 1;
    const popupOffset = source.slice(0, popupStart).split('\n').length - 1;
    vm.runInNewContext(`${'\n'.repeat(escapeOffset)}${source.slice(escapeStart, escapeEnd)}`, context, {
        filename: sourcePath,
    });
    vm.runInNewContext(`${'\n'.repeat(popupOffset)}${source.slice(popupStart, popupEnd)}`, context, {
        filename: sourcePath,
    });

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
