const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/main.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function publicMapContext(loadStations) {
    const listeners = new Map();
    const calls = { fetch: [], attach: [], fitBounds: [], detach: 0, focus: 0 };
    const modal = { addEventListener: (event, listener) => listeners.set(event, listener) };
    const host = {};
    const status = {
        setAttribute(key, value) { this[key] = value; },
        removeAttribute(key) { delete this[key]; },
    };
    const window = {
        createMapboxGlobeView: () => ({
            async attach(target, options) {
                calls.attach.push({ target, options });
                options.onReady({ fitBounds: (bounds, settings) => calls.fitBounds.push({ bounds, settings }) });
            },
            detach() { calls.detach++; },
        }),
    };
    const trigger = { focus() { calls.focus++; } };
    let mounting;
    const context = vm.createContext({
        window,
        document: { getElementById: id => ({ publicMapModal: modal, publicMapContainer: host, publicMapStatus: status })[id] },
        bootstrap: { Modal: { getOrCreateInstance: () => ({ show(element) {
            assert.equal(element, trigger);
            mounting = listeners.get('shown.bs.modal')();
        } }) } },
        fetch: async (url, options) => {
            calls.fetch.push({ url, signal: options.signal });
            return loadStations();
        },
        AbortController,
    });
    const escapeStart = source.indexOf('function escapeHtmlMain(');
    const escapeEnd = source.indexOf('\nfunction isMainPublicRoute(', escapeStart);
    const mapStart = source.indexOf('function publicMapStations(');
    assert.notEqual(mapStart, -1);
    vm.runInContext(source.slice(escapeStart, escapeEnd), context, { filename: sourcePath });
    vm.runInContext(source.slice(mapStart), context, { filename: sourcePath });
    return {
        calls, status, host,
        open() { window.openPublicMap(trigger); return mounting; },
        close() {
            listeners.get('hide.bs.modal')();
            listeners.get('hidden.bs.modal')();
        },
    };
}

test('public Mapbox renders escaped station names, corrects reversed coordinates and fits valid stations', async () => {
    const ui = publicMapContext(async () => ({
        ok: true,
        json: async () => [
            { serial: 'A', name: '<b>Station</b>', lat: 20.1, lon: 106.2, status: 'online' },
            { serial: 'B', name: 'Reversed coordinates', lat: 106.3, lon: 20.2, status: 'offline' },
            { serial: 'C', name: 'Invalid coordinates', lat: 70, lon: 200, status: 'online' },
        ],
    }));

    await ui.open();

    assert.deepEqual(ui.calls.fetch.map(call => call.url), ['/api/public/map-stations']);
    const [{ target, options }] = ui.calls.attach;
    assert.equal(target, ui.host);
    assert.equal(options.projection, 'mercator');
    assert.equal(options.stations.length, 2);
    assert.equal(options.stations[1].coords.lat, 20.2);
    assert.equal(options.stations[1].coords.lon, 106.3);
    assert.match(options.stationPopup(options.stations[0]), /&lt;b&gt;Station&lt;\/b&gt;/);
    assert.equal(ui.calls.fitBounds.length, 1);
    assert.equal(ui.status.hidden, true);

    ui.close();
    assert.equal(ui.calls.detach, 1);
    assert.equal(ui.calls.focus, 1);
    await ui.open();
    assert.equal(ui.calls.attach.length, 2);
    ui.close();
});

test('closing public Mapbox aborts a pending load and never attaches a stale renderer', async () => {
    let respond;
    const ui = publicMapContext(() => new Promise(resolve => { respond = resolve; }));
    const opening = ui.open();
    ui.close();
    assert.equal(ui.calls.fetch[0].signal.aborted, true);

    respond({ ok: true, json: async () => [] });
    await opening;
    assert.equal(ui.calls.attach.length, 0);
});
