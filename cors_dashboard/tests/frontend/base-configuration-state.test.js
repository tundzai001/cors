const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const formsPath = path.resolve(__dirname, '../../src/js/forms');

function loadBaseConfigurationState() {
    const context = vm.createContext({ Math, Number, Object, String, Map });
    const coordinatePath = path.join(formsPath, 'base-configuration-coordinate-utils.js');
    const coordinateSource = fs.readFileSync(coordinatePath, 'utf8')
        .replace(/^export const /gm, 'const ');
    vm.runInContext(coordinateSource, context, { filename: coordinatePath });

    const sourcePath = path.join(formsPath, 'base-configuration-state.js');
    const lines = fs.readFileSync(sourcePath, 'utf8').split('\n');
    lines[0] = '';
    const exportsStart = lines.findIndex(line => line.trim() === 'export {');
    if (exportsStart !== -1) {
        const exportsEnd = lines.indexOf('};', exportsStart);
        for (let index = exportsStart; index <= exportsEnd; index++) lines[index] = '';
    }
    vm.runInContext(lines.join('\n'), context, { filename: sourcePath });
    vm.runInContext(`globalThis.api = {
        getAutoBaseResultText, getAutoBaseReviewText, getAutoBaseIntroText, getBaseSubmitLabel,
        autoBaseDrafts, hasValidApprovedBaseCoordinates, buildFixedBaseParams,
        getAutoBaseSubmissionError, buildGnssOptions, buildAutoCorsPayload, buildBaseMethodParams,
        getLteConstellationError, restoreBaseFormDraft, resetBaseFormValues, restoreBaseConfig,
    };`, context);
    return context.api;
}

function makeSetters() {
    const state = {};
    const setters = {};
    for (const key of [
        'CorsHost', 'CorsSourceMode', 'CorsPort', 'CorsUsername', 'CorsPassword', 'CorsSources',
        'SelectedMountpoint', 'ProjectionMeridian', 'ProjectionScale', 'CorsLookupError',
        'IsLoadingCorsSources', 'Method', 'ManualChip', 'Latitude', 'Longitude', 'Altitude',
        'CoordinatePasteNotice', 'AltitudeReference', 'FixedAccuracyM', 'SvinDuration',
        'SvinAccuracyM', 'InterferenceDetectionEnabled', 'JammingSensitivityHigh', 'OutputMode',
        'MsmLevel', 'Constellations',
    ]) {
        setters[`set${key}`] = value => {
            state[key] = typeof value === 'function' ? value(state[key]) : value;
        };
    }
    return { state, setters };
}

test('Base setup labels and result text cover each automatic setup phase', () => {
    const api = loadBaseConfigurationState();
    assert.match(api.getAutoBaseResultText(true, { auto_applied: true, sample_count: 12 }), /12 mẫu/);
    assert.match(api.getAutoBaseResultText(true, { sample_count: 7 }), /7 mẫu/);
    assert.match(api.getAutoBaseResultText(false, { phase: 'completed' }), /chưa được xác nhận/);
    assert.match(api.getAutoBaseResultText(false, { phase: 'unverified' }), /chạy lại/);
    assert.match(api.getAutoBaseResultText(false, { phase: 'failed', reason: 'timeout' }), /timeout/);
    assert.match(api.getAutoBaseResultText(false, { phase: 'failed' }), /Không đủ dữ liệu/);
    assert.equal(api.getAutoBaseResultText(false, { phase: 'stopped' }), 'Auto Base đã dừng.');
    assert.equal(api.getAutoBaseResultText(false, { phase: 'starting' }), '');
    assert.match(api.getAutoBaseReviewText({ auto_applied: true }), /tự áp dụng/);
    assert.match(api.getAutoBaseReviewText({ phase: 'ready_for_review' }), /Chưa áp dụng/);
    assert.match(api.getAutoBaseReviewText({ phase: 'averaging' }), /chờ duyệt/);
    assert.match(api.getAutoBaseIntroText('nearest', false), /trạm gần nhất/);
    assert.match(api.getAutoBaseIntroText('manual', true), /Đã có kết quả/);
    assert.match(api.getAutoBaseIntroText('manual', false), /Lấy mẫu RTK Fixed/);
    assert.equal(api.getBaseSubmitLabel('SURVEY_IN', true, 'nearest', true), 'Áp dụng cấu hình BASE');
    assert.match(api.getBaseSubmitLabel('AUTO_CORS', true, 'manual', false), /Đang lấy tọa độ/);
    assert.match(api.getBaseSubmitLabel('AUTO_CORS', false, 'nearest', false), /tìm trạm gần nhất/);
    assert.match(api.getBaseSubmitLabel('AUTO_CORS', false, 'manual', true), /Lấy lại tọa độ/);
    assert.match(api.getBaseSubmitLabel('AUTO_CORS', false, 'manual', false), /Lấy tọa độ/);
});

