const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const rfHelpers = require('../../src/js/dashboard-rf.js');
const telemetryHelpers = require('../../src/js/dashboard-telemetry.js');
const shared = {...rfHelpers, ...telemetryHelpers};

function loadHelpers() {
    const sourcePath = path.resolve(__dirname, '../../src/js/dashboard-live.js');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const names = [
        'formatTelemetryNumber', 'getGnssQuality', 'getGnssDop', 'getDashboardPosition',
        'decodeReceiverSatellites', 'getReceiverSatellites', 'getReceptionSample',
        'compareReception', 'compareSpectrum', 'getSatelliteTelemetrySource',
        'getSatellitePlotSource', 'getAutomaticRfAssessment', 'getRfMonitorWindow',
        'getRfMonitorHistory', 'getRfDiagnostic', 'getSecurityDiagnostic',
        'getReceiverDiagnostic', 'getReceiverVersionRows', 'getInterferenceConfigStatus',
        'getUnicoreRfDiagnostic', 'getRfReadError', 'getSensitivityLabel',
        'getInterferenceDesiredLabel', 'getInterferenceReadbackLabel', 'getRfBlockLabel',
        'getRfFigureLabel', 'getRfDifferenceText', 'getFixQualityValue',
        'getGnssQualitySourceLabel', 'getRfReadErrorReason', 'unknownRfAssessment',
        'getSecurityRfAssessment', 'getUnicoreRfAssessment', 'getUbxUnknownJammingAssessment',
        'getUbxRfAssessment', 'getRfAssessment', 'getSatelliteSystemFromPrn',
        'getSatelliteSystem', 'satelliteSignalColor', 'getNormalizedPrn', 'getSatelliteKey',
        'hasSatellitePosition', 'getVisibleSatellites', 'getDecodedSatelliteCounts',
        'getReceptionStatus', 'getSatelliteUsage', 'getDashboardBaseFixInfo',
        'getDashboardFixInfo', 'getHardwareTelemetryState',
    ];
    const localNames = names.filter(name => !Object.hasOwn(shared, name));
    const extracted = localNames.map(name => extractFunction(source, name));
    const functionLines = Array(source.split('\n').length).fill('');
    for (const {lineOffset, code} of extracted) {
        code.split('\n').forEach((line, index) => { functionLines[lineOffset + index] = line; });
    }
    const React = {memo: component => component, useState() {}, useEffect() {}, useRef() {}};
    const context = vm.createContext({
        React, window: {CorsReceiverCoordinates: {fromReceiver: () => null}}, console,
        atob: value => Buffer.from(value, 'base64').toString('binary'),
        satelliteSystems: new Set(['us', 'ru', 'eu', 'cn', 'jp', 'sb', 'im', 'in']),
        satelliteSystemAliases: {g: 'us', gps: 'us', r: 'ru', glonass: 'ru', e: 'eu', galileo: 'eu',
            c: 'cn', beidou: 'cn', compass: 'cn', j: 'jp', qzss: 'jp'},
    });
    vm.runInContext(functionLines.join('\n'), context, {filename: sourcePath});
    return {...shared, ...Object.fromEntries(localNames.map(name => [name, context[name]]))};
}

function extractFunction(source, name) {
    const start = source.search(new RegExp(`\\bfunction\\s+${name}\\s*\\(`));
    assert.notEqual(start, -1, `source function ${name} exists`);
    const lineOffset = source.slice(0, start).split('\n').length - 1;
    const nextDeclaration = source.slice(start + 1).search(/\n(?=(?:function|const|let|class)\s)/);
    assert.notEqual(nextDeclaration, -1, `function ${name} has a following top-level declaration`);
    return {lineOffset, code: source.slice(start, start + 1 + nextDeclaration).trimEnd()};
}

