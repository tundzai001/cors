const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/main.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const start = source.indexOf('const PUBLIC_ROUTES =');
const end = source.indexOf("if (document.readyState === 'loading')", start);
test.before(() => {
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
});
const lineOffset = source.slice(0, start).split('\n').length - 1;

function loadBootstrap() {
    const calls = {views: [], dismissed: 0, roots: [], replaced: []};
    const elements = new Map(['homepage-root', 'base-login-root', 'enterprise-detail-root', 'blog-root', 'api-docs-root']
        .map(id => [id, {id}]));
    const storage = new Map();
    const context = vm.createContext({
        console: {warn() {}, error() {}},
        window: {
            location: {pathname: '/', search: '', replace: path => calls.replaced.push(path)},
            history: {replaceState: (...args) => calls.replaced.push(args)},
        },
        localStorage: {getItem: key => storage.get(key) || null, removeItem: key => storage.delete(key)},
        sessionStorage: {getItem: key => storage.get(`session:${key}`) || null, removeItem: key => storage.delete(`session:${key}`)},
        document: {
            getElementById: id => elements.get(id) || null,
            createElement: tag => ({tag}),
            body: {appendChild() {}},
        },
        ReactDOM: {createRoot: element => { const root = {element}; calls.roots.push(root); return root; }},
        globalState: {devices: [], selectedDeviceSerial: null, currentView: 'homepage', publicNetworkSummary: null},
        switchView: view => calls.views.push(view),
        dismissAppPreloader: () => calls.dismissed++,
        loadInitialDevices: async () => {},
        resolveDeviceFromStationPath: token => token === 'known' ? {serial: 'PI-1'} : null,
        buildPublicStationPath: device => `/station/${device.serial.toLowerCase()}`,
        renderReactComponent() {},
        softGoHome: () => calls.views.push('home'),
    });
    context.ReactDOM.createRoot = element => { const root = {element}; calls.roots.push(root); return root; };
    vm.runInContext(`${'\n'.repeat(lineOffset)}${source.slice(start, end)}`, context, {filename: sourcePath});
    return {context, calls, storage};
}

test('public routes remain public and unauthenticated private routes clear stale tokens', async () => {
    const {context, calls, storage} = loadBootstrap();
    assert.equal(context.isPublicRoute('/'), true);
    assert.equal(context.isPublicRoute('/station/base-1'), true);
    assert.equal(context.isPublicRoute('/api/docs'), true);
    assert.equal(context.isPublicRoute('/private'), false);
    assert.equal(context.hasAccessToken(), false);

    storage.set('access_token', 'stale-local-token');
    context.redirectUnauthenticatedUser();
    assert.equal(storage.has('access_token'), false);
    context.window.location.pathname = '/private';
    assert.equal(context.hasAccessToken(), false);
    await context.initializeCorsApp();
    assert.equal(storage.has('access_token'), false);
    assert.equal(calls.views.at(-1), 'home');

    context.window.location.pathname = '/blog/security';
    await context.initializeCorsApp();
    assert.equal(calls.views.at(-1), 'blog');
    assert.ok(calls.dismissed >= 1);
    assert.equal(calls.roots.length, 5);
});

test('the shared page opens the login view without requesting stations', async () => {
    const {context, calls, storage} = loadBootstrap();
    context.window.location.pathname = '/login';
    context.loadInitialDevices = () => assert.fail('login should not load the station network');
    await context.initializeCorsApp();
    assert.deepEqual(calls.views, ['login']);
    assert.equal(calls.dismissed, 0);
    assert.equal(calls.roots.find(root => root.element.id === 'base-login-root')?.element.id, 'base-login-root');

    storage.set('access_token', 'fixture-token');
    await context.initializeCorsApp();
    assert.equal(calls.replaced.at(-1), '/');
});

test('public station routes resolve a station and replace noncanonical paths', async () => {
    const {context, calls} = loadBootstrap();
    context.window.location.pathname = '/station/known';
    await context.initializePublicRoute('/station/known');
    assert.equal(context.globalState.selectedDeviceSerial, 'PI-1');
    assert.deepEqual(calls.replaced.map(call => call[2]), ['/station/pi-1']);
    assert.equal(calls.views.at(-1), 'station-detail');
    assert.equal(calls.dismissed, 1);

    await context.initializePublicRoute('/api/docs');
    assert.equal(calls.views.at(-1), 'api-docs');
    assert.equal(calls.dismissed, 2);
});
