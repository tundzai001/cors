const assert = require('node:assert/strict');
const test = require('node:test');
const {loadDashboard} = require('./support/dashboard-test-runtime.cjs');

function trackedElement(id, classNames = []) {
    const classes = new Set(classNames);
    const events = new Map();
    return {
        id, classes, events, textContent: '', children: [],
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            toggle(name, active) { if (active) classes.add(name); else classes.delete(name); },
        },
        appendChild(child) { this.children.push(child); },
        addEventListener: (name, callback) => events.set(name, callback),
    };
}

const devices = [
    {serial: 'S-17', name: 'Thanh Hóa', status: 'online', lat: 19.8, lon: 105.8, alt: 4.3},
    {serial: 'S-42', name: 'Hà Nội', status: 'offline', lat: 21, lon: 105, alt: 8},
];

function response(body, status = 200) {
    return {ok: status < 400, status, json: async () => structuredClone(body)};
}

function dashboardFixture(t, {role = 'admin', pathname = '/dashboard', search = '?station=s-17', signedIn = true} = {}) {
    const requests = [];
    const toasts = [];
    const documentEvents = new Map();
    const roots = new Map();
    const frames = [];
    const timers = new Map();
    const overrides = new Map();
    const history = [];
    const scrolls = [];
    const warnings = [];
    const nodeIds = [
        'device-list-root', 'details-panel-root', 'homepage-root', 'base-network-root', 'base-login-root',
        'enterprise-detail-root', 'blog-root', 'api-docs-root', 'map-root', 'admin-monitoring-widget',
        'mobile-station-list-btn', 'login-btn', 'logout-btn', 'back-home-btn', 'device-count', 'user-info',
        'view-dashboard', 'view-map', 'view-station-detail', 'nav-dashboard', 'nav-map', 'public-navigation',
    ];
    const elements = new Map(nodeIds.map(id => [id, trackedElement(id)]));
    elements.get('admin-monitoring-widget').classList.add('d-none');
    const body = trackedElement('body');
    const navbar = trackedElement('navbar');
    const storage = new Map(signedIn ? [['access_token', 'fixture-signed-in']] : []);
    const storageApi = {
        getItem: key => storage.get(key) ?? null,
        removeItem: key => { storage.delete(key); },
    };
    let preloaderDismissals = 0;
    let id = 0;
    const app = loadDashboard({
        window: {
            location: {pathname, search, replace: url => history.push(url)},
            history: {replaceState: (...args) => history.push(args.at(-1))},
            matchMedia: () => ({matches: true}),
            scrollTo: options => scrolls.push(options),
            hideAppPreloader: () => { preloaderDismissals++; },
            DeviceList: function DeviceList() { return null; },
            DetailsPanel: function DetailsPanel() { return null; },
            AllStationsMap: function AllStationsMap() { return null; },
            EnterpriseStationDetail: function EnterpriseStationDetail() { return null; },
            BlogSystem: function BlogSystem() { return null; },
            CasterConfigModal: function CasterConfigModal() { return null; },
            CasterSourcesModal: function CasterSourcesModal() { return null; },
            CorsUI: {showToast: (level, message) => toasts.push({level, message})},
            ApiClient: {
                hasToken: () => false, // No WebSocket/network connection in this integration fixture.
                async apiFetch(url, options, retries) {
                    requests.push({url, options, retries});
                    if (overrides.has(url)) return overrides.get(url)();
                    if (url === '/api/auth/me') return response({role, username: 'fixture', app_version: 'fixture-v1'});
                    if (url === '/api/map/stations') return response(devices);
                    throw new Error(`Unexpected test request: ${url}`);
                },
            },
        },
        document: {
            body,
            addEventListener: (name, callback) => documentEvents.set(name, callback),
            getElementById: name => elements.get(name),
            createElement: () => trackedElement(`generated-${++id}`),
            querySelector: selector => selector === '.navbar' ? navbar : null,
        },
        localStorage: storageApi,
        sessionStorage: {getItem: () => null, removeItem() { /* No session token in this fixture. */ }},
        console: {warn: (...args) => warnings.push(args), debug() { /* No debug output needed. */ }, error: (...args) => warnings.push(args)},
        ReactDOM: {
            createRoot(element) {
                const nodes = [];
                roots.set(element.id, nodes);
                return {render: node => nodes.push(node)};
            },
        },
        switchView: view => app.window.switchView(view), // Browser classic scripts also expose window names as globals.
        requestAnimationFrame: callback => frames.push(callback),
        setTimeout: (callback, delay) => { timers.set(++id, {callback, delay}); return id; },
        clearTimeout: timerId => { timers.delete(timerId); },
    });
    t.after(app.restore);
    return {
        ...app, requests, toasts, roots, overrides, elements, body, scrolls, warnings, history, storage,
        emitDocumentEvent: (name, event) => documentEvents.get(name)(event),
        latest: name => roots.get(name).at(-1),
        nextFrames() { for (const callback of frames.splice(0)) callback(); },
        runScheduled(delay) {
            for (const [timerId, task] of timers) {
                if (task.delay !== delay) continue;
                timers.delete(timerId);
                task.callback();
            }
        },
        get preloaderDismissals() { return preloaderDismissals; },
    };
}