function receiverSatPayload(records) {
    const bytes = new Uint8Array(8 + 12 * records.length);
    bytes[4] = 1;
    bytes[5] = records.length;
    records.forEach((record, index) => {
        const offset = 8 + index * 12;
        bytes[offset] = record.gnss;
        bytes[offset + 1] = record.prn;
        bytes[offset + 2] = record.snr ?? 40;
        bytes[offset + 3] = record.elevation ?? 45;
        new DataView(bytes.buffer).setInt16(offset + 4, record.azimuth ?? 180, true);
        new DataView(bytes.buffer).setUint32(offset + 8, record.flags ?? 10, true);
    });
    return Buffer.from(bytes).toString('base64');
}

function freshRfReport(overrides = {}) {
    return {source: 'ubx_mon_rf', sample_count: 3, warning_samples: 0, critical_samples: 0,
        episodes: 0, coincident_cno_drops: 0, quality_comparisons: 0, age_seconds: 1,
        current_severity: 0, observed_seconds: 90, first_sample_at: 900, last_sample_at: 990,
        samples: [], ...overrides};
}

test('GNSS telemetry helpers reject malformed or stale values and preserve valid fallbacks', () => {
    const h = loadHelpers();
    assert.equal(h.formatTelemetryNumber(1.234, 2, '-'), '1.23');
    assert.equal(h.formatTelemetryNumber('  ', 2, '-'), '-');
    assert.equal(h.formatTelemetryNumber('bad', 2, '-'), '-');
    assert.equal(h.formatTelemetryNumber({}, 2, '-'), '-');

    const device = {gnss_quality: {source: 'ubx_nav_pvt', age_seconds: 2, hacc_m: -1, pdop: 1.5}, timestamp: 100};
    assert.deepEqual({...h.getGnssQuality(device, null, true, 105)},
        {...device.gnss_quality, age_seconds: 7, hacc_m: null});
    assert.equal(h.getGnssQuality({...device, gnss_quality: {...device.gnss_quality, fix_valid: false, hacc_m: 0.2}}, null, true, 100).hacc_m, null);
    assert.equal(h.getGnssQuality({...device, gnss_quality: {...device.gnss_quality, age_seconds: 50}}, null, true, 100), null);
    assert.equal(h.getGnssQuality(device, null, false, 100), null);
    assert.equal(h.getGnssQuality({}, {gst: {hacc_source: 'gst_lat_lon_sigma', hacc: 0.25, received_at: 95}}, true, 100).hacc_m, 0.25);
    assert.equal(h.getGnssQuality({}, {gst: {hacc_source: 'gst_lat_lon_sigma', hacc: 0, received_at: 95}}, true, 100), null);

    const dop = h.getGnssDop({gnss_dop: {source: 'ubx_nav_dop', age_seconds: 1, hdop: 0, pdop: 2}, timestamp: 100}, {}, true, 102);
    assert.equal(dop.hdop, null);
    assert.equal(dop.pdop, 2);
    assert.equal(dop.source, 'NAV-DOP · 3 giây');
    assert.equal(h.getGnssDop({}, {}, false, 100).source, 'Thiết bị ngoại tuyến');
    const fallbackDop = h.getGnssDop({}, {gsa: {hdop: '1.4', pdop: 2.1, received_at: 100}, gga: {hdop: 3}}, true, 101);
    assert.equal(fallbackDop.hdop, 1.4);
    assert.equal(fallbackDop.pdop, 2.1);
    assert.equal(h.getGnssDop({}, {gsa: {hdop: 99}, gga: {hdop: 2}}, true, 100).hdop, 2);
    assert.equal(h.getGnssDop({gnss_quality: {source: 'ubx_nav_pvt', fix_type: 5, age_seconds: 0, pdop: 1}}, {}, true, 100).timeOnly, true);

    const valid = {latitude: '20.5', longitude: '106.2', fix_status: 'RTK_FIXED'};
    const ggaPosition = h.getDashboardPosition({}, {gga: valid});
    assert.equal(ggaPosition.lat, '20.5');
    assert.equal(ggaPosition.lon, '106.2');
    assert.equal(ggaPosition.source, 'NMEA GGA');
    assert.equal(h.getDashboardPosition({}, {gga: {...valid, latitude: 95}}), null);
    assert.equal(h.getDashboardPosition({base_config: {coords: {lat: 21, lon: 105}}}, {gga: {...valid, fix_status: 'NO_FIX'}}).source, 'Cấu hình Base đã lưu');
    assert.equal(h.getDashboardPosition({system_info: {receiver_base_readback: {state: 'ok', age_seconds: 2, bestpos: {}}}},
        {base_coords: {lat: 20, lon: 106}}).source, 'RTCM 1005/1006');
});

