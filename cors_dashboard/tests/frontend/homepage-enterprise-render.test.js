const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const sourcePath = path.resolve(__dirname, '../../src/js/homepage-enterprise.v2.js');
const { code } = transformSync(fs.readFileSync(sourcePath, 'utf8'), {
    loader: 'jsx',
    sourcefile: sourcePath,
});

function loadHomepage({ reducedMotion = false, token = null } = {}) {
    const effects = [];
    const calls = [];
    const observers = [];
    const React = {
        Fragment: Symbol('Fragment'),
        createElement(type, props, ...children) {
            return { type, props: props || {}, children: children.flat(Infinity) };
        },
        useState(initial) { return [initial, () => {}]; },
        useRef(current) { return { current }; },
        useEffect(effect) { effects.push(effect); },
    };
    class Observer {
        constructor(callback) {
            this.callback = callback;
            this.observed = new Set();
            observers.push(this);
        }

        observe(target) { this.observed.add(target); }
        unobserve(target) { this.observed.delete(target); }
        disconnect() { this.observed.clear(); }
    }
    const window = {
        IntersectionObserver: Observer,
        matchMedia: () => ({ matches: reducedMotion }),
        openPublicMap: () => calls.push('map'),
        switchView: view => calls.push(view),
    };
    vm.runInNewContext(code, {
        React, window, IntersectionObserver: Observer,
        localStorage: { getItem: () => token },
        sessionStorage: { getItem: () => null },
    }, { filename: sourcePath });
    return { render: (props = {}) => window.HomePageEnterprise(props), renderLogin: () => window.BaseLogin(), effects, calls, observers };
}

function findAll(node, predicate) {
    if (Array.isArray(node)) return node.flatMap(child => findAll(child, predicate));
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, 'type')) return [];
    const children = findAll(node.children, predicate);
    return predicate(node) ? [node, ...children] : children;
}

test('landing shows network totals and links only to fixed Base stations', () => {
    const tree = loadHomepage().render({
        devices: [
            { serial: 'PI-1', name: 'Trạm Hà Nội / Bắc', status: 'online', is_mobile: false },
            { serial: 'PI-2', name: 'Station Two', status: 'offline' },
            { serial: 'LTE-1', name: '4G station', status: 'online', is_mobile: true },
            { serial: 'ESP_BASE', name: 'Mobile station', status: 'online' },
            { serial: 'MONITOR_7001', name: 'Read-only caster', status: 'online' },
        ],
        networkSummary: { total_stations: 12, active_stations: 7, coverage_areas: 5 },
    });
    const [directory] = findAll(tree, node => node.type === 'details');
    assert.equal(directory.props.open, undefined);
    const [stationList] = findAll(directory, node => node.type.name === 'BaseStationList');
    assert.ok(stationList, 'the directory renders its station list');
    const renderedList = stationList.type(stationList.props);
    const links = findAll(renderedList, node => node.type === 'a' && node.props.href?.startsWith('/station/'));
    assert.deepEqual(links.map(link => link.props.href), ['/station/tram.ha.noi.bac', '/station/station.two']);
    assert.equal(findAll(renderedList, node => node.type === 'li').length, 2);
    const chapters = findAll(tree, node => node.type === 'section' && node.props.id?.startsWith('base-'));
    assert.deepEqual(chapters.map(chapter => chapter.props.id), ['base-network', 'base-applications']);
    const [stats] = findAll(tree, node => node.props.className === 'base-stats');
    assert.deepEqual(findAll(stats, node => node.type === 'dd').map(node => node.children[0]), [12, 7]);
    assert.deepEqual(findAll(renderedList, node => node.type === 'small').map(node => node.children[0]), ['Đang hoạt động', 'Ngoại tuyến']);
});

