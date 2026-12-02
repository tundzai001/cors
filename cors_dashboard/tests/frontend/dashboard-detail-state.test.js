const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const helperNames = [
    'getNvsEntryValue', 'formatSystemUptime', 'getSystemHealthScore', 'getMemoryCapacityKb',
    'getMemoryUsedKb', 'getHeapMemoryRingLabel', 'getMemoryRingLabel', 'getEspSetupContext',
    'getEspHealthStep', 'getEspTokenStep', 'getEspSourceStep', 'getEspRoverStep',
    'getEspNearestStep', 'getEspBaseSurveyState', 'getEspBaseFixedState', 'getEspBaseState',
    'isTerminalEspBaseStatus', 'getEspBaseStep', 'buildEspSetupSteps', 'getEspSetupStatusClass',
    'isDetailsTabVisible', 'getDetailsSpecialTab', 'getDetailsDefaultTab', 'chooseDetailsTab',
    'getDetailsPanelAccess', 'getDetailsPanelLifecycle', 'hasDetailsPanelAccessTokenGap',
    'getDetailsPanelConfig', 'getDetailsPanelVisibility', 'getDetailsPanelDisplayStatus',
];

function loadHelpers() {
    const sourcePath = path.resolve(__dirname, '../../src/js/dashboard-detail.js');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const lines = Array(source.split('\n').length).fill('');
    for (const name of helperNames) {
        const start = source.search(new RegExp(`\\bfunction\\s+${name}\\s*\\(`));
        assert.notEqual(start, -1, `source function ${name} exists`);
        const next = source.slice(start + 1).search(/\n(?=(?:function|const|let|class)\s)/);
        assert.notEqual(next, -1, `function ${name} has a following top-level declaration`);
        const line = source.slice(0, start).split('\n').length - 1;
        source.slice(start, start + 1 + next).trimEnd().split('\n')
            .forEach((content, offset) => { lines[line + offset] = content; });
    }
    const shared = {
        isReadonly4gBase: device => device.readonly === true,
        isAccessTokenSynced: device => device.token_synced === true,
        getMapEffectiveStatus: device => device.effective_status,
    };
    const context = vm.createContext({
        window: {CorsDashboardShared: shared},
        makeEspSetupStep: (label, status, detail = '') => ({label, status, detail}),
        offlineStepStatus: (status, offline) => offline ? 'Ngoại tuyến' : status,
    });
    vm.runInContext(lines.join('\n'), context, {filename: sourcePath});
    return Object.fromEntries(helperNames.map(name => [name, context[name]]));
}

const h = loadHelpers();

test('system health formatting covers uptime, severity thresholds, and memory units', () => {
    assert.equal(h.formatSystemUptime(0), '0m');
    assert.equal(h.formatSystemUptime(3661), '1h 1m');
    assert.equal(h.formatSystemUptime(90061), '1d 1h 1m');
    assert.equal(h.getSystemHealthScore({}, {}), 100);
    assert.equal(h.getSystemHealthScore({cpu: {usage_percent: 70}, temperature: {celsius: 65}, memory: {percent: 75}}, {measured_latency: 3}), 50);
    assert.equal(h.getSystemHealthScore({cpu: {usage_percent: 95}, temperature: {celsius: 80}, memory: {percent: 90}}, {measured_latency: 6}), 5);
    assert.equal(h.getSystemHealthScore({cpu: {usage_percent: 100}, temperature: {celsius: 100}, memory: {percent: 100}}, {measured_latency: 10}), 5);
    assert.equal(h.getMemoryCapacityKb({total_kb: 11.7}), 12);
    assert.equal(h.getMemoryCapacityKb({total_heap_bytes: 2048}), 2);
    assert.equal(h.getMemoryCapacityKb({total_mb: 2}), 2048);
    assert.equal(h.getMemoryUsedKb({used_kb: 10.4}), 10);
    assert.equal(h.getMemoryUsedKb({total_heap_bytes: 4096, free_heap_bytes: 1024}), 3);
    assert.equal(h.getMemoryUsedKb({used_mb: 1}), 1024);
    assert.equal(h.getHeapMemoryRingLabel({total_heap_bytes: 4096, free_heap_bytes: 1024}), '3/4 KB');
    assert.equal(h.getHeapMemoryRingLabel({percent: 50}), '50%');
    assert.equal(h.getMemoryRingLabel({used_mb: 2, total_mb: 8}, false), '2/8MB');
    assert.equal(h.getMemoryRingLabel({percent: 51}, true), '51%');
    assert.equal(h.getNvsEntryValue({error: 'unavailable'}), 'unavailable');
    assert.equal(h.getNvsEntryValue({redacted: true, bytes: 0}), '(trống)');
    assert.equal(h.getNvsEntryValue({redacted: true, bytes: 8}), 'Đã lưu · Nội dung được che');
    assert.equal(h.getNvsEntryValue({value: ''}), '(trống)');
    assert.equal(h.getNvsEntryValue({}), 'Đã lưu');
});