test('Fixed Base validates coordinates and preserves approved Auto Base provenance', () => {
    const api = loadBaseConfigurationState();
    assert.equal(api.hasValidApprovedBaseCoordinates({ lat: 10, lon: '20', alt: 3 }), true);
    assert.equal(api.hasValidApprovedBaseCoordinates({ lat: 10, lon: '', alt: 3 }), false);
    assert.equal(api.hasValidApprovedBaseCoordinates({ lat: 'north', lon: 20, alt: 3 }), false);
    assert.match(api.buildFixedBaseParams({
        latitude: 'x', longitude: '105', finalChipType: 'Ublox', altitude: '2',
        autoProgress: {}, fixedAccuracyM: '0.01',
    }).error, /vĩ độ/);

    const approved = api.buildFixedBaseParams({
        approvedCoords: { lat: '10.12345678999', lon: '105.5', alt: '12.34567' },
        finalChipType: 'Ublox', autoProgress: {}, reviewReport: { source: 'review' },
        fixedAccuracyM: '0,02', altitudeReference: 'LEGACY',
    });
    assert.equal(approved.params.coords.lat, '10.123456789');
    assert.equal(approved.params.coords.alt, '12.3456');
    assert.equal(approved.params.altitude_reference, 'ELLIPSOID');
    assert.equal(approved.params.accuracy, '0.02');
    assert.equal(approved.params.coordinate_source, 'AUTO_CORS');
    assert.equal(approved.params.conversion_report.source, 'review');

    const manual = api.buildFixedBaseParams({
        latitude: '10,123', longitude: '105.5', altitude: '8.5', finalChipType: 'Unicorecomm',
        altitudeReference: 'LEGACY', autoProgress: {}, fixedAccuracyM: '',
    });
    assert.equal(manual.params.coords.lat, '10.1230000000');
    assert.equal(manual.params.coords.alt, '8.5');
    assert.equal(manual.params.altitude_reference, 'LEGACY');
    assert.equal(manual.params.accuracy, '0.01');
    assert.equal('coordinate_source' in manual.params, false);

    const autoResult = api.buildFixedBaseParams({
        latitude: '10', longitude: '105', altitude: '4.25', finalChipType: 'Ublox',
        autoProgress: { averaged_coord: { lat: 10, lon: 105, alt: 4.25 } },
        autoFixedResult: true, conversionReport: { source: 'automatic' }, fixedAccuracyM: '0.03',
    });
    assert.equal(autoResult.params.coordinate_source, 'AUTO_CORS');
    assert.equal(autoResult.params.conversion_report.source, 'automatic');
});

test('Auto CORS validation and payload construction reject incomplete or invalid options', () => {
    const api = loadBaseConfigurationState();
    const manual = {
        corsSourceMode: 'manual', supportsAutoBaseNearest: true, corsHost: ' caster.example ',
        corsPort: '2101', corsUsername: ' rover ', corsPassword: 'secret',
        selectedMountpoint: 'BASE', projectionMeridian: '', projectionScale: '',
    };
    assert.equal(api.getAutoBaseSubmissionError({ ...manual, corsHost: ' ' }).includes('đủ thông tin'), true);
    assert.equal(api.getAutoBaseSubmissionError({ ...manual, corsPort: '70000' }).includes('đủ thông tin'), true);
    assert.equal(api.getAutoBaseSubmissionError({ ...manual, selectedMountpoint: '' }).includes('mountpoint'), true);
    assert.equal(api.getAutoBaseSubmissionError({ ...manual, projectionMeridian: '105' }).includes('cả kinh tuyến'), true);
    assert.equal(api.getAutoBaseSubmissionError({
        ...manual, projectionMeridian: '105', projectionScale: '0.9999',
    }), '');
    assert.match(api.getAutoBaseSubmissionError({
        ...manual, corsSourceMode: 'nearest', supportsAutoBaseNearest: false,
    }), /cập nhật agent/);
    assert.equal(api.getAutoBaseSubmissionError({
        ...manual, corsSourceMode: 'nearest', supportsAutoBaseNearest: true,
        projectionMeridian: '', projectionScale: '',
    }), '');

    const manualPayload = api.buildAutoCorsPayload({
        corsSourceMode: 'manual', corsHost: ' caster.example ', corsPort: '2101',
        corsUsername: ' rover ', corsPassword: 'secret', selectedMountpoint: 'BASE',
        projectionMeridian: '105', projectionScale: '0.9999',
    });
    assert.deepEqual(JSON.parse(JSON.stringify(manualPayload.payload)), {
        source_mode: 'manual', ip: 'caster.example', port: 2101, user: 'rover', password: 'secret',
        mountpoint: 'BASE', l0_deg: 105, k0: 0.9999,
    });
    assert.equal(api.buildAutoCorsPayload({
        corsSourceMode: 'nearest', projectionMeridian: 'bad', projectionScale: '1',
    }).error.length > 0, true);
    assert.deepEqual(JSON.parse(JSON.stringify(api.buildAutoCorsPayload({
        corsSourceMode: 'nearest', projectionMeridian: '', projectionScale: '',
    }).payload)), { source_mode: 'nearest' });
});

