const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/coordinates.js');
const plain = value => JSON.parse(JSON.stringify(value));

function element(id = '') {
    return {
        id, value: '', hidden: false, disabled: false, open: false, children: [], options: [],
        attributes: {}, listeners: {}, classList: {toggle() {}},
        addEventListener(name, handler) { this.listeners[name] = handler; },
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = nodes; },
        add(option) { this.options.push(option); },
        setAttribute(name, value) { this.attributes[name] = value; },
        removeAttribute(name) { delete this.attributes[name]; },
        querySelectorAll() { return []; },
        focus() { this.focused = true; },
    };
}

async function loadCoordinates() {
    const elements = new Map();
    const get = id => {
        if (!elements.has(id)) elements.set(id, element(id));
        return elements.get(id);
    };
    const window = {
        CorsCoordinateAngles: {
            parse(value, axis) {
                const number = Number(value);
                if (!Number.isFinite(number)) throw new Error('Nhập độ thập phân hợp lệ.');
                if (Math.abs(number) > (axis === 'lat' ? 90 : 180)) throw new Error('Tọa độ ngoài phạm vi.');
                return number;
            },
        },
    };
    const document = {getElementById: get, createElement: () => element()};
    const source = fs.readFileSync(sourcePath, 'utf8');
    const injected = source.replace('void initialize();',
        'window.__coordinateTestApi = {degrees, labels, crs, parsePoints, buildConversionBody, setCatalog: value => { catalog = value; }, setAngleMode: value => { angleMode = value; }}; window.__coordinateTestReady = initialize();');
    assert.notEqual(injected, source);
    const context = vm.createContext({
        window, document, AbortController,
        fetch: async () => { throw new Error('offline'); },
        setTimeout: () => 1, clearTimeout() {},
        console: {debug() {}},
        Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
    });
    vm.runInContext(injected, context, {filename: sourcePath});
    await window.__coordinateTestReady;
    return {api: window.__coordinateTestApi, get};
}

function row(values) {
    const inputs = values.map(value => ({
        value, attributes: {}, removeAttribute(name) { delete this.attributes[name]; },
        setAttribute(name, next) { this.attributes[name] = next; }, focus() { this.focused = true; },
    }));
    return {inputs, querySelectorAll: () => inputs};
}

test('coordinate helpers select CRS and labels for geographic, projected, and ECEF formats', async () => {
    const {api, get} = await loadCoordinates();
    api.setCatalog({systems: [{id: 'TM3-105', projection: {zone_width: 3, central_meridian: 105, scale_factor: 0.9999}}]});
    assert.equal(api.degrees(105.5), '105°30′');

    get('source-format').value = 'geographic';
    get('source-datum').value = 'VN2000';
    get('source-height').value = 'orthometric';
    api.setAngleMode('dms');
    assert.deepEqual(plain(api.labels('source')), ['Kinh độ (DMS)', 'Vĩ độ (DMS)', 'Cao độ H (m)']);
    assert.equal(api.crs('source'), 'EPSG:4756');

    get('source-format').value = 'projected';
    get('source-width').value = '6';
    get('source-zone').value = '48';
    assert.equal(api.crs('source'), 'EPSG:3405');
    get('source-zone').value = '49';
    assert.equal(api.crs('source'), 'EPSG:3406');
    get('source-datum').value = 'WGS84';
    get('source-zone').value = '48';
    assert.equal(api.crs('source'), 'EPSG:32648');

    get('source-width').value = '3';
    get('source-meridian').value = '105';
    get('source-datum').value = 'VN2000';
    assert.equal(api.crs('source'), 'TM3-105');
    get('source-meridian').value = '111';
    assert.equal(api.crs('source'), '');
    get('source-format').value = 'geocentric';
    assert.equal(api.crs('source'), 'VN2000:ECEF');
    get('source-datum').value = 'WGS84';
    assert.equal(api.crs('source'), 'EPSG:4978');
    assert.deepEqual(plain(api.labels('source')), ['X địa tâm (m)', 'Y địa tâm (m)', 'Z địa tâm (m)']);
});

test('coordinate conversion validates points, geoid height, and missing projection selection', async () => {
    const {api, get} = await loadCoordinates();
    api.setCatalog({systems: [{id: 'TM3-105', projection: {zone_width: 3, central_meridian: 105, scale_factor: 0.9999}}]});
    get('source-datum').value = 'WGS84';
    get('source-format').value = 'geographic';
    get('source-height').value = 'orthometric';
    get('source-geoid').value = '8.25';
    get('target-datum').value = 'VN2000';
    get('target-format').value = 'projected';
    get('target-width').value = '6';
    get('target-zone').value = '49';
    get('target-height').value = 'ellipsoidal';

    const points = get('point-rows');
    points.children = [row(['106', '20', '30'])];
    assert.deepEqual(plain(api.parsePoints()), [[20, 106, 30]]);
    assert.deepEqual(plain(api.buildConversionBody([[20, 106, 30]])), {
        source: 'EPSG:4326', target: 'EPSG:3406', points: [[20, 106, 30]],
        source_height: 'orthometric', source_geoid: 8.25, target_height: 'ellipsoidal',
    });

    get('source-geoid').value = '';
    assert.throws(() => api.buildConversionBody([[20, 106, 30]]), /độ lệch geoid/);
    assert.equal(get('height-options').open, true);
    assert.equal(get('source-geoid').focused, true);
    get('source-geoid').value = '8.25';

    points.children = [row(['181', '20', ''])];
    assert.throws(() => api.parsePoints(), /Điểm 1/);
    assert.equal(points.children[0].inputs[0].attributes['aria-invalid'], 'true');
    assert.equal(points.children[0].inputs[0].focused, true);
    points.children = [row(['106', '20', '30']), row(['107', '21', ''])];
    assert.throws(() => api.parsePoints(), /độ cao cho tất cả/);

    get('source-format').value = 'projected';
    get('source-width').value = '3';
    get('source-meridian').value = '111';
    get('source-region-field').hidden = true;
    assert.throws(() => api.buildConversionBody([[20, 106]]), /Chọn vùng đo hoặc kinh tuyến/);
    assert.equal(get('source-projection').open, true);
    assert.equal(get('source-meridian').focused, true);
});
