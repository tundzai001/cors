const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');
const test = require('node:test');

const root = path.resolve(__dirname, '../../src/js');

function loadComponent(relativePath, expose) {
    const sourcePath = path.join(root, relativePath);
    const source = fs.readFileSync(sourcePath, 'utf8');
    const close = source.lastIndexOf('})();');
    assert.notEqual(close, -1, `${relativePath} is an IIFE`);
    const testApi = `window.__testApi = {${expose.join(',')}};\n`;
    const instrumented = source.slice(0, close) + testApi + source.slice(close);
    const code = esbuild.transformSync(instrumented, {
        loader: 'jsx', format: 'iife', sourcefile: sourcePath,
        sourcemap: 'inline', sourcesContent: true,
    }).code;
    const window = {
        CorsDashboardShared: {
            isDeviceStaleOffline: device => device?.stale === true,
            isAccessTokenSynced: device => device?.system_info?.auth_status?.token_synced === true,
            getServerTelemetry: (device, id) => ({
                ...(device?.ntrip_status?.[`server${id}`] || {}),
                bps: Number(device?.ntrip_stats?.[`server${id}_bps`] || 0),
            }),
        },
    };
    const React = {
        Fragment: Symbol('Fragment'),
        memo: component => component,
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect() {},
        useRef: initial => ({current: initial}),
        createElement: (type, props, ...children) => ({type, props: props || {}, children: children.flat(Infinity)}),
    };
    const calls = {success: [], errors: [], requests: [], confirmations: [], timers: []};
    Object.assign(window, {
        apiFetch: async (url, options) => {
            calls.requests.push({url, options});
            return window.fetchResponse || {ok: true, json: async () => ({})};
        },
        ApiRoutes: {devices: {
            autoDeployToken: serial => `/devices/${serial}/token`,
            licenseBypass: serial => `/devices/${serial}/bypass`,
        }},
        CorsUI: {confirmAction: async options => {
            calls.confirmations.push(options);
            return window.confirmResult !== false;
        }},
        showSuccess: message => calls.success.push(message),
        showError: message => calls.errors.push(message),
        location: {reload: () => calls.timers.push('reload')},
    });
    const context = {
        window, React, calls,
        navigator: {clipboard: {writeText: async value => { calls.copied = value; }}},
        setTimeout: callback => { callback(); return 1; },
    };
    vm.runInNewContext(code, context, {filename: sourcePath});
    return {window, calls};
}

function flatten(node, result = []) {
    if (Array.isArray(node)) node.forEach(child => flatten(child, result));
    else if (node && typeof node === 'object') {
        result.push(node);
        flatten(node.children, result);
    }
    return result;
}

