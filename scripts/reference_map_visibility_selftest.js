const assert = require('node:assert/strict');
const fs = require('node:fs');
const {installBrowserGlobals} = require('../cors_dashboard/tests/frontend/support/browser-globals.cjs');
const stations = [{code: 'TEST', lat: 20, lon: 105}];
const globals = {
    window: {VngeonetStations: stations}, React: {memo: component => component},
};
const restore = installBrowserGlobals(globals);
try {
    require('../cors_dashboard/frontend/js/dist/stations-map.min.js');
    const {selectReferenceStations} = globals.window.CorsStationMap;
    const source = fs.readFileSync('cors_dashboard/src/js/stations-map.js', 'utf8');
    const visible = (health, show = true) => selectReferenceStations(health, show, '');
    assert.equal(visible(null).length, 0, 'Hide locations until the server explicitly enables the layer');
    assert.equal(visible({map_status_enabled: false}).length, 0, 'False hides every CORS Cuc coordinate');
    assert.equal(visible({map_status_enabled: true}).length, 1, 'True restores the layer');
    assert.equal(visible({map_status_enabled: true}, false).length, 0, 'User filter still works when enabled');
    assert(source.includes('referenceStations.forEach'), 'Leaflet consumes the gated list');
    assert(source.includes('rovers: visibleRovers, referenceStations'), 'Globe consumes the same gated list');
    console.log('PASS: env flag gates CORS Cuc locations for Leaflet and globe');
} finally {
    restore();
}
