'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {installBrowserGlobals} = require('./support/browser-globals.cjs');

const window = {};
const buttons = new Map();
const document = {
    getElementById(id) {
        if (!buttons.has(id)) buttons.set(id, {});
        return buttons.get(id);
    },
};
const restore = installBrowserGlobals({window, document});
require('../../src/js/globe-3d-satellites.js');
test.after(restore);

function group() {
    return {
        objects: [],
        add(object) { this.objects.push(object); },
        traverse(visit) { this.objects.forEach(visit); },
        clear() { this.objects.length = 0; },
    };
}

function createFixture() {
    const fix = {lat: 21.3, lon: 105.6};
    const messages = [
        {id: 'G01', messageType: 1077, cnr: 42},
        {id: 'E12', messageType: 1097, snr: 35},
        ...Array.from({length: 9}, (_, i) => ({id: `R${i + 10}`})),
    ];
    window.satellite = {
        gstime: () => 1,
        propagate(record) {
            if (record.fail) throw new Error('orbit unavailable');
            return record.position ? {position: record.position} : null;
        },
        eciToEcf: position => position,
        ecfToLookAngles: (_, position) => ({elevation: position.elevation, azimuth: -1}),
    };
    window.Globe3DMath = {latLonAltToVector3: (lat, lon, alt) => ({lat, lon, alt})};
    window.GnssSatelliteOverlay = {
        getLiveRtcmSatellites: () => messages,
        getLiveRtcmSatellite: (item, _, live) => live.find(message => message.id === item.code),
        getRtcmSatelliteKey: item => item.code || item.id,
        getRtcmSatelliteCode: item => item.id,
    };
    window.THREE = {
        BufferGeometry: class {
            setFromPoints(points) { this.points = points; return this; }
            dispose() { this.disposed = true; }
        },
        LineBasicMaterial: class {
            constructor(options) { this.options = options; }
            dispose() { this.disposed = true; }
        },
        Line: class {
            constructor(geometry, material) { Object.assign(this, {geometry, material}); }
        },
        AdditiveBlending: 'add',
    };
    const chip = {};
    const nav = [];
    const layer = Object.assign(Object.create(window.Globe3DSatelliteLayer.prototype), {
        detailCardEl: {style: {}, querySelectorAll: () => [chip]},
        selectedLabelEl: {style: {}},
        globe: {
            focusVietnam: reset => nav.push(['reset', reset]),
            focusCoords: (lat, lon) => nav.push(['focus', lat, lon]),
        },
        singleOrbitGroup: group(),
        stationTrackingGroup: group(),
        satelliteMeshes: new Map(),
    });
    const orbitClicks = [];
    layer.openSatelliteCard = (sat, mesh) => orbitClicks.push({sat, mesh});
    return {fix, messages, layer, chip, nav, orbitClicks};
}

function addOrbit(layer, key, code, constellationKey, satrec) {
    const satItem = {key, code, name: code, constellationKey, satrec};
    layer.satelliteMeshes.set(key, {satItem, mesh: {position: {key}}});
}

test('3D station card connects only matched fresh RTCM orbits and leaves controls functional', () => {
    const {fix, layer, chip, nav, orbitClicks} = createFixture();
    addOrbit(layer, 'low', 'G01', 'gps', {position: {elevation: 0.2}});
    addOrbit(layer, 'high', 'E12', 'galileo', {position: {elevation: 0.8}});
    addOrbit(layer, 'duplicate', 'G01', 'gps', {position: {elevation: 0.3}});
    addOrbit(layer, 'stale', 'C14', 'beidou', {position: {elevation: 0.6}});
    addOrbit(layer, 'missing', 'C15', 'beidou', null);
    addOrbit(layer, 'failed', 'C16', 'beidou', {fail: true});
    addOrbit(layer, 'no-position', 'C17', 'beidou', {});
    const station = {status: 'online', device: {serial: 'S1', name: 'Trạm Bắc'}};
    layer.openStationCard(station, fix);
    assert.match(layer.detailCardEl.innerHTML, /2 khớp quỹ đạo \/ 11 RTCM/);
    assert.match(layer.detailCardEl.innerHTML, /9 chưa ghép quỹ đạo/);
    assert.match(layer.detailCardEl.innerHTML, /R17, …/);
    assert.match(layer.detailCardEl.innerHTML, /GPS: <b>1/);
    assert.match(layer.detailCardEl.innerHTML, /GAL: <b>1/);
    assert.doesNotMatch(layer.detailCardEl.innerHTML, /C14/);
    assert.equal(layer.detailCardEl.style.display, 'block');
    assert.deepEqual(layer.stationTrackingGroup.objects.map(ray => ray.geometry.points[1].key), ['high', 'low']);
    assert.equal(layer.stationTrackingGroup.objects[1].material.options.opacity, 0.25);
    chip.onclick({currentTarget: {dataset: {satKey: 'high'}}});
    chip.onclick({currentTarget: {dataset: {satKey: 'unknown'}}});
    assert.equal(orbitClicks.length, 1);
    assert.equal(orbitClicks[0].sat.code, 'E12');
    document.getElementById('globe-focus-station-btn').onclick();
    document.getElementById('globe-reset-view-btn').onclick();
    assert.deepEqual(nav, [['focus', fix.lat, fix.lon], ['reset', true]]);
    document.getElementById('globe-card-close').onclick();
    assert.equal(layer.detailCardEl.style.display, 'none');
    assert.equal(layer.stationTrackingGroup.objects.length, 0);
});

test('3D card distinguishes an offline station from sleeping or waiting for RTCM', () => {
    const {fix, messages, layer} = createFixture();
    const station = {status: 'offline', device: {serial: 'S2'}};
    layer.openStationCard(station, fix);
    assert.match(layer.detailCardEl.innerHTML, /Trạm mất kết nối/);
    assert.match(layer.detailCardEl.innerHTML, /0 Vệ tinh/);
    assert.equal(layer.stationTrackingGroup.objects.length, 0);

    station.status = 'sleep';
    layer.openStationCard(station, fix);
    assert.match(layer.detailCardEl.innerHTML, /Chế độ chờ/);
    assert.match(layer.detailCardEl.innerHTML, /Có RTCM mới nhưng chưa khớp PRN/);
    messages.length = 0;
    station.status = 'streaming';
    layer.openStationCard(station, fix);
    assert.match(layer.detailCardEl.innerHTML, /Trực tuyến/);
    assert.match(layer.detailCardEl.innerHTML, /Đang chờ agent gửi RTCM mới/);
});
