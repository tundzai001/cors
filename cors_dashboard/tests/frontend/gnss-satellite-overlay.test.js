const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/gnss-satellite-overlay.js');

function loadOverlay(overrides = {}) {
    const icons = [];
    const window = {
        L: {divIcon: options => (icons.push(options), options)},
        CorsDashboardShared: {getLeaflet: () => window.L},
        ...overrides,
    };
    const context = vm.createContext({
        window,
        document: {visibilityState: 'visible'},
        console: {error() {}, warn() {}},
        setInterval: () => 1, clearInterval() {},
        fetch: async () => ({ok: false, status: 503, json: async () => ({})}),
    });
    vm.runInContext(fs.readFileSync(sourcePath, 'utf8'), context, {filename: sourcePath});
    return {overlay: window.GnssSatelliteOverlay, window, icons};
}

test('RTCM matching accepts fresh PRNs, normalizes aliases, and ignores stale or unrelated data', () => {
    const now = Date.now();
    const {overlay, window} = loadOverlay();
    window.globalState = {selectedDeviceSerial: 'PI-1'};
    const satellites = {
        gps: {id: 'RTCM:G07', constellationKey: 'gps', code: 'G07', lastSeen: now},
        duplicate: {id: 'rtcm:alias-gps', constellationKey: 'us', code: '7', lastSeen: now - 1000},
        stale: {id: 'RTCM:G09', system: 'gps', prn: 9, lastSeen: now - 16000},
        future: {id: 'RTCM:G10', system: 'gps', prn: 10, lastSeen: now + 1000},
        unrelated: {id: 'G11', system: 'gps', prn: 11, lastSeen: now},
    };
    window.getCurrentNmeaData = () => ({satellites});
    assert.deepEqual([...overlay.getLiveRtcmSatellites({serial: 'PI-1'})].map(sat => sat.id), ['RTCM:G07']);
    assert.equal(overlay.getLiveRtcmSatellites({serial: 'PI-2'}).length, 0);
    assert.equal(overlay.getRtcmSatelliteKey({system: 'qzss', prn: 1}), 'qzss:193');
    assert.equal(overlay.getRtcmSatelliteCode({system: 'qzss', prn: 1}), 'J193');
    assert.equal(overlay.getRtcmSatelliteCode({system: 'glonass', prn: 7}), 'R07');
    assert.equal(overlay.getRtcmSatelliteKey({system: 'gps', code: 'G?07'}), null);
    assert.equal(overlay.getRtcmSatelliteCode({id: 'unknown-prn'}), 'unknown-prn');
    assert.equal(overlay.getLiveRtcmSatellite({system: 'gps', prn: 7}, {serial: 'PI-1'}, [satellites.gps]), satellites.gps);
    assert.equal(overlay.getLiveRtcmSatellite({system: 'gps', prn: 7}, null, [satellites.gps]), null);
});

test('renderer emits satellite, orbit, IPP, and RTCM status features for the selected station', () => {
    const now = Date.now();
    const frame = [];
    const {overlay, window} = loadOverlay({
        satellite: {
            gstime: () => 1,
            propagate: () => ({position: {x: 1, y: 2, z: 3}}),
            eciToGeodetic: () => ({latitude: 0.5, longitude: 3.3, height: 20200}),
            degreesLat: radians => radians * 180 / Math.PI,
            degreesLong: radians => radians * 180 / Math.PI,
            eciToEcf: position => position,
            ecfToLookAngles: () => ({azimuth: 1.1, elevation: 0.5}),
        },
        globalState: {selectedDeviceSerial: 'PI-1'},
        getCurrentNmeaData: () => ({satellites: {
            gps: {id: 'RTCM:G07', talker: 'RTCM', constellationKey: 'gps', code: 'G07', lastSeen: now, snr: 42},
        }}),
        IonosphereOverlay: {sample: () => ({tec: 42})},
    });
    overlay.rawSatellites = [{
        key: 'gps:7', code: 'G07', name: 'GPS 7', norad_id: '7', constellationKey: 'gps', satrec: {},
        identity_status: 'confirmed',
    }];
    overlay.setSelectedStation({serial: 'PI-1', name: 'Test station', status: 'online', lat: 21, lon: 105, alt: 10});
    overlay.attachToRenderer(collection => frame.push(collection));

    const features = frame.at(-1).features;
    const satFeature = features.find(feature => feature.properties.kind === 'satellite');
    assert.ok(satFeature);
    assert.equal(satFeature.properties.constellationName, 'GPS (USA)');
    assert.equal(satFeature.properties.constellationCode, 'GPS');
    assert.equal(typeof satFeature.properties.lat, 'number');
    assert.equal(typeof satFeature.properties.lon, 'number');
    assert.equal(typeof satFeature.properties.elDeg, 'number');
    assert.equal(typeof satFeature.properties.azDeg, 'number');
    assert.equal(satFeature.properties.hasStation, true);
    assert.ok(features.some(feature => feature.properties.kind === 'ipp' && feature.properties.vtec === 42));
    assert.ok(features.some(feature => feature.properties.kind === 'ray'));
    assert.ok(features.some(feature => feature.properties.kind === 'orbit'));
    assert.equal(overlay.stats.hasLiveRtcm, true);
    assert.equal(overlay.stats.unmatchedRtcmCount, 0);
    overlay.detachFromMap();
});

test('Leaflet satellite and IPP popups escape names and other dynamic values', () => {
    const {overlay, icons} = loadOverlay();
    const attack = '<img src=x onerror=alert(1)>';
    const icon = overlay.createSatelliteIcon(attack, 'gps', true);
    assert.ok(icon.html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.equal(icon.html.includes(attack), false);

    const satellite = {code: 'bad', name: attack, norad_id: attack};
    const cfg = {name: 'GPS', code: 'GPS', flag: '🇺🇸', color: '#22c55e'};
    const state = {lat: 21, lon: 105, altKm: 20200, look: null, isAboveHorizon: false,
        isTrackedByRtcm: false, elDeg: 20, azDeg: 30, liveRtcmSat: {snr: attack}};
    const ippHtml = overlay.buildIppPopupHtml(satellite, cfg, state, 20, 105,
        {vtecVal: attack, stecVal: attack, delayM: '1.00'},
        {station: {name: attack, serial: 'PI-1'}});
    assert.equal(ippHtml.includes(attack), false);
    assert.ok(ippHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));

    let popup = '';
    satellite.marker = {bindPopup: html => { popup = html; }};
    overlay.bindSatellitePopup(satellite, cfg, state);
    assert.equal(popup.includes(attack), false);
    assert.ok(popup.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(icons.length > 0);
});
