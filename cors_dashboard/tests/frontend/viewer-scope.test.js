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

test('public station paths normalize names and resolve names or serials', () => {
    const ui = app();
    const station = { serial: 'SN-42', name: 'Trạm Hà Nội / 2' };
    ui.window.globalState.devices = [station];

    assert.equal(ui.context.toStationSlug(station.name), 'tram.ha.noi.2');
    assert.equal(ui.context.resolveDeviceFromStationPath('SN-42'), station);
    assert.equal(ui.context.resolveDeviceFromStationPath(encodeURIComponent(station.name)), station);
    assert.equal(ui.context.resolveDeviceFromStationPath('missing'), null);
    assert.equal(ui.context.buildPublicStationPath(station), '/station/tram.ha.noi.2');
    assert.equal(ui.context.isMainPublicRoute('/station/tram.ha.noi.2'), true);
    assert.equal(ui.context.isMainPublicRoute('/private'), false);
});

test('component loading succeeds immediately and respects an expired timeout', async () => {
    const ui = app();
    const component = function PublicPage() {};
    ui.window.PublicPage = component;

    assert.equal(await ui.context.waitForGlobalComponent('PublicPage'), component);
    assert.equal(await ui.context.waitForGlobalComponent('NotLoaded', 0, 1), null);
});

test('selected station status accepts scoped telemetry and calculates latency', () => {
    const ui = app();
    ui.window.globalState.currentUser = { id: 7, role: 'coordinator' };
    ui.window.globalState.selectedDeviceSerial = 'OWN';
    ui.window.globalState.devices = [{ serial: 'OWN', status: 'offline' }];
    const status = {
        status: 'online', timestamp: 90, agent_timestamp: 90, server_received_at: 95,
        nmea_data: { gga: { fix_quality: 4 }, base_coords: { lat: 20, lon: 106 } },
    };

    ui.context.handleStatusUpdateMessage(' own ', status);
    ui.flushTimers();

    assert.equal(status.serial, 'OWN');
    assert.equal(status.measured_latency, 5);
    assert.equal(ui.window.globalState.devices[0].status, 'online');
    assert.deepEqual(ui.window.getCurrentNmeaData().gga, { fix_quality: 4 });
    assert.deepEqual(ui.window.getCurrentNmeaData().base_coords, { lat: 20, lon: 106 });
});

test('NMEA updates retain GGA, GSA and GST while ignoring unsupported messages', () => {
    const ui = app();
    ui.context.handleNmeaUpdateMessage({ type: 'GSV', satellites: [
        { id: 'GPS:8', prn: 8, azimuth: 120, elevation: 40, snr: 35 },
    ] });
    ui.context.handleNmeaUpdateMessage({ type: 'GSA', active_sats: [8], pdop: 1.2 });
    ui.context.handleNmeaUpdateMessage({ type: 'GGA', latitude: 20, longitude: 106 });
    ui.context.handleNmeaUpdateMessage({ type: 'GST', hacc: 0.4 });
    const before = ui.window.getCurrentNmeaData();
    ui.context.handleNmeaUpdateMessage({ type: 'UNKNOWN', value: true });

    const current = ui.window.getCurrentNmeaData();
    assert.equal(current, before);
    assert.equal(current.gsa.pdop, 1.2);
    assert.equal(current.gga.latitude, 20);
    assert.equal(current.gst.hacc, 0.4);
    assert.equal(current.satellites['GPS:8'].isTracking, true);
});