test('dashboard station metrics classify stream, token, sync, and antenna states', () => {
    const {window} = loadComponent('dashboard-list.js', [
        'getDeviceOpsFlags', 'hasAccessTokenGap', 'isDeviceStaleOffline', 'getListConfigBoolean',
        'isListServerConfigured', 'formatListServerSpeed', 'getListServerStatus', 'getListServerSettings',
        'getListRtcmTelemetry', 'getListDisplayStatus', 'getListOutputSpeed', 'getEmptyStationMessage',
        'getDeviceListMetrics',
    ]);
    const h = window.__testApi;
    assert.equal(h.getListConfigBoolean(undefined, true), true);
    assert.equal(h.getListConfigBoolean(' OFF ', true), false);
    assert.equal(h.getListConfigBoolean('yes', false), true);
    assert.equal(h.getListConfigBoolean(0, true), false);
    assert.equal(h.getListConfigBoolean('unknown', false), true);
    assert.equal(h.isListServerConfigured({serverhost1: 'host', port1: 2101, mountpoint1: 'BASE'}, 1), true);
    assert.equal(h.isListServerConfigured({serverhost1: 'host', port1: 2101}, 1), false);
    assert.deepEqual({...h.formatListServerSpeed(0)}, {value: '0', unit: 'B/s'});
    assert.deepEqual({...h.formatListServerSpeed(1536)}, {value: '1.5', unit: 'KB/s'});

    const configured = {serverhost1: 'caster', port1: 2101, mountpoint1: 'BASE', server1_enabled: true};
    const noStream = h.getDeviceOpsFlags({status: 'online', service_config: configured});
    assert.equal(noStream.alert, true);
    assert.equal(noStream.noStream, true);
    assert.match(noStream.alertTitle, /correction/);
    assert.equal(h.getDeviceOpsFlags({status: 'locked'}).alertTitle, 'Locked');
    assert.equal(h.getDeviceOpsFlags({is_synced: false, sync_errors: ['failed']}).alertTitle, 'failed');
    assert.equal(h.getDeviceOpsFlags({status: 'online', rtcm_input_bps: 40}).antennaFault, true);
    assert.equal(h.getDeviceOpsFlags({antenna_status: {state: 'FAULT', message: 'Antenna'}}).alertTitle, 'Antenna');
    assert.equal(h.getDeviceOpsFlags({status: 'online', service_config: configured,
        ntrip_stats: {server1_bps: 100}}).noStream, false);

    assert.equal(h.hasAccessTokenGap({serial: 'MONITOR_70001', status: 'awaiting_license'}), false);
    assert.equal(h.hasAccessTokenGap({status: 'offline', stale: true,
        system_info: {auth_status: {server_token_present: false}}}), true);
    assert.equal(h.hasAccessTokenGap({status: 'offline', stale: true,
        system_info: {auth_status: {server_token_present: true}}}), false);
    assert.equal(h.hasAccessTokenGap({status: 'online', system_info: {auth_status: {token_deployment_pending: true}}}), true);
    assert.equal(h.hasAccessTokenGap({status: 'awaiting_license'}), true);
    assert.equal(h.hasAccessTokenGap({status: 'online', system_info: {auth_status: {token_check_available: false}}}), false);
    assert.equal(h.hasAccessTokenGap({status: 'online', system_info: {auth_status: {token_synced: true}}}), false);

    assert.equal(h.getListServerStatus({device: {}, server: {bps: 20}, serverId: 1,
        effectiveStatus: 'online', sourceOffline: false}), 'online');
    assert.equal(h.getListServerStatus({device: {}, server: {sleep: true}, serverId: 1,
        effectiveStatus: 'online', sourceOffline: false}), 'sleep');
    assert.equal(h.getListServerStatus({device: {}, server: {connected: true}, serverId: 1,
        effectiveStatus: 'online', sourceOffline: false}), 'online');
    assert.equal(h.getListServerStatus({device: {}, server: {}, serverId: 1, preferredServerId: 1,
        effectiveStatus: 'sleep', sourceOffline: false}), 'sleep');
    assert.equal(h.getListServerStatus({device: {}, server: {}, serverId: 1,
        effectiveStatus: 'online', sourceOffline: true}), 'disconnected');

    const device = {status: 'sleep', service_config: {...configured, server1_stream_on_demand: true},
        ntrip_stats: {server1_bps: 0, rtcm_input_bps: 750}, ntrip_status: {server1: {sleep: true}}};
    const settings = h.getListServerSettings(device);
    const telemetry = h.getListRtcmTelemetry(device, settings);
    assert.equal(telemetry.s1UseRtcmSleepUi, true);
    assert.deepEqual({...h.getListOutputSpeed(telemetry.server1, false, true, telemetry.rtcmInputBps)},
        {value: '750', unit: 'B/s'});
    assert.equal(h.getListDisplayStatus(device, 100).displayStatusKey, 'sleep');
    assert.equal(h.getEmptyStationMessage('pt', 'all', 'fixed'), 'Không tìm thấy trạm phù hợp trong nhóm này.');
    assert.match(h.getEmptyStationMessage('', 'all', 'mobile'), /Base 4G/);
    assert.match(h.getEmptyStationMessage('', 'all', 'fixed'), /trạm cố định/);
    const metrics = h.getDeviceListMetrics(device, 100);
    assert.equal(metrics.s1Enabled, true);
    assert.equal(metrics.s1Speed.value, '750');
});

