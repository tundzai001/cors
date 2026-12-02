const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/main.js');
const source = fs.readFileSync(sourcePath, 'utf8');

test('public station popup escapes the station name', () => {
    const start = source.indexOf('function escapeHtmlMain(');
    const end = source.indexOf('\nfunction isMainPublicRoute(', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);

    const context = {};
    const lineOffset = source.slice(0, start).split('\n').length - 1;
    vm.runInNewContext(`${'\n'.repeat(lineOffset)}${source.slice(start, end)}`, context, {
        filename: sourcePath,
    });
    const injected = '<img src=x onerror=alert(1)>';
    const html = `<strong>${context.escapeHtmlMain(injected)}</strong>`;

    assert.ok(html.includes('&lt;img'));
    assert.ok(!html.includes('<img'));
    assert.match(source, /<strong[^>]*>\$\{escapeHtmlMain\(st\.name \|\| st\.serial \|\| 'Station'\)\}<\/strong>/);
});

function publicMapContext(stations, initialMap = null) {
    const popups = [];
    const markers = [];
    const calls = {fetch: 0, fitBounds: 0, setView: 0, map: 0};
    const modal = {classList: {contains: () => true}, addEventListener() {}};
    const map = {
        invalidateSize() {},
        fitBounds(bounds) { calls.fitBounds++; calls.bounds = bounds; },
        setView(center) { calls.setView++; calls.center = center; },
    };
    const layer = {addTo() { return this; }};
    const leaflet = {
        map() { calls.map++; return map; },
        tileLayer() { return layer; },
        control: {layers() { return layer; }},
        divIcon(options) { return options; },
        marker(coords) {
            markers.push(coords);
            return {addTo() { return this; }, bindPopup(html) { popups.push(html); return this; }};
        },
    };
    const window = {Leaflet: leaflet};
    if (initialMap) window.publicMapInstance = map;
    const context = vm.createContext({
        window,
        document: {getElementById: id => id === 'publicMapModal' ? modal : null},
        bootstrap: {Modal: {getOrCreateInstance: () => ({show() {}})}},
        fetch: async () => { calls.fetch++; return {ok: true, json: async () => stations}; },
        setTimeout: callback => { callback(); return 1; },
        console: {error() {}},
    });
    const escapeStart = source.indexOf('function escapeHtmlMain(');
    const escapeEnd = source.indexOf('\nfunction isMainPublicRoute(', escapeStart);
    const mapStart = source.indexOf('window.openPublicMap = async function() {');
    assert.notEqual(escapeStart, -1);
    assert.notEqual(escapeEnd, -1);
    assert.notEqual(mapStart, -1);
    vm.runInContext(`${'\n'.repeat(source.slice(0, escapeStart).split('\n').length - 1)}${source.slice(escapeStart, escapeEnd)}`, context, {filename: sourcePath});
    vm.runInContext(`${'\n'.repeat(source.slice(0, mapStart).split('\n').length - 1)}${source.slice(mapStart)}`, context, {filename: sourcePath});
    return {context, calls, markers, popups};
}

test('public map filters invalid coordinates and escapes station data in rendered popups', async () => {
    const ui = publicMapContext([
        {name: '<img src=x onerror=alert(1)>', lat: 20.1, lon: 106.2, status: 'online', detected_chip_type: 'VIRTUAL'},
        {name: 'Reversed coordinates', lat: 106.3, lon: 20.2, status: 'offline'},
        {name: 'Unknown status', lat: 20.3, lon: 106.3, status: '<img src=x onerror=alert(2)>'},
        {name: 'Invalid coordinates', lat: 70, lon: 200, status: 'online'},
    ]);

    await ui.context.window.openPublicMap();

    assert.equal(ui.calls.fetch, 1);
    assert.equal(ui.markers.length, 3);
    assert.deepEqual(Array.from(ui.markers[1]), [20.2, 106.3]);
    assert.equal(ui.popups.length, 3);
    assert.ok(ui.popups[0].includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!ui.popups[0].includes('<img'));
    assert.ok(ui.popups[0].includes('VIRTUAL'));
    assert.ok(ui.popups[2].includes('&lt;IMG SRC=X ONERROR=ALERT(2)&gt;'));
    assert.ok(!ui.popups[2].includes('<IMG'));
    assert.equal(ui.calls.fitBounds, 2);
});

test('public map reuses the open map without another station request', async () => {
    const ui = publicMapContext([], true);

    await ui.context.window.openPublicMap();

    assert.equal(ui.calls.map, 0);
    assert.equal(ui.calls.fetch, 0);
    assert.equal(ui.calls.setView, 2);
});