test('GNSS options respect admin, receiver type, LTE, and existing coordinator settings', () => {
    const api = loadBaseConfigurationState();
    const existing = { output_mode: 'custom', msm_level: 7 };
    const retained = api.buildGnssOptions({ isAdmin: false, existingGnss: existing });
    assert.deepEqual(JSON.parse(JSON.stringify(retained)), existing);

    const defaults = api.buildGnssOptions({
        isAdmin: false, activeChip: 'Ublox', outputMode: '', msmLevel: '', constellations: null,
        isLteStation: false,
    });
    assert.equal(defaults.interference_detection_enabled, true);
    assert.equal(defaults.output_mode, 'diagnostics_rtcm');
    assert.equal(defaults.msm_level, 4);
    assert.deepEqual(JSON.parse(JSON.stringify(defaults.ports)), ['USB']);

    const admin = api.buildGnssOptions({
        isAdmin: true, activeChip: 'Unicorecomm', outputMode: 'rtcm_only', msmLevel: 'both',
        constellations: { gps: true }, isLteStation: true,
    });
    assert.equal(admin.output_mode, 'rtcm_only');
    assert.equal(admin.msm_level, 'both');
    assert.deepEqual(JSON.parse(JSON.stringify(admin.constellations)), { gps: true });
    assert.equal('ports' in admin, false);
    assert.equal('interference_detection_enabled' in admin, false);
    assert.equal(api.getLteConstellationError(true, { gps: false, glo: false, gal: false, bds: false, qzss: false }).length > 0, true);
    assert.equal(api.getLteConstellationError(false, {}), '');
    assert.equal(api.getLteConstellationError(true, { gps: false, glo: true }), '');
});

test('Base method payloads preserve Fixed, Survey-In, and Auto CORS parameters', () => {
    const api = loadBaseConfigurationState();
    const invalidFixed = api.buildBaseMethodParams({
        submittedMethod: 'FIXED_LLA', latitude: '', longitude: '', finalChipType: 'Ublox',
        altitude: '0', autoProgress: {}, fixedAccuracyM: '0.01',
    });
    assert.match(invalidFixed.error, /vĩ độ/);

    const fixed = api.buildBaseMethodParams({
        submittedMethod: 'FIXED_LLA', latitude: '10', longitude: '105', altitude: '8.5',
        finalChipType: 'Ublox', autoProgress: {}, fixedAccuracyM: '0.02',
    });
    assert.equal(fixed.params.base_setup_method, 'FIXED_LLA');
    assert.equal(fixed.coordinates.lat, '10.000000000');
    assert.equal(fixed.params.accuracy, '0.02');

    const survey = api.buildBaseMethodParams({
        submittedMethod: 'SURVEY_IN', svinDuration: '180', svinAccuracyM: '2.5',
    });
    assert.equal(survey.params.survey_in_duration, 180);
    assert.equal(survey.params.survey_in_accuracy, 2.5);

    const autoError = api.buildBaseMethodParams({
        submittedMethod: 'AUTO_CORS', corsSourceMode: 'manual', supportsAutoBaseNearest: true,
        corsHost: '', corsPort: '2101', corsUsername: 'rover', corsPassword: 'secret',
        selectedMountpoint: 'BASE', projectionMeridian: '', projectionScale: '',
    });
    assert.match(autoError.error, /đủ thông tin/);
    const auto = api.buildBaseMethodParams({
        submittedMethod: 'AUTO_CORS', corsSourceMode: 'nearest', supportsAutoBaseNearest: true,
        projectionMeridian: '', projectionScale: '',
    });
    assert.deepEqual(JSON.parse(JSON.stringify(auto.params)), { base_setup_method: 'AUTO_CORS' });

    const other = api.buildBaseMethodParams({ submittedMethod: 'OTHER' });
    assert.deepEqual(JSON.parse(JSON.stringify(other.params)), { base_setup_method: 'OTHER' });
});