test('public station bootstrap loads the map summary and normalizes device fields', async () => {
    const ui = app();
    const calls = [];
    ui.window.ApiClient = {
        apiFetch: async url => {
            calls.push(url);
            return {
                ok: true,
                json: async () => url.endsWith('network-summary')
                    ? { online: 3 }
                    : [{
                        serial: 'PUBLIC-1', name: 'Public station', status: 'online', timestamp: 10,
                        bps: 12, ntrip_connected: true, lat: 20.9, lon: 105.8,
                        detected_chip_type: 'Unicorecomm', system_info: { firmware: '1.0' },
                    }],
            };
        },
    };

    await ui.context.loadInitialDevices();

    assert.deepEqual(calls, ['/api/public/map-stations', '/api/public/network-summary']);
    assert.deepEqual(ui.window.globalState.publicNetworkSummary, { online: 3 });
    assert.equal(ui.window.globalState.devices[0].serial, 'PUBLIC-1');
    assert.deepEqual(JSON.parse(JSON.stringify(ui.window.globalState.devices[0].base_config.coords)), { lat: 20.9, lon: 105.8 });
    assert.deepEqual(ui.window.globalState.devices[0].system_info, { firmware: '1.0' });
});

test('authenticated station bootstrap uses the scoped map endpoint', async () => {
    const ui = app();
    const calls = [];
    ui.context.localStorage.getItem = key => key === 'access_token' ? 'synthetic-token' : null;
    ui.window.ApiClient = {
        apiFetch: async url => {
            calls.push(url);
            return { ok: true, json: async () => [{ serial: 'OWN', lat: 20, lon: 106, alt: 5 }] };
        },
    };

    await ui.context.loadInitialDevices();

    assert.deepEqual(calls, ['/api/map/stations']);
    assert.deepEqual(JSON.parse(JSON.stringify(ui.window.globalState.devices[0].base_config.coords)), { lat: 20, lon: 106, alt: 5 });
});