test('authenticated dashboard loads station data, selects query station and wires controls', async t => {
    const ui = dashboardFixture(t);
    await ui.emitDocumentEvent('DOMContentLoaded');
    assert.deepEqual(ui.requests.map(call => call.url), ['/api/auth/me', '/api/map/stations']);
    assert.equal(ui.window.APP_VERSION, 'fixture-v1');
    assert.equal(ui.window.globalState.selectedDeviceSerial, 'S-17');
    assert.equal(ui.preloaderDismissals, 1);
    assert.deepEqual(ui.latest('details-panel-root').children[0].props.device.base_config.coords,
        {lat: 19.8, lon: 105.8, alt: 4.3});
    assert.equal(ui.latest('device-list-root').props.devices.length, 2);
    assert.equal(ui.elements.get('device-count').textContent, 2);
    assert.equal(ui.elements.get('user-info').textContent, 'fixture (ADMIN)');
    assert(ui.elements.get('login-btn').classes.has('d-none'));
    assert(!ui.elements.get('logout-btn').classes.has('d-none'));
    assert(!ui.elements.get('admin-monitoring-widget').classes.has('d-none'));
    assert(ui.body.classes.has('mobile-detail-open'));
    ui.elements.get('mobile-station-list-btn').events.get('click')();
    assert(!ui.body.classes.has('mobile-detail-open'));
    assert.deepEqual(ui.scrolls, [{top: 0, behavior: 'auto'}]);

    ui.latest('device-list-root').props.onSearch('Hà Nội');
    ui.runScheduled(200);
    ui.nextFrames();
    assert.deepEqual(ui.latest('device-list-root').props.devices.map(device => device.serial), ['S-42']);

    ui.window.renderBlog('status-update');
    assert.equal(ui.latest('blog-root').props.slug, 'status-update');
    assert.deepEqual(ui.warnings, []);
});

test('authenticated viewer renders the map without privileged widgets', async t => {
    const ui = dashboardFixture(t, {role: 'viewer', search: '?view=map'});
    await ui.emitDocumentEvent('DOMContentLoaded');
    ui.nextFrames();
    assert.equal(ui.window.globalState.currentView, 'map');
    assert.equal(ui.latest('map-root').props.currentUser.role, 'viewer');
    assert.equal(ui.latest('device-list-root'), null);
    assert.equal(ui.latest('details-panel-root'), null);
    assert(ui.elements.get('admin-monitoring-widget').classes.has('d-none'));
    assert(!ui.elements.get('back-home-btn').classes.has('d-none'));
    assert.deepEqual(ui.warnings, []);
});