test('receiver NAV-SAT parsing validates wire shape, age, PRN and duplicate records', () => {
    const h = loadHelpers();
    const encoded = receiverSatPayload([{gnss: 0, prn: 7}, {gnss: 6, prn: 255}]);
    const decoded = h.decodeReceiverSatellites({payload_b64: encoded}, 100, 2);
    assert.equal(decoded.satellites.length, 1);
    assert.equal(decoded.satellites[0].system, 'us');
    assert.equal(decoded.satellites[0].used_in_solution, true);
    assert.equal(h.decodeReceiverSatellites({payload_b64: Buffer.from([0, 0, 0, 0, 1, 1]).toString('base64')}, 100, 0), null);
    assert.equal(h.decodeReceiverSatellites({payload_b64: receiverSatPayload([{gnss: 8, prn: 7}])}, 100, 0), null);
    assert.equal(h.decodeReceiverSatellites({payload_b64: receiverSatPayload([{gnss: 0, prn: 7}, {gnss: 0, prn: 7}])}, 100, 0), null);
    assert.equal(h.getReceiverSatellites({detected_chip_type: 'Unicorecomm'}, true, 100), null);

    const device = {timestamp: 100, gnss_satellites: {source: 'ubx_nav_sat', payload_b64: receiverSatPayload([
        {gnss: 0, prn: 1, snr: 30}, {gnss: 0, prn: 2, snr: 50, flags: 0}, {gnss: 2, prn: 3, snr: 40},
    ]), age_seconds: 1}};
    const sample = h.getReceptionSample(device, true, 102);
    assert.equal(sample.tracking, 2);
    assert.equal(sample.used, 2);
    assert.equal(sample.median, 35);
    assert.equal(h.getReceptionSample(device, false, 102), null);
    assert.equal(h.getReceptionSample({...device, gnss_satellites: {...device.gnss_satellites, age_seconds: 50}}, true, 102), null);
    const comparison = h.compareReception({at: 110, satellites: [1, 2, 3, 4].map((n) => ({key: `${n}`, cno: 40 + n}))},
        {at: 100, satellites: [1, 2, 3, 4, 5].map((n) => ({key: `${n}`, cno: 30}))});
    assert.equal(comparison.delta, 12.5);
    assert.equal(comparison.lost, 1);
    assert.equal(h.compareReception({at: 100}, {at: 100}), null);

    const oldBins = Array(256).fill(10), newBins = Array(256).fill(12);
    assert.deepEqual({...h.compareSpectrum({center: 1, span: 2, resolution: 3, pga: 4, bins: newBins},
        {center: 1, span: 2, resolution: 3, pga: 4, bins: oldBins})}, {median: 2, peak: 12});
    assert.equal(h.compareSpectrum({center: 2, span: 2, resolution: 3, pga: 4, bins: newBins},
        {center: 1, span: 2, resolution: 3, pga: 4, bins: oldBins}), null);
});