test('UAV mapping and GNSS monitoring pair imagery with their outputs and applications', () => {
    const tree = loadHomepage().render();
    const [showcase] = findAll(tree, node => node.props.className?.split(' ').includes('base-application-features'));
    const features = findAll(showcase, node => node.type === 'article');
    assert.deepEqual(features.map(feature => feature.props['aria-labelledby']), ['base-uav-title', 'base-monitoring-title']);
    const [navigation] = findAll(tree, node => node.props.className === 'base-application-links');
    const links = findAll(navigation, node => node.type === 'a');
    assert.deepEqual(links.map(link => link.props.href), features.map(feature => `#${feature.props.id}`));
    const images = findAll(showcase, node => node.type === 'img');
    assert.deepEqual(images.map(image => image.props.src), [
        '/assets/img/base-uav-mapping.webp', '/assets/img/base-gnss-monitoring.webp',
    ]);
    assert.ok(images.every(image => image.props.loading === 'lazy'));
    assert.ok(features.every(feature => findAll(feature, node => node.type === 'dd').length === 2));
    const [related] = findAll(tree, node => node.props.className === 'base-use-cases');
    assert.equal(findAll(related, node => node.type === 'article').length, 5);
});

test('the public signal journey follows the satellite, Base receiver, and rover before the network map', () => {
    const tree = loadHomepage().render();
    const [journey] = findAll(tree, node => node.props.id === 'base-journey');
    const scenes = findAll(journey, node => node.type === 'img');
    assert.deepEqual(scenes.map(scene => scene.props.src), [
        '/assets/img/base-gnss-satellite.webp', '/assets/img/base-gnss-reference.webp',
        '/assets/img/base-rover-field.webp', '/assets/img/vietnam-map.svg',
    ]);
    const titles = findAll(journey, node => node.type === 'h2').map(heading => heading.props.id);
    assert.deepEqual(titles, ['base-orbit-title', 'base-reference-title', 'base-rover-title', 'base-network-title']);
    const signalChapters = findAll(journey, node => node.type === 'section' && node.props['aria-labelledby'] !== 'base-network-title');
    assert.equal(signalChapters.length, 3);
    assert.equal(findAll(signalChapters, node => node.type === 'button' || node.props.onReplay).length, 0);
});

test('the photo effects keep GNSS and RTCM anchored to the photographed devices', () => {
    const tree = loadHomepage().render();
    const shots = findAll(tree, node => node.props['data-base-shot']);
    assert.deepEqual(shots.map(scene => scene.props['data-base-shot']), ['satellite', 'base', 'rover']);
    const signals = shots.map(scene => {
        const [effect] = findAll(scene, node => node.type.name === 'BasePhotoSignal');
        assert.equal(effect.props.shot, scene.props['data-base-shot']);
        return effect.type(effect.props);
    });
    assert.equal(findAll(signals[0], node => node.props.className === 'base-photo-signal-rtcm').length, 0);
    const [incoming, outgoing] = findAll(signals[1], node => node.props.className === 'base-photo-packet');
    assert.ok(incoming.props.d.endsWith('1063 242'));
    assert.ok(outgoing.props.d.startsWith('M1063 242'));
    assert.ok(findAll(signals[2], node => node.props.className === 'base-photo-packet').some(path => path.props.d.endsWith('1195 551')));
});

test('landing keeps map access available when the station list is empty', () => {
    const app = loadHomepage();
    const tree = app.render({ devices: [], networkSummary: { total_stations: 0, active_stations: 0, coverage_areas: 0 } });
    assert.equal(findAll(tree, node => node.type === 'ul').length, 0);
    const [stats] = findAll(tree, node => node.props.className === 'base-stats');
    assert.deepEqual(findAll(stats, node => node.type === 'dd').map(node => node.children[0]), [0, 0]);
    for (const mapButton of findAll(tree, node => node.type === 'button'
        && node.children.some(child => child === 'Mở bản đồ ' || child?.children?.includes('Xem bản đồ trạm')))) {
        mapButton.props.onClick({ currentTarget: {} });
    }
    assert.deepEqual(app.calls, ['map', 'map']);
});