test('public map escapes popup text and ignores invalid coordinates', async () => {
    const ui = app();
    const markers = [];
    const fitted = [];
    const view = [];
    const map = {
        invalidateSize() {},
        fitBounds(bounds, options) { fitted.push({ bounds, options }); },
        setView(coords, zoom) { view.push({ coords, zoom }); },
    };
    const modal = { classList: { contains: () => true }, addEventListener() {} };
    ui.context.document.getElementById = id => id === 'publicMapModal' ? modal : null;
    ui.context.bootstrap = { Modal: { getOrCreateInstance: () => ({ show() {} }) } };
    ui.window.Leaflet = {
        map: () => map,
        tileLayer: () => ({ addTo() {} }),
        control: { layers: () => ({ addTo() {} }) },
        divIcon: options => options,
        marker: coords => ({
            addTo: () => ({ bindPopup: popup => markers.push({ coords, popup }) }),
        }),
    };
    ui.context.fetch = async () => ({
        ok: true,
        json: async () => [
            { name: '<img src=x onerror=alert(1)>', serial: 'A', status: 'online', lat: 20.5, lon: 105.5 },
            { name: 'Reversed coordinates', status: 'offline', lat: 106.2, lon: 20.2 },
            { name: 'Invalid coordinates', status: 'online', lat: 0, lon: 0 },
        ],
    });

    const opening = ui.window.openPublicMap();
    ui.flushTimers();
    await opening;
    ui.flushTimers();

    assert.equal(markers.length, 2);
    assert.match(markers[0].popup, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.deepEqual(JSON.parse(JSON.stringify(markers.map(marker => marker.coords))), [[20.5, 105.5], [20.2, 106.2]]);
    assert.deepEqual(JSON.parse(JSON.stringify(ui.window.publicMapBounds)), [[20.5, 105.5], [20.2, 106.2]]);
    assert.equal(fitted.length, 2);
    assert.deepEqual(view, []);
});

test('view and auth helpers update the page controls for the active route', () => {
    const ui = app();
    const classes = new Map();
    const classListFor = id => {
        if (!classes.has(id)) classes.set(id, new Set());
        const values = classes.get(id);
        return {
            add: (...names) => names.forEach(name => values.add(name)),
            remove: (...names) => names.forEach(name => values.delete(name)),
            toggle: (name, force) => {
                const enabled = force === undefined ? !values.has(name) : force;
                if (enabled) values.add(name); else values.delete(name);
                return enabled;
            },
            contains: name => values.has(name),
        };
    };
    const elements = new Map();
    ui.context.document.getElementById = id => {
        if (!elements.has(id)) elements.set(id, { classList: classListFor(id), textContent: '' });
        return elements.get(id);
    };
    ui.context.document.querySelector = () => ({ classList: classListFor('navbar') });
    ui.context.document.body.classList = classListFor('body');

    ui.window.globalState.currentUser = { username: 'admin', role: 'admin' };
    ui.context.updateStaticUI();
    assert.equal(elements.get('user-info').textContent, 'admin (ADMIN)');
    ui.context.updateViewLayout('homepage', 'dashboard');
    assert.equal(classes.get('body').has('landing-view-active'), true);
    assert.equal(classes.get('view-homepage').has('d-none'), false);
    assert.equal(classes.get('view-dashboard').has('d-none'), true);

    ui.context.localStorage.getItem = key => key === 'access_token' ? 'synthetic-token' : null;
    ui.window.location.search = '?view=map';
    ui.context.updateAuthButtons();
    assert.equal(classes.get('login-btn').has('d-none'), true);
    assert.equal(classes.get('logout-btn').has('d-none'), false);
    assert.equal(classes.get('back-home-btn').has('d-none'), false);

    ui.context.localStorage.getItem = () => null;
    ui.window.location.search = '';
    ui.context.updateAuthButtons();
    assert.equal(classes.get('login-btn').has('d-none'), false);
    assert.equal(classes.get('logout-btn').has('d-none'), true);
    assert.equal(classes.get('back-home-btn').has('d-none'), true);
});

test('device rename rejects blank names and updates the device on success', async () => {
    const ui = app();
    const toasts = [];
    const requests = [];
    ui.window.CorsUI = { showToast: (type, message) => toasts.push({ type, message }) };
    ui.window.logActivity = () => {};
    ui.window.globalState.devices = [{ serial: 'OWN', name: 'Old name' }];
    ui.window.ApiClient = {
        apiFetch: async (url, options) => {
            requests.push({ url, options });
            return { ok: true, status: 200, json: async () => ({}) };
        },
    };

    await ui.window.handleRenameDevice('OWN', '   ');
    assert.equal(requests.length, 0);
    assert.equal(toasts[0].type, 'danger');
    await ui.window.handleRenameDevice('OWN', 'New name');

    assert.equal(requests[0].url, '/api/devices/OWN/name');
    assert.equal(JSON.parse(requests[0].options.body).name, 'New name');
    assert.equal(ui.window.globalState.devices[0].name, 'New name');
    assert.equal(toasts.at(-1).type, 'success');
});

test('service configuration retains saved credentials when caster delivery is unavailable', async () => {
    const ui = app();
    const toasts = [];
    ui.window.CorsUI = { showToast: (type, message) => toasts.push({ type, message }) };
    ui.window.logActivity = () => {};
    ui.window.globalState.devices = [{
        serial: 'OWN', service_config: { serverhost1: 'old.test', password1: 'old-synthetic-secret' },
        server_config_lock: { locked_servers: [2], serverhost1: 'old.test' },
    }];
    ui.window.ApiClient = {
        apiFetch: async () => ({
            ok: false, status: 503,
            json: async () => ({
                service_config: { serverhost1: 'new.test', password1: 'synthetic-secret' },
                delivered: false,
            }),
        }),
    };

    const result = await ui.context.handleConfigureService('OWN', {
        serverhost1: 'new.test', password1: 'synthetic-secret',
    });

    assert.equal(result.delivered, false);
    assert.equal(result.service_config.password1, 'synthetic-secret');
    assert.equal(ui.window.globalState.devices[0].service_config.serverhost1, 'new.test');
    assert.equal(ui.window.globalState.devices[0].service_config.password1, 'synthetic-secret');
    assert.equal(ui.window.globalState.devices[0].is_synced, false);
    assert.equal(toasts.at(-1).type, 'danger');
});