test('RF and security telemetry applies freshness, bounds, and receiver-aware assessments', () => {
    const h = loadHelpers();
    assert.equal(h.getSatelliteTelemetrySource({id: 'RTCM:1'}), 'rtcm');
    assert.equal(h.getSatelliteTelemetrySource({talker: 'GP:1'}), 'nmea');
    assert.equal(h.getSatelliteTelemetrySource({telemetry_source: 'receiver'}), 'receiver');
    assert.equal(h.getSatelliteTelemetrySource({id: 'unknown'}), null);
    assert.equal(h.getSatellitePlotSource({}, {satellites: {a: {id: 'RTCM:1'}, b: {id: 'GPGSV'}}}, false).satellites.length, 0);

    const stale = h.getAutomaticRfAssessment({}, true, 100);
    assert.equal(stale.title, 'Chờ dữ liệu RF');
    const report = freshRfReport({warning_samples: 1, coincident_cno_drops: 1, current_severity: 1,
        window_mode: 'fixed', window_started_at: 90, window_ends_at: 690,
        samples: [[1, 0, 1], [-1, 0, 1], [2, 4, 1], [3, 1, null, 1, 2, 3, 4]]});
    const device = {gnss_rf_monitor: report, timestamp: 100};
    const assessment = h.getAutomaticRfAssessment(device, true, 101);
    assert.equal(assessment.title, 'Cảnh báo RF kèm C/N₀ giảm');
    assert.equal(h.getRfMonitorWindow(device, true, 101).elapsed, 11);
    assert.deepEqual([...h.getRfMonitorWindow(device, true, 101).samples], [[1, 0, 1], [3, 1, null, 1, 2, 3, 4]]);
    assert.equal(h.getRfMonitorWindow({gnss_rf_monitor: freshRfReport({age_seconds: 50}), timestamp: 100}, true, 100).report !== null, true);
    assert.equal(h.getRfMonitorWindow({}, false, 100).samples.length, 0);
    assert.equal(h.getRfMonitorHistory({history_24h: {last_sample_at: 1, hours: [[1, 2, 1, 1, 0, 0, null], [0, 2, 1, 1, 0, 0, null]]}}).length, 1);

    const rfBytes = new Uint8Array(28); rfBytes[0] = 0; rfBytes[1] = 1; rfBytes[5] = 2; rfBytes[6] = 3;
    new DataView(rfBytes.buffer).setUint16(18, 8192, true);
    const rfDevice = {timestamp: 100, gnss_rf: {source: 'ubx_mon_rf', payload_b64: Buffer.from(rfBytes).toString('base64'), age_seconds: 1}};
    const rf = h.getRfDiagnostic(rfDevice, 'gnss_rf', true, 101);
    assert.equal(rf.blocks[0].agc_valid, false);
    assert.equal(h.getRfDiagnostic(rfDevice, 'gnss_rf', false, 101), null);
    assert.equal(h.getRfReadError({gnss_rf: {source: 'ubx_mon_rf', state: 'read_error', age_seconds: 1,
        error_kind: 'timeout', error: 'timeout'}, timestamp: 100}, null, true, 101).error_kind, 'timeout');

    const securityBytes = new Uint8Array([2, 0x39, 0, 0]);
    const securityDevice = {timestamp: 100, gnss_security: {source: 'ubx_sec_sig', payload_b64: Buffer.from(securityBytes).toString('base64'), age_seconds: 1}};
    const security = h.getSecurityDiagnostic(securityDevice, 'gnss_security', true, 101);
    assert.equal(security.jam_enabled, true);
    assert.equal(security.jam_state, 0);
    assert.equal(h.getSecurityDiagnostic({...securityDevice, gnss_security: {...securityDevice.gnss_security, payload_b64: 'bad'}}, 'gnss_security', true, 101), null);
    assert.equal(h.getSecurityDiagnostic({gnss_security: {source: 'ubx_sec_sig', age_seconds: 0, error: 'device error'}}, 'gnss_security', true, 100).error, 'device error');
    assert.equal(h.getSecurityRfAssessment({spoof_enabled: true, spoof_state: 3}).tone, 'danger');
    assert.equal(h.getSecurityRfAssessment(null).tone, 'warning');
    assert.equal(h.getRfAssessment({live: false}).title, 'Chưa đủ dữ liệu kết luận');
    assert.equal(h.getRfAssessment({live: true, readError: {error_kind: 'timeout'}}).tone, 'warning');
    assert.equal(h.getRfAssessment({live: true, security}).tone, 'danger');
    assert.equal(h.getRfAssessment({live: true, unicore: true, um: {jamming: {flags: [2]}}}).tone, 'danger');
    assert.equal(h.getRfAssessment({live: true, rf: {blocks: [{id: 0, index: 0, antenna: 3, jamming: 0, agc_valid: true}]}}).tone, 'danger');
    assert.equal(h.getRfAssessment({live: true, rf: {blocks: [{id: 0, index: 0, antenna: 0, jamming: 1, agc_valid: true}]}}).tone, 'info');
});

