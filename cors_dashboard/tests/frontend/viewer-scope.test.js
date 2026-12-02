const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '..', '..', 'src', 'js', 'main.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const page = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
const authScript = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(script => script.includes('Instant Auth Check'));

function app() {
    const timers = new Map();
    const frames = new Map();
    let nextId = 1;
    let reloads = 0;
    const renders = [];
    const classList = { add() {}, remove() {}, toggle() {} };
    const element = () => ({ classList });
    const window = {
        location: { pathname: '/', search: '', reload: () => { reloads++; } },
        addEventListener() {},
        dispatchEvent() {},
        AllStationsMap() {},
    };
    const context = vm.createContext({
        window,
        localStorage: { getItem: () => null },
        sessionStorage: { getItem: () => null },
        document: {
            readyState: 'loading',
            body: { classList },
            addEventListener() {},
            getElementById: element,
            querySelector: element,
        },
        React: { Component: class {}, createElement: (type, props) => ({ type, props }) },
        console,
        Event: class {},
        setTimeout: (fn) => { const id = nextId++; timers.set(id, fn); return id; },
        clearTimeout: (id) => timers.delete(id),
        setInterval: () => nextId++,
        clearInterval() {},
        requestAnimationFrame: (fn) => { const id = nextId++; frames.set(id, fn); return id; },
        cancelAnimationFrame: (id) => frames.delete(id),
    });
    vm.runInContext(authScript, context);
    vm.runInContext(source, context, { filename: sourcePath });
    context.renders = renders;
    vm.runInContext('mapRoot = { render: tree => renders.push(tree) }', context);
    return {
        context,
        window,
        renders,
        get reloads() { return reloads; },
        flushTimers() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(fn => fn()); },
        flushFrames() { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(fn => fn()); },
        message(value) { context.message = value; vm.runInContext('handleWebSocketMessage(message)', context); },
    };
}

test('opening Map renders without waiting for station telemetry', () => {
    const ui = app();
    ui.window.switchView('map');
    ui.flushFrames();
    assert.equal(ui.renders.length, 1);
    assert.equal(ui.renders[0].type, ui.window.AllStationsMap);
});

test('viewer receives an assigned station despite different owner and serial case', () => {
    const ui = app();
    ui.window.globalState.currentUser = { id: 20, role: 'viewer' };
    ui.window.globalState.devices = [{ serial: 'TV869', status: 'offline' }];
    ui.message({ type: 'status_update', data: { serial: 'tv869', user_id: 99, status: 'online' } });
    ui.flushTimers();
    assert.equal(ui.window.globalState.devices.length, 1);
    assert.equal(ui.window.globalState.devices[0].status, 'online');

    ui.message({ type: 'status_update', data: { serial: 'OTHER', status: 'online' } });
    ui.flushTimers();
    assert.equal(ui.window.globalState.devices.length, 1);
});

test('assignment changes reload only the affected viewer', () => {
    const ui = app();
    ui.window.globalState.currentUser = { id: 20, role: 'viewer' };
    ui.message({ type: 'user_assignment_updated', data: { user_id: 21 } });
    assert.equal(ui.reloads, 0);
    ui.message({ type: 'user_assignment_updated', data: { user_id: 20 } });
    assert.equal(ui.reloads, 1);
});

test('unsynced station updates retain desired configuration and normalize offline state', () => {
    const ui = app();
    ui.window.globalState.currentView = 'homepage';
    ui.window.globalState.devices = [{
        serial: 'OWN', name: 'Owned station', status: 'online', detected_chip_type: 'Unicorecomm',
        base_config: { coords: { lat: 20, lon: 106 } },
        service_config: { serverhost1: 'caster.test', password1: 'synthetic-secret' },
        is_provisioned: true, bps: 80, ntrip_connected: true,
        ntrip_status: { server1: { connected: true, bps: 80 } },
    }];

    ui.context.updateGlobalDevices({
        serial: 'OWN', status: 'offline', status_revision: 1, server_received_at: 50,
        is_synced: false, service_config: { serverhost1: 'partial.test' },
    });

    const station = ui.window.globalState.devices[0];
    assert.equal(station.offline_since, 50);
    assert.equal(station.detected_chip_type, 'Unicorecomm');
    assert.equal(station.name, 'Owned station');
    assert.deepEqual(station.base_config, { coords: { lat: 20, lon: 106 } });
    assert.deepEqual(station.service_config, {
        serverhost1: 'caster.test', password1: 'synthetic-secret',
    });
    assert.equal(station.is_provisioned, true);
    assert.equal(station.bps, 0);
    assert.equal(station.ntrip_connected, false);
});