test('Base form restores drafts and persisted receiver settings without changing credentials', () => {
    const api = loadBaseConfigurationState();
    const { state, setters } = makeSetters();
    const owner = { current: { serial: 'OLD', savedMethod: null } };
    const skipSave = { current: false };
    const requests = { current: 4 };
    api.restoreBaseFormDraft({
        device: { serial: 'A', base_config: { base_setup_method: 'FIXED_LLA' } },
        isAutoSetupActive: false, draftOwnerRef: owner, skipDraftSaveRef: skipSave,
        corsRequestRef: requests, setters,
    });
    assert.equal(requests.current, 5);
    assert.equal(skipSave.current, true);
    assert.equal(state.CorsSourceMode, 'nearest');
    assert.equal(state.CorsPort, '2101');
    assert.equal(state.Method, 'FIXED_LLA');

    api.autoBaseDrafts.set('B', {
        host: 'caster', sourceMode: 'manual', port: '2201', username: 'rover',
        password: 'unchanged-secret', sources: [{ mountpoint: 'BASE' }], mountpoint: 'BASE',
        meridian: '105', scale: '0.9999', method: 'AUTO_CORS',
    });
    api.restoreBaseFormDraft({
        device: { serial: 'B', base_config: {} }, isAutoSetupActive: true,
        draftOwnerRef: owner, skipDraftSaveRef: skipSave, corsRequestRef: requests, setters,
    });
    assert.equal(state.CorsPassword, 'unchanged-secret');
    assert.equal(state.CorsHost, 'caster');
    assert.equal(state.Method, 'AUTO_CORS');
    api.restoreBaseFormDraft({
        device: { serial: 'B', base_config: { base_setup_method: 'SURVEY_IN' } },
        isAutoSetupActive: false, draftOwnerRef: owner, skipDraftSaveRef: skipSave,
        corsRequestRef: requests, setters,
    });
    assert.equal(state.Method, 'SURVEY_IN');

    api.resetBaseFormValues(setters, { detected_chip_type: 'RTCM3_Source' }, true);
    assert.equal(state.ManualChip, 'Unicorecomm');
    assert.equal(state.Latitude, '');
    assert.equal(state.OutputMode, 'rtcm_only');
    assert.equal(state.MsmLevel, 'both');
    assert.equal(state.FixedAccuracyM, '0.01');
    assert.deepEqual(JSON.parse(JSON.stringify(state.Constellations)), {
        gps: true, glo: true, gal: true, bds: true, qzss: true, sbas: true,
    });

    api.restoreBaseConfig({
        coords: { lat: 10.12345678999, lon: 105.5, alt: 12.5 }, altitude_reference: 'LEGACY',
        accuracy: 0.03, survey_in_duration: 120, survey_in_accuracy: 1.5,
        gnss_options: {
            output_mode: 'rtcm_only', msm_level: 7,
            constellations: { gps: false, unknown: false }, interference_detection_enabled: false,
        },
    }, 'Ublox', 'Unicorecomm', setters);
    assert.equal(state.Latitude, '10.123456789');
    assert.equal(state.AltitudeReference, 'LEGACY');
    assert.equal(state.FixedAccuracyM, '0.03');
    assert.equal(state.SvinDuration, '120');
    assert.equal(state.SvinAccuracyM, '1.5');
    assert.equal(state.OutputMode, 'rtcm_only');
    assert.equal(state.MsmLevel, '7');
    assert.equal(state.InterferenceDetectionEnabled, false);
    assert.equal(state.Constellations.gps, false);
    assert.equal('unknown' in state.Constellations, false);

    api.restoreBaseConfig({ lat: 1, lon: 2, alt: 3 }, 'Unicorecomm', 'Unicorecomm', setters);
    assert.equal(state.Latitude, '1.0000000000');
    assert.equal(state.AltitudeReference, 'LEGACY');
    api.restoreBaseConfig({}, 'Ublox', 'Ublox', setters);
    assert.equal(state.Latitude, '1.0000000000', 'missing coordinates leave current values intact');
    assert.equal(api.restoreBaseConfig(null, 'Ublox', 'Ublox', setters), undefined);
});