test('system access links to the login page and preserves signed-in dashboard access', () => {
    const visitor = loadHomepage();
    const [footer] = findAll(visitor.render(), node => node.type === 'footer');
    const guestLinks = findAll(footer, node => node.type === 'a' && node.props.href === '/login');
    assert.equal(guestLinks.length, 1);

    const navSource = fs.readFileSync(path.join(path.dirname(sourcePath), 'nav-manager.js'), 'utf8');
    const navHost = { innerHTML: '' };
    const navWindow = { location: { pathname: '/' }, ApiClient: { hasToken: () => false } };
    vm.runInNewContext(navSource, {
        window: navWindow,
        document: {
            readyState: 'loading',
            addEventListener() {},
            getElementById: id => id === 'public-navigation' ? navHost : null,
        },
    });
    navWindow.NavigationManager.renderPublicNavigation();
    assert.match(navHost.innerHTML, /href="\/login" class="public-action btn-login-nav"/);
    navWindow.ApiClient.hasToken = () => true;
    navWindow.NavigationManager.renderPublicNavigation();
    assert.match(navHost.innerHTML, /href="\/" class="public-action btn-login-nav"/);
    assert.doesNotMatch(navHost.innerHTML, /href="\/login"/);

    const login = visitor.renderLogin();
    const [form] = findAll(login, node => node.type === 'form');
    const fields = findAll(form, node => node.props.style?.['--step']);
    assert.deepEqual(fields.map(field => field.props.style['--step']), [1, 2, 3, 4]);
    assert.ok(fields.every(field => field.props.className.split(' ').includes('base-login-reveal')));
    assert.equal(login.props.onFocusCapture, undefined);
    const [password] = findAll(form, node => node.props.id === 'base-password');
    const [toggle] = findAll(form, node => node.props['aria-controls'] === password.props.id);
    assert.equal(password.props.type, 'password');
    assert.equal(toggle.props.type, 'button');
    assert.equal(toggle.props['aria-label'], 'Hiện mật khẩu');

    const member = loadHomepage({ token: 'fixture-token' });
    const [accessButton] = findAll(member.render(), node => node.children.includes('Vào bảng điều khiển'));
    assert.equal(accessButton.props.href, '/');
    accessButton.props.onClick({ preventDefault() {} });
    assert.deepEqual(member.calls, ['dashboard']);
});

test('sections replay from both edges and skip observation in reduced motion', () => {
    const app = loadHomepage();
    const tree = app.render();
    const classes = new Set();
    const section = { classList: {
        contains: name => classes.has(name),
        toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
    } };
    const landingClasses = new Set();
    tree.props.ref.current = { classList: { add: name => landingClasses.add(name), remove: name => landingClasses.delete(name) },
        querySelectorAll: () => [section] };
    const cleanup = app.effects[0]();
    assert.ok(landingClasses.has('base-reveal-enabled'));
    const [observer] = app.observers;
    assert.equal(observer.observed.has(section), true);
    const cross = (intersectionRatio, top) => observer.callback([{
        target: section, isIntersecting: intersectionRatio > 0, intersectionRatio,
        boundingClientRect: { top }, rootBounds: { top: 72 },
    }]);
    cross(0, 900);
    assert.equal(classes.size, 0);
    cross(.3, 700);
    assert.equal(classes.has('base-in-view'), true);
    cross(.16, 20);
    assert.equal(classes.has('base-in-view'), true);
    cross(.08, 12);
    assert.equal(classes.has('base-in-view'), false);
    assert.equal(classes.has('base-reveal-above'), true);
    cross(.4, 40);
    assert.equal(classes.has('base-in-view'), true);
    cross(.07, 830);
    assert.equal(classes.size, 0);
    cross(.31, 730);
    assert.equal(classes.has('base-in-view'), true);
    assert.equal(observer.observed.has(section), true);
    cleanup();
    assert.equal(observer.observed.size, 0);
    assert.equal(landingClasses.size, 0);

    const calm = loadHomepage({ reducedMotion: true });
    calm.render();
    assert.equal(calm.effects[0](), undefined);
    assert.equal(calm.observers.length, 0);
});