test('status batching rejects older packets but accepts a newer receipt after revision reset', () => {
    const ui = app();
    ui.window.globalState.currentView = 'homepage';
    ui.window.globalState.devices = [{ serial: 'OWN', status: 'online' }];

    ui.context.enqueueStatusUpdate({ serial: 'OWN', status: 'rebooting', status_revision: 9, server_received_at: 100 });
    ui.context.flushPendingStatusUpdates();
    ui.context.enqueueStatusUpdate({ serial: 'OWN', status: 'online', status_revision: 8, server_received_at: 99 });
    ui.context.flushPendingStatusUpdates();
    assert.equal(ui.window.globalState.devices[0].status, 'rebooting');

    ui.context.enqueueStatusUpdate({ serial: 'OWN', status: 'online', status_revision: 1, server_received_at: 101 });
    ui.context.flushPendingStatusUpdates();
    assert.equal(ui.window.globalState.devices[0].status, 'online');
});

test('NTRIP telemetry clamps invalid values and overlays live stream state', () => {
    const ui = app();
    const station = {
        ntrip_stats: { server1_bps: '12', server2_bps: -4, rtcm_input_bps: 'invalid' },
        ntrip_status: { server1: { connected: false }, server2: false },
        ntrip_stream_state: { server1: { enabled: true, mountpoint: 'OWN.MP' }, server2: { on_demand: true } },
    };
    ui.context.normalizeDeviceNtripStatus(station, null);
    assert.equal(station.bps, 12);
    assert.equal(station.rtcm_input_bps, 0);
    assert.equal(station.ntrip_connected, true);
    assert.equal(station.ntrip_status.server1.connected, true);
    assert.equal(station.ntrip_status.server1.enabled, true);
    assert.equal(station.ntrip_status.server1.mountpoint, 'OWN.MP');
    assert.equal(station.ntrip_status.server2.bps, 0);
    assert.equal(station.ntrip_status.server2.on_demand, true);

    const retained = { status: 'online' };
    ui.context.normalizeDeviceNtripStatus(retained, {
        ntrip_status: { server1: { connected: true, bps: 20 } }, bps: 20, ntrip_connected: true,
    });
    assert.equal(retained.bps, 20);
    assert.equal(retained.ntrip_connected, true);

    const offline = { status: 'offline', bps: 99, ntrip_connected: true };
    ui.context.normalizeDeviceNtripStatus(offline, null);
    assert.equal(offline.bps, 0);
    assert.equal(offline.ntrip_connected, false);
    assert.equal(offline.ntrip_status.server2.connected, false);
});

test('satellite updates retain known position when RTCM only reports signal strength', () => {
    const ui = app();
    ui.window.globalState.currentView = 'homepage';
    ui.context.handleNmeaUpdateMessage({ type: 'GSV', satellites: [
        { id: 'GPS:1', prn: 1, azimuth: 82, elevation: 36, snr: 40 },
    ] });
    ui.context.handleRtcmSignalUpdate('OWN', {
        packets: { s1: 5 },
        satellites: [{ id: 'GPS:1', prn: 1, azimuth: 0, elevation: 0, snr: 48 }],
    });
    ui.context.updateTrackedSatellites([1]);

    const satellite = ui.window.getCurrentNmeaData().satellites['GPS:1'];
    assert.equal(satellite.azimuth, 82);
    assert.equal(satellite.elevation, 36);
    assert.equal(satellite.snr, 48);
    assert.equal(satellite.telemetry_source, 'rtcm');
    assert.equal(satellite.isTracking, true);
    assert.deepEqual(ui.window.getCurrentNmeaData().rtcm.packets, { s1: 5 });
});

test('station filtering is cached by state version and sorts names naturally', () => {
    const ui = app();
    ui.window.globalState.devices = [
        { serial: 'S10', name: 'PT 10' }, { serial: 'S2', name: 'PT 2' }, { serial: 'S1', name: 'Alpha' },
    ];
    ui.window.globalState.searchTerm = 'pt';
    ui.window.globalState.stateVersion = 3;

    const filtered = ui.context.getFilteredDevices();
    assert.deepEqual(Array.from(filtered, item => item.name), ['PT 2', 'PT 10']);
    assert.equal(ui.context.getFilteredDevices(), filtered);
    ui.window.globalState.searchTerm = 'alpha';
    ui.window.globalState.stateVersion++;
    assert.deepEqual(Array.from(ui.context.getFilteredDevices(), item => item.name), ['Alpha']);
});