test('authenticated station path canonicalizes the station URL and opens detail', async t => {
    const ui = dashboardFixture(t, {pathname: '/station/S-17', search: ''});
    await ui.emitDocumentEvent('DOMContentLoaded');
    assert.equal(ui.window.globalState.currentView, 'station-detail');
    assert.equal(ui.latest('enterprise-detail-root').props.device.serial, 'S-17');
    assert.deepEqual(ui.history, ['/station/thanh.hoa']);
    assert.deepEqual(ui.warnings, []);
});

test('invalid authenticated bootstrap clears the local token and stops private rendering', async t => {
    const ui = dashboardFixture(t);
    ui.overrides.set('/api/auth/me', () => response({}, 401));
    await ui.emitDocumentEvent('DOMContentLoaded');
    assert.equal(ui.window.globalState.currentUser, null);
    assert.equal(ui.storage.has('access_token'), false);
    assert.equal(ui.window.globalState.currentView, 'homepage');
    assert.deepEqual(ui.history, ['/']);
    assert.equal(ui.roots.size, 0);
    assert.equal(ui.preloaderDismissals, 1);
});

test('station controls marshal benign fixtures and preserve dashboard state on command rejection', async t => {
    const ui = dashboardFixture(t);
    await ui.emitDocumentEvent('DOMContentLoaded');
    const station = ui.latest('details-panel-root').children[0].props;
    const cmd = '/api/devices/S-17/command';
    const configUrl = '/api/devices/S-17/configure-chip';
    ui.overrides.set(cmd, () => response({name: 'Đài mẫu'}));
    ui.overrides.set(configUrl, () => response({auto_cors_selection: 'awaiting_gga'}));
    ui.overrides.set('/api/devices/S-17/reset', () => response({}));
    await station.onReset('S-17');
    await station.onDeployLicense('S-17', 'synthetic-fixture');
    await station.onProvision('S-17', 'Tên đề xuất');
    await station.onReadBaseStatus('S-17');
    await station.onApplyAutoProvince('S-17', '01');
    const params = {base_setup_method: 'AUTO_CORS', gnss_options: {gps: true}};
    await station.onConfigureChip('S-17', {params, mode: 'rover', auto_cors: {source_mode: 'nearest'}});
    const commands = ui.requests.filter(call => call.url === cmd).map(call => JSON.parse(call.options.body));
    assert.deepEqual(commands, [
        {command: 'DEPLOY_LICENSE', payload: {license_key: 'synthetic-fixture'}},
        {command: 'PROVISION_DEVICE', payload: {name: 'Tên đề xuất'}},
        {command: 'CHECK_BASE_STATUS', payload: {}},
        {command: 'APPLY_VN2000_PROVINCE', payload: {province_code: '01'}},
    ]);
    const reset = ui.requests.find(call => call.url.endsWith('/reset'));
    assert.equal(reset.options.method, 'POST');
    const config = ui.requests.at(-1);
    assert.equal(config.options.timeoutMs, 60000);
    assert.equal(config.retries, 0);
    assert.equal(JSON.parse(config.options.body).command, 'CONFIGURE_CHIP');
    const current = () => ui.window.globalState.devices.find(device => device.serial === 'S-17');
    assert.equal(current().name, 'Đài mẫu');
    assert.deepEqual(current().base_config.gnss_options, {gps: true});
    assert.equal(current().base_config.auto_cors_source_mode, 'nearest');
    assert.match(ui.toasts.at(-1).message, /chờ vị trí GNSS/);

    ui.overrides.set(cmd, () => response({detail: 'fixture rejected'}, 400));
    ui.overrides.set(configUrl, () => response({detail: 'invalid choice'}, 400));
    await assert.rejects(station.onProvision('S-17', 'Tên không lưu'), /fixture rejected/);
    assert.equal(current().name, 'Đài mẫu');
    await assert.rejects(station.onReadBaseStatus('S-17'), /fixture rejected/);
    await assert.rejects(station.onConfigureChip('S-17', {params: {base_setup_method: 'FIXED_LLA'}}), /invalid choice/);
    assert.equal(current().base_config.base_setup_method, 'AUTO_CORS');
    assert.equal(ui.toasts.at(-1).level, 'danger');
});
