const assert = require('node:assert/strict');
const fs = require('node:fs');
const { installBrowserGlobals } = require('../cors_dashboard/tests/frontend/support/browser-globals.cjs');
const globals = { React: {memo: component => component}, window: { CorsDashboardShared: {
    isReadonly4gBase: device => device.service_config?.mountpoint1 === '7001',
}} };
const restore = installBrowserGlobals(globals);
try {
    require('../cors_dashboard/frontend/js/dist/stations-map.min.js');
    const {selectStations} = globals.window.CorsStationMap;
    const source = fs.readFileSync('cors_dashboard/src/js/stations-map.js', 'utf8');
    const devices = ['online', 'streaming', 'offline', 'lost', 'sleep', 'locked', 'starting'].flatMap(status => [
        {serial: `esp_${status}`, status}, {serial: `MONITOR_7${status}`, status},
        {serial: `mountpoint_${status}`, status, service_config: {mountpoint1: '7001'}},
        {serial: `fixed_${status}`, status},
    ]);
    const visible = selectStations(devices.map(device => ({...device, lat: 20, lon: 105})), '', {}, true);
    assert.equal(visible.filter(item => item.is4g).length, 6, 'Only online and streaming 4G bases appear');
    assert.equal(visible.filter(item => !item.is4g).length, 7, 'Fixed base status visibility stays unchanged');
    assert(visible.every(item => !item.is4g || ['online', 'streaming'].includes(item.status)));
    assert(source.includes('is4g ? L.marker('), 'Leaflet uses a distinct 4G marker');
    assert(source.includes('<rect '), 'Leaflet 4G marker is square');
    console.log('PASS: ESP, monitor and mountpoint 4G bases are online-only; fixed bases retain all states');
} finally {
    restore();
}