test('license and provisioning forms expose actions only when permitted and handle failures', async () => {
    const {window, calls} = loadComponent('forms/license-provision.js', ['getLicenseStatusMessage']);
    const device = {serial: 'PI-1', name: 'Base 1', system_info: {auth_status: {server_token_present: false}}};
    const viewer = window.LicenseForm({device, currentUser: {role: 'viewer'}});
    assert.equal(flatten(viewer).filter(node => node.type === 'button' && node.props.type === 'submit').length, 0);
    assert.match(JSON.stringify(viewer), /liên hệ admin/);
    await viewer.props.onSubmit({preventDefault() {}});
    assert.equal(calls.requests.length, 0);

    const admin = window.LicenseForm({device, currentUser: {role: 'admin'}});
    const nodes = flatten(admin);
    const submit = nodes.find(node => node.type === 'button' && node.props.type === 'submit');
    assert.ok(submit);
    assert.equal(nodes.filter(node => node.type === 'button').length, 3);
    await admin.props.onSubmit({preventDefault() {}});
    assert.equal(JSON.stringify(calls.requests[0]), JSON.stringify({url: '/devices/PI-1/token', options: {method: 'POST'}}));
    assert.equal(calls.success.length, 1);

    window.fetchResponse = {ok: false, json: async () => ({detail: 'server rejected'})};
    await admin.props.onSubmit({preventDefault() {}});
    assert.match(calls.errors.at(-1), /server rejected/);
    const disabled = window.LicenseForm({device, currentUser: {role: 'admin'}, disabled: true});
    await disabled.props.onSubmit({preventDefault() {}});
    assert.equal(calls.requests.length, 2);

    window.fetchResponse = {ok: true, json: async () => ({})};
    const bypass = flatten(window.LicenseForm({device, currentUser: {role: 'admin'}}))
        .find(node => node.type === 'button' && node.props.className?.includes('outline-warning'));
    await bypass.props.onClick();
    assert.equal(calls.confirmations.length, 1);
    assert.equal(JSON.stringify(calls.requests.at(-1)), JSON.stringify({url: '/devices/PI-1/bypass',
        options: {method: 'POST', body: JSON.stringify({enabled: true})}}));
    assert.ok(calls.timers.includes('reload'));

    window.confirmResult = false;
    const cancelledBypass = flatten(window.LicenseForm({device, currentUser: {role: 'admin'}}))
        .find(node => node.type === 'button' && node.props.className?.includes('outline-warning'));
    const requestCount = calls.requests.length;
    await cancelledBypass.props.onClick();
    assert.equal(calls.requests.length, requestCount);

    const provision = window.ProvisionForm({device: {serial: 'PI-2', name: 'Station'},
        onProvision: async (...args) => calls.provisioned = args});
    const provisionNodes = flatten(provision);
    const input = provisionNodes.find(node => node.props.id === 'station-name');
    const provisionSubmit = provisionNodes.find(node => node.type === 'button');
    const provisionForm = provisionNodes.find(node => node.type === 'form');
    assert.equal(input.props.value, 'Station');
    await provisionForm.props.onSubmit({preventDefault() {}});
    assert.deepEqual(calls.provisioned, ['PI-2', 'Station']);
    input.props.onChange({target: {value: '   '}});
    const emptyProvision = flatten(window.ProvisionForm({device: {serial: 'PI-2', name: '   '},
        onProvision: async () => assert.fail('empty station names must be rejected')}));
    await emptyProvision.find(node => node.type === 'form').props.onSubmit({preventDefault() {}});
    assert.match(calls.errors.at(-1), /nhập tên trạm/);
    assert.ok(provisionSubmit);
    const readOnly = window.ProvisionForm({device: {serial: 'PI-2', name: 'Station'}, disabled: true,
        onProvision: async () => assert.fail('read-only provisioning must not run')});
    await flatten(readOnly).find(node => node.type === 'form').props.onSubmit({preventDefault() {}});
    assert.equal(flatten(readOnly).filter(node => node.type === 'button').length, 0);
});
