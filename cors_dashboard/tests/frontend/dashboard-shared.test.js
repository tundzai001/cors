const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const sourcePath = path.resolve(__dirname, '../../src/js/dashboard-shared.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function loadShared() {
    const context = { window: {} };
    vm.createContext(context);
    vm.runInContext(source, context, { filename: sourcePath });
    return { api: context.window.CorsDashboardShared, context };
}

test('shared Leaflet helpers handle missing and available providers', () => {
    const { api, context } = loadShared();
    assert.equal(api.getLeaflet(), null);
    assert.equal(api.createMarkerClusterGroup(), null);

    context.window.L = { map: true };
    assert.equal(api.getLeaflet(), null);

    const group = {};
    context.window.Leaflet = { map() {}, layerGroup: () => group };
    assert.equal(api.getLeaflet(), context.window.Leaflet);
    assert.equal(api.createMarkerClusterGroup({ cluster: true }), group);

    context.window.Leaflet = { map() {} };
    assert.equal(api.createMarkerClusterGroup(), null);
});

test('shared status maps, colors, and compatible boolean parsing cover legacy values', () => {
    const { api } = loadShared();
    assert.equal(api.STATUS_TEXT_MAP.online, 'ONLINE');
    assert.equal(api.STATUS_CLASS_MAP.offline, 'bg-danger');
    assert.equal(api.getStatusColor('auto_setup_wait_fix'), '#0dcaf0');
    assert.equal(api.getStatusColor('unknown'), '#6c757d');

    for (const value of [true, 1, ' TRUE ', 'yes', 'on']) {
        assert.equal(api.parseBoolCompat(value), true);
    }
    for (const value of [false, 0, ' FALSE ', 'no', 'off']) {
        assert.equal(api.parseBoolCompat(value, true), false);
    }
    assert.equal(api.parseBoolCompat(undefined, true), true);
    assert.equal(api.parseBoolCompat('unknown'), true);
});

test('preferred caster selection uses configured and enabled output servers', () => {
    const { api } = loadShared();
    assert.equal(api.PREFERRED_DOMAINS.join(','), 'aitogy.com.vn,aitogy.click');
    assert.equal(api.isPreferredHost(' AITOGY.CLICK:2101 '), true);
    assert.equal(api.isPreferredHost('caster.example'), false);
    assert.equal(api.isServerConfiguredCompat({ serverhost1: ' host ', port1: 2101, mountpoint1: 'M' }, 1), true);
    assert.equal(api.isServerConfiguredCompat({ serverhost1: 'host', port1: 0, mountpoint1: 'M' }, 1), false);

    const device = { service_config: {
        serverhost1: 'caster.example', port1: 2101, mountpoint1: 'M1',
        serverhost2: 'aitogy.com.vn', port2: 2101, mountpoint2: 'M2'
    } };
    assert.equal(api.getPreferredOutputServerId(device), 2);
    assert.equal(api.getPreferredOutputServerId({ service_config: { server1_enabled: false, server2_enabled: false } }), null);
    assert.equal(api.getPreferredOutputServerId({ service_config: { server1_enabled: true } }), 1);
});

test('server telemetry respects source precedence, connectivity, and on-demand sleep', () => {
    const { api } = loadShared();
    const fromStats = api.getServerTelemetry({
        ntrip_stats: { server1_bps: '120' },
        ntrip_status: { server1: { connected: false } },
        ntrip_stream_state: { server1: { on_demand: true, active: false } }
    }, 1);
    assert.deepEqual({ ...fromStats }, {
        bps: 120, hasBps: true, connected: true, hasConnection: true,
        sleep: true, onDemand: true, active: false
    });

    const fromStatus = api.getServerTelemetry({
        ntrip_status: { server2: { bps: 'bad', connected: true } },
        service_config: { stream_on_demand: true, stream_active: false }
    }, 2);
    assert.deepEqual({ ...fromStatus }, {
        bps: 0, hasBps: true, connected: true, hasConnection: true,
        sleep: true, onDemand: true, active: false
    });
    assert.equal(api.getServerTelemetry({}, 1).connected, false);
});