test('ESP32 setup progress maps receiver, token, caster, and offline states', () => {
    const device = {
        name: 'BASE-01', timestamp: 10, ntrip_connected: true,
        esp_setup: {source: {mountpoint: 'BASE-01', state: 'ready'}, rover: {username: 'BASE-01', state: 'ready'}},
        auto_base_progress: {phase: 'completed'},
        system_info: {base_startup: {state: 'fixed_restored'}, auth_status: {license_bypass: false}},
    };
    const steps = h.buildEspSetupSteps(device, false, true);
    assert.deepEqual([...steps].map(step => step.label), ['Health', 'Token thiết bị', 'Mountpoint phát', 'Tài khoản rover', 'Thiết lập Base', 'Phát RTCM']);
    assert.equal(steps[0].status, 'Đã xác nhận');
    assert.equal(steps[1].status, 'Đã xác nhận');
    assert.equal(steps[2].status, 'Đã cấu hình');
    assert.equal(steps[3].status, 'Đã xác nhận');
    assert.equal(steps[4].status, 'Đã áp dụng Fixed LLA');
    assert.equal(steps[5].status, 'Đang phát');

    const tokenBypass = h.buildEspSetupSteps({system_info: {auth_status: {license_bypass: true}}}, true, false);
    assert.equal(tokenBypass[0].status, 'Mất kết nối');
    assert.equal(tokenBypass[1].status, 'Đã bỏ qua');
    assert.equal(tokenBypass[2].status, 'Ngoại tuyến');
    assert.equal(tokenBypass[4].status, 'Ngoại tuyến');
    assert.equal(tokenBypass[5].status, 'Ngoại tuyến');

    const requested = h.buildEspSetupSteps({name: 'BASE-02', system_info: {base_startup: {state: 'awaiting_auto_base'}},
        auto_base_progress: {mode: 'survey_in', reason: 'no_fixed_station_within_20_km'},
        esp_setup: {auto_nearest: {state: 'sent', caster: 'primary', requested_mountpoint: 'VRS'}}}, false, false);
    assert.equal(requested[1].status, 'Đang chờ');
    assert.equal(requested[4].status, 'Đã gửi cấu hình');
    assert.match(requested[4].detail, /VRS/);
    assert.equal(requested[5].status, 'Đang Survey-In');
    assert.match(requested[5].detail, /20 km/);
    assert.equal(h.getEspSetupStatusClass('Thất bại'), 'text-danger');
    assert.equal(h.getEspSetupStatusClass('Ngoại tuyến'), 'text-secondary');
    assert.equal(h.getEspSetupStatusClass('Đã cấu hình'), 'text-success');
    assert.equal(h.getEspSetupStatusClass('Đang chờ'), 'text-info');
    assert.equal(h.isTerminalEspBaseStatus('Chờ duyệt tọa độ', 'Đã xác nhận'), true);
    assert.equal(h.isTerminalEspBaseStatus('Đang Survey-In', 'Đã xác nhận'), false);
});

