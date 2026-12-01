const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function sourceFile(relativePath) {
    const filename = path.resolve(__dirname, relativePath);
    return { filename, source: fs.readFileSync(filename, 'utf8') };
}

function evaluateFunctions(file, context, functions) {
    const sections = functions.map(([name, nextName]) => {
        const start = file.source.indexOf(`function ${name}(`);
        const end = nextName.startsWith('const ')
            ? file.source.indexOf(nextName, start)
            : file.source.indexOf(`function ${nextName}(`, start);
        assert.notEqual(start, -1, `${name} exists`);
        assert.notEqual(end, -1, `${nextName} exists`);
        const lineOffset = file.source.slice(0, start).split('\n').length - 1;
        return `${'\n'.repeat(lineOffset)}${file.source.slice(start, end)}`;
    });
    vm.runInNewContext(sections.join('\n'), context, { filename: 'security-function-extract.js' });
}

test('Rover popups escape caster and device supplied fields', () => {
    const injected = '<img src=x onerror=alert(1)>';
    const react = sourceFile('../../src/js/react-components.js');
    const reactContext = { getRoverStatusMeta: () => ({ label: injected }) };
    evaluateFunctions(react, reactContext, [
        ['escapeHtmlReact', 'const MetricLineChart ='],
        ['getRoverPopupContent', 'updateRoverMapMarker'],
    ]);
    const reactHtml = reactContext.getRoverPopupContent({
        username: injected, receiver_id: injected, mountpoint: injected, status: injected, nsv: injected,
    });

    const map = sourceFile('../../src/js/stations-map.js');
    const mapContext = {};
    evaluateFunctions(map, mapContext, [
        ['escapeHtml', 'roverPopupHtml'],
        ['roverPopupHtml', 'updateRoverMarker'],
    ]);
    const mapHtml = mapContext.roverPopupHtml({
        username: injected, receiver_id: injected, mountpoint: injected, nsv: injected,
    }, { label: injected });

    for (const html of [reactHtml, mapHtml]) {
        assert.ok(html.includes('&lt;img'));
        assert.ok(!html.includes('<img'));
    }
});

test('station map popup escapes untrusted station, coordinate, and caster fields', () => {
    const injected = '<img src=x onerror=alert(1)>';
    const map = sourceFile('../../src/js/stations-map.js');
    const context = {
        window: { CorsUI: { getStatusMeta: () => ({ color: 'green', label: injected }), formatSpeed: () => '1 KB/s' } },
        getCoords: () => ({ lat: 10, lon: 20, source: injected }),
    };
    evaluateFunctions(map, context, [
        ['escapeHtml', 'roverPopupHtml'],
        ['popupHtml', 'referenceNetworkMeta'],
    ]);
    const html = context.popupHtml({ name: injected, serial: injected, status: injected }, injected, {
        host: injected, mountpoint: injected, bps: 1,
    });

    assert.ok(html.includes('&lt;img'));
    assert.ok(!html.includes('<img'));
});