test('offline information handles seconds, milliseconds, stale threshold, and unknown time', () => {
    const { api } = loadShared();
    const now = 2_000_000_000_000;
    assert.equal(api.getOfflineInfo({ status: 'online', timestamp: now / 1000 - 100 }, now), null);
    assert.equal(api.getOfflineInfo({ status: 'online' }, now), null);

    const stale = api.getOfflineInfo({ status: 'online', timestamp: now / 1000 - 1000 }, now);
    assert.equal(stale.sinceSeconds, now / 1000 - 820);
    assert.equal(stale.elapsedSeconds, 820);
    assert.equal(stale.durationText, '13 minutes');

    const unknown = api.getOfflineInfo({ status: 'offline' }, now);
    assert.deepEqual({ ...unknown }, {
        sinceSeconds: null, sinceText: null, elapsedSeconds: null, durationText: null, unknown: true
    });
    assert.equal(api.getOfflineInfo({ status: 'offline', offline_since: now - 2 * 86400_000 }, now).durationText, '2 days');
    assert.equal(api.getOfflineInfo({ status: 'offline', offline_since: now / 1000 - 3660 }, now).durationText, '1 hour 1 minute');
    assert.equal(api.getOfflineInfo({ status: 'offline', offline_since: now / 1000 - 30 }, now).durationText, 'Less than a minute');
});

test('map status reflects readonly bases, token readiness, active setup, streams, and virtual input', () => {
    const { api } = loadShared();
    const now = Date.now();
    assert.equal(api.getMapEffectiveStatus({ status: 'online', timestamp: now / 1000 - 500 }, now), 'offline');
    assert.equal(api.getMapEffectiveStatus({ status: 'streaming', serial: 'MONITOR_70001' }, now), 'online');
    assert.equal(api.getMapEffectiveStatus({ status: 'awaiting_license', system_info: { auth_status: { token_synced: true } } }, now), 'awaiting_agent');
    assert.equal(api.getMapEffectiveStatus({ status: 'starting' }, now), 'starting');
    assert.equal(api.getMapEffectiveStatus({ status: 'auto_setup_averaging' }, now), 'auto_setup_averaging');
    assert.equal(api.getMapEffectiveStatus({ status: 'unknown', detected_chip_type: 'VIRTUAL', ntrip_stats: { rtcm_in_bps: 20 } }, now), 'online');
    assert.equal(api.getMapEffectiveStatus({ status: 'awaiting_license', ntrip_stream_state: { server1: { sleep: true } }, ntrip_stats: { rtcm_input_bps: 2 } }, now), 'sleep');
    assert.equal(api.getMapEffectiveStatus({ status: 'online' }, now), 'online');
    assert.equal(api.getMapEffectiveStatus({
        status: 'online', service_config: { server1_enabled: true, serverhost1: 'aitogy.com.vn' },
        ntrip_stats: { server1_bps: 8 }
    }, now), 'online');
    assert.equal(api.getMapEffectiveStatus({
        status: 'online', service_config: { server1_enabled: true, serverhost1: 'aitogy.com.vn' },
        ntrip_stream_state: { server1: { on_demand: true, active: false } }
    }, now), 'sleep');
    assert.equal(api.getMapEffectiveStatus({
        status: 'online', service_config: { server1_enabled: true, serverhost1: 'aitogy.com.vn' },
        ntrip_status: { server1: true }
    }, now), 'online');
    assert.equal(api.getMapEffectiveStatus({
        status: 'online', service_config: { server1_enabled: true, serverhost1: 'aitogy.com.vn' }
    }, now), 'online');
    assert.equal(api.isReadonly4gBase({ serial: 'esp_70001', service_config: { mountpoint1: '70001' } }), false);
    assert.equal(api.isReadonly4gBase({ service_config: { mountpoint1: '/70001' } }), true);
    assert.equal(api.isAccessTokenSynced({ system_info: { auth_status: { token_synced: true } } }), true);
    assert.equal(api.isAccessTokenSynced({ system_info: { auth_status: { token_synced: true, needs_token_deploy: true } } }), false);
});

test('server locks are sorted, match reported state, and can filter removed server config', () => {
    const { api } = loadShared();
    const device = {
        server_config_lock: { locked_servers: [2, 1] },
        system_info: { device_lock: { locked_servers: [1, 2] } }
    };
    assert.deepEqual([...api.getLockedServers(device)], [1, 2]);
    assert.equal(api.isDeviceLockApplied(device), true);
    assert.equal(api.isDeviceLockApplied({ ...device, system_info: { device_lock: { all: true, locked_servers: [1, 2] } } }), false);
    assert.deepEqual([...api.getLockedServers({ server_config_lock: { server1_enabled: false } })], [1]);

    assert.deepEqual({ ...api.removeServiceServers({
        server1_enabled: true, serverhost1: 'caster', port1: 2101, mountpoint1: 'M1', password1: 'secret',
        server2_enabled: true, serverhost2: 'other', port2: 2101, mountpoint2: 'M2', password2: 'secret2',
        keep: 'value'
    }, [1]) }, {
        server2_enabled: true, serverhost2: 'other', port2: 2101, mountpoint2: 'M2', password2: 'secret2', keep: 'value'
    });
});