test('details panel access, lifecycle, tabs, and token-gap states follow user scope', () => {
    const readonly = h.getDetailsPanelAccess({readonly: true}, {role: 'admin'});
    assert.equal(readonly.isReadonly4g, true);
    assert.equal(readonly.isAdmin, false);
    assert.equal(readonly.licenseBypass, true);
    const admin = h.getDetailsPanelAccess({token_synced: true, system_info: {auth_status: {server_token_present: true}}}, {role: 'admin'});
    assert.equal(admin.isAdmin, true);
    assert.equal(admin.tokenConfirmed, true);
    assert.equal(admin.serverTokenPresent, true);
    assert.equal(h.hasDetailsPanelAccessTokenGap(admin, false), false);
    assert.equal(h.hasDetailsPanelAccessTokenGap({...admin, tokenConfirmed: false, authStatus: {token_deployment_pending: true}}, false), true);
    assert.equal(h.hasDetailsPanelAccessTokenGap({...admin, tokenConfirmed: false, authStatus: {}, serverTokenPresent: false}, true), true);
    assert.equal(h.hasDetailsPanelAccessTokenGap({...admin, tokenConfirmed: false, authStatus: {agent_token_present: false}}, false), true);
    assert.equal(h.hasDetailsPanelAccessTokenGap({...admin, tokenConfirmed: false, authStatus: {token_check_available: false}}, false), false);

    assert.equal(h.getDetailsPanelLifecycle({status: 'awaiting_license'}, false, true).lifecycleStatus, 'awaiting_agent');
    assert.equal(h.getDetailsPanelLifecycle({readonly: true, status: 'locked'}, true, false).lifecycleStatus, 'offline');
    assert.equal(h.getDetailsPanelLifecycle({serial: 'monitor_01', status: 'rebooting'}, false, false).isDeviceRebooting, true);
    assert.equal(h.getDetailsPanelLifecycle({serial: 'monitor_01'}, false, false).isRelayLikeStation, true);

    const config = h.getDetailsPanelConfig({base_config: {coords: {lat: 20, lon: 106}}, service_config: {enabled: true}});
    assert.equal(config.isGnssConfigured, true);
    assert.equal(config.stationHasConfiguration, true);
    assert.equal(h.getDetailsPanelConfig({base_coords: {lat: 0, lon: 106}}).stationHasConfiguration, false);
    const visibility = h.getDetailsPanelVisibility({isReadonly4g: false, licenseBypass: false, hasAuthTokenState: true,
        hasAccessTokenGap: true, isDeviceAwaitingLicense: false, isDeviceRebooting: false,
        isDeviceUnprovisioned: false, isRelayLikeStation: false, stationHasConfiguration: true});
    assert.equal(visibility.showLicenseTab, true);
    assert.equal(visibility.showConfigTabs, true);
    assert.equal(h.isDetailsTabVisible('license', visibility), true);
    assert.equal(h.isDetailsTabVisible('operations', {...visibility, isDeviceRebooting: true}), false);
    assert.equal(h.isDetailsTabVisible('unknown', visibility), false);
    assert.deepEqual({...h.getDetailsSpecialTab({isReadonly4g: true})}, {tab: 'dashboard'});
    assert.deepEqual({...h.getDetailsSpecialTab({shouldShowLicenseTab: true, isDeviceSwitched: false, activeTab: 'license'})}, {skip: true});
    assert.deepEqual({...h.chooseDetailsTab({isDeviceSwitched: false, activeTab: 'chip', wasGnssConfigured: false,
        isGnssConfigured: true, visibility: {showConfigTabs: true}})}, {tab: 'service'});
    assert.deepEqual({...h.chooseDetailsTab({isDeviceSwitched: true, isGnssConfigured: true, isServiceConfigured: true,
        visibility: {showOverviewTab: true}})}, {tab: 'dashboard'});
    assert.equal(h.getDetailsPanelDisplayStatus({effective_status: 'online'}, 'online', false, false).displayStatusKey, 'online');
    assert.equal(h.getDetailsPanelDisplayStatus({}, 'awaiting_license', false, true).displayStatusKey, 'awaiting_license');
});