test('small display helpers retain explicit unknown and chip-specific states', () => {
    const h = loadHelpers();
    assert.equal(h.getReceiverVersionRows({software: 'FW', hardware: 'HW', extensions: ['ROM BASE A']}).length, 4);
    assert.equal(h.getReceiverVersionRows(null).length, 0);
    assert.equal(h.getInterferenceConfigStatus({}, {itfm_supported: false}).desired, null);
    assert.equal(h.getInterferenceConfigStatus({base_config: {base_setup_method: 'FIXED_LLA'}}, {itfm_enabled: false}).tone, 'text-warning');
    assert.equal(h.getInterferenceConfigStatus({base_config: {base_setup_method: 'FIXED_LLA', gnss_options: {interference_detection_enabled: false}}}, {itfm_enabled: false}).tone, 'text-success');
    const um = h.getUnicoreRfDiagnostic({gnss_rf: {source: 'unicore_rf', agc: {source: 'unicore_agca', age_seconds: 1, values: Array(10).fill(0)}, jamming: {source: 'unicore_jamstatusa', age_seconds: 1, ratios: [1], flags: [2]}}, timestamp: 100}, true, 101);
    assert.equal(um.jamming.flags[0], 2);
    assert.equal(h.getUnicoreRfDiagnostic({}, false, 100), null);
    assert.equal(h.getSensitivityLabel(null), 'Chưa đọc được');
    assert.equal(h.getInterferenceDesiredLabel(false), 'Tắt');
    assert.equal(h.getInterferenceReadbackLabel(true), 'Đang bật');
    assert.equal(h.getRfBlockLabel({id: 1, index: 1}, [{id: 1}], {model: 'ZED-F9P', firmware: 'HPG 1.51'}), 'L2');
    assert.equal(h.getRfFigureLabel(1, {model: 'ZED-F9P', firmware: 'HPG 1.51'}), 'L2');
    assert.match(h.getRfDifferenceText(null, null), /Giữ mẫu/);
    assert.equal(h.getFixQualityValue('RTK_FIXED'), 5);
    assert.equal(h.getGnssQualitySourceLabel('ubx_nav_pvt'), 'UBX-NAV-PVT');
    assert.match(h.getRfReadErrorReason('timeout'), /không nhận được/);
    assert.equal(h.getSatelliteSystemFromPrn(5), 'us');
    assert.equal(h.getSatelliteSystemFromPrn(301), 'eu');
    assert.equal(h.getSatelliteSystem({system: 'cn'}), 'cn');
    assert.ok(h.satelliteSignalColor(42));
    assert.equal(h.getNormalizedPrn({prn: 7}), 7);
    assert.equal(h.getSatelliteKey({system: 'us', prn: 7}), 'us:7');
    assert.equal(h.hasSatellitePosition({azimuth: 180, elevation: 45}), true);
    assert.equal(h.getVisibleSatellites([{prn: 1, lastSeen: 990}], 20).length, 0);
    assert.deepEqual({...h.getDecodedSatelliteCounts([])}, {rtcm: 0, nmea: 0});
    assert.match(h.getReceptionStatus(null, false, null, null, String), /Đang chờ mẫu/);
    assert.equal(h.getSatelliteUsage({used_in_solution: true}), 'Có');
    assert.equal(h.getDashboardBaseFixInfo({base_config: {auto_configured: true}}).label, 'BASE (Auto)');
    assert.equal(h.getDashboardFixInfo({base_mode_active: true, base_config: {auto_configured: true}}, true, false, 'RTK_FIXED').label, 'BASE (Auto)');
    assert.ok(h.getHardwareTelemetryState({system_info: {}}, false));
});
