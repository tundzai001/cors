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

function loadHomepage({ reducedMotion = false, token = null, search = '', browser = {}, globals = {} } = {}) {
    const effects = [];
    const calls = [];
    const observers = [];
    const React = {
        Fragment: Symbol('Fragment'),
        createElement(type, props, ...children) {
            return { type, props: props || {}, children: children.flat(Infinity) };
        },
        useState(initial) { return [initial === '' && search ? search : initial, () => {}]; },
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
        ...browser,
    };
    vm.runInNewContext(code, {
        React, window, IntersectionObserver: Observer,
        ...globals,
        localStorage: { getItem: () => token },
        sessionStorage: { getItem: () => null },
    }, { filename: sourcePath });
    return { render: (props = {}) => window.HomePageEnterprise(props), renderLogin: () => window.BaseLogin(), renderNetwork: props => window.BaseNetwork(props), effects, calls, observers };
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
    assert.deepEqual(chapters.map(chapter => chapter.props.id), ['base-ainavi', 'base-network', 'base-installation', 'base-applications']);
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
        '/assets/img/aitogy-b290-uav.webp', '/assets/img/aitogy-base-monitoring.webp',
    ]);
    assert.ok(images.every(image => image.props.loading === 'lazy'));
    assert.ok(features.every(feature => findAll(feature, node => node.type === 'dd').length === 2));
    const [related] = findAll(tree, node => node.props.className === 'base-use-cases');
    const fieldCases = findAll(related, node => node.type === 'article');
    assert.equal(fieldCases.length, 3);
    assert.deepEqual(findAll(related, node => node.type === 'img').map(image => image.props.src), [
        '/assets/img/aitogy-b290-topographic-survey.webp',
        '/assets/img/aitogy-b290-construction-stakeout.webp',
        '/assets/img/aitogy-b290-farm-survey.webp',
    ]);
    assert.ok(fieldCases.every(fieldCase => findAll(fieldCase, node => node.props.loading === 'lazy').length === 1));
});

test('the public signal journey follows the satellite, Base receiver, and rover before the network map', () => {
    const tree = loadHomepage().render();
    const [journey] = findAll(tree, node => node.props.id === 'base-journey');
    const scenes = findAll(journey, node => node.type === 'img');
    assert.deepEqual(scenes.map(scene => scene.props.src), [
        '/assets/img/base-gnss-satellite.webp', '/assets/img/aitogy-base-rooftop.webp',
        '/assets/img/aitogy-b290-rover.webp', '/assets/img/vietnam-map.svg',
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
    const rooftopPackets = findAll(signals[1], node => node.props.className === 'base-photo-packet');
    assert.equal(rooftopPackets.length, 1);
    assert.ok(rooftopPackets[0].props.d.endsWith('1088 130'));
    assert.ok(findAll(signals[2], node => node.props.className === 'base-photo-packet').some(path => path.props.d.endsWith('1245 530')));
});

test('the product page links to AiNavi and shows the Base connector layout', () => {
    const tree = loadHomepage().render();
    const [shortcuts] = findAll(tree, node => node.type === 'nav' && node.props.className === 'base-shell base-hero-links');
    assert.deepEqual(findAll(shortcuts, node => node.type === 'a').map(link => link.props.href), [
        '#base-ainavi', '#base-installation', '#base-applications',
    ]);
    const storeLinks = findAll(tree, node => node.type === 'a' && node.props.href?.startsWith('https://play.google.com/'));
    assert.equal(storeLinks.length, 1);
    for (const link of storeLinks) {
        assert.equal(new URL(link.props.href).searchParams.get('id'), 'com.aitogy.ainavi.vn');
    }
    const [baseChapter] = findAll(tree, node => node.props['aria-labelledby'] === 'base-reference-title');
    assert.equal(findAll(baseChapter, node => node.props.href === '#base-installation').length, 1);
    const [installation] = findAll(tree, node => node.props.id === 'base-installation');
    const [photo] = findAll(installation, node => node.type === 'img');
    assert.equal(photo.props.src, '/assets/img/aitogy-base-pi-ports.webp');
    const [ports] = findAll(installation, node => node.type === 'dd');
    assert.equal(ports.children[0], 'Ăng-ten GNSS (SMA) · LAN RJ45 · 4 cổng USB-A · Nguồn USB-C');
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

test('keyboard focus finishes the entrance without shifting a control under a pointer', () => {
    const tree = loadHomepage().render();
    let finishes = 0;
    const target = {
        matches: () => false,
        parentElement: tree,
        getAnimations: () => [{ animationName: 'base-slide-in', finish: () => finishes++ }],
    };
    tree.props.onFocusCapture({ target, currentTarget: tree });
    assert.equal(finishes, 0);
    target.matches = selector => selector === ':focus-visible';
    tree.props.onFocusCapture({ target, currentTarget: tree });
    assert.equal(finishes, 1);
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

test('network directory searches fixed stations by name or serial and keeps map access', () => {
    const devices = [
        { serial: 'PI-1', name: 'Hà Nội', status: 'online' },
        { serial: 'PI-2', name: 'Đà Nẵng', status: 'offline' },
        { serial: 'ESP_BASE', name: 'Hà Nội mobile', status: 'online' },
    ];
    const app = loadHomepage({ search: ' hà nội ' });
    const tree = app.renderNetwork({ devices });
    const [list] = findAll(tree, node => node.type.name === 'BaseStationList');
    const links = findAll(list.type(list.props), node => node.type === 'a');
    assert.deepEqual(links.map(link => link.props.href), ['/station/ha.noi']);
    assert.deepEqual(findAll(tree, node => node.type === 'dd').map(node => node.children[0]), [3, 2, 2]);
    const [map] = findAll(tree, node => node.type === 'button');
    map.props.onClick({ currentTarget: {} });
    assert.deepEqual(app.calls, ['map']);
    const serialTree = loadHomepage({ search: 'PI-2' }).renderNetwork({
        devices, networkSummary: { total_stations: 9, active_stations: 5 },
    });
    const [serialList] = findAll(serialTree, node => node.type.name === 'BaseStationList');
    assert.deepEqual(Array.from(serialList.props.stations, station => station.serial), ['PI-2']);
    assert.deepEqual(findAll(serialTree, node => node.type === 'dd').map(node => node.children[0]), [9, 5, 2]);
});

test('network directory distinguishes loading from an empty search', () => {
    const app = loadHomepage();
    const loading = app.renderNetwork({ devices: [], pending: true });
    const empty = app.renderNetwork({ devices: [], pending: false });
    assert.deepEqual(findAll(loading, node => node.type === 'dd').map(node => node.children[0]), ['—', '—', '—']);
    assert.equal(findAll(loading, node => node.type === 'output')[0].children[0], 'Đang tải danh sách trạm…');
    assert.equal(findAll(empty, node => node.type === 'output')[0].children[0], 'Không tìm thấy trạm.');
});

test('landing animation follows visible chapters and cleans up when motion is disabled', () => {
    const classes = () => {
        const names = new Set();
        return {
            add: name => names.add(name),
            remove: name => names.delete(name),
            has: name => names.has(name),
            toggle: (name, active) => active ? names.add(name) : names.delete(name),
        };
    };
    const listeners = new Map();
    const motionEvents = new Map();
    const motion = {
        matches: true,
        addEventListener: (name, fn) => motionEvents.set(name, fn),
        removeEventListener: name => motionEvents.delete(name),
    };
    let frame = null;
    let storyTop = 0;
    const app = loadHomepage({
        browser: {
            innerHeight: 800,
            matchMedia: () => motion,
            requestAnimationFrame: handler => { frame = handler; return 1; },
            cancelAnimationFrame: () => { frame = null; },
            addEventListener: (name, fn) => listeners.set(name, fn),
            removeEventListener: name => listeners.delete(name),
        },
        globals: { ResizeObserver: class { observe() {} disconnect() {} } },
    });
    const scenes = [0, 1].map(index => {
        const styles = new Map();
        const events = new Map();
        const photo = {
            complete: true,
            naturalWidth: 800,
            addEventListener: (name, fn) => events.set(name, fn),
            removeEventListener: name => events.delete(name),
        };
        const scene = {
            dataset: { baseShot: String(index) },
            classList: classes(),
            style: { getPropertyValue: key => styles.get(key), setProperty: (key, value) => styles.set(key, value) },
            querySelector: () => photo,
            photo, events,
        };
        photo.parentElement = scene;
        return scene;
    });
    const [journey] = findAll(app.render(), node => node.props.id === 'base-journey');
    journey.props.ref.current = {
        querySelector: () => ({ children: scenes, getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }) }),
        querySelectorAll: () => [0, 100].map(top => ({ getBoundingClientRect: () => ({ top }) })),
        classList: classes(),
        getBoundingClientRect: () => ({ top: storyTop, bottom: storyTop + 1600 }),
    };
    const unmount = app.effects[1]();
    assert.ok(scenes.every(scene => scene.classList.has('base-photo-ready')));
    frame();
    assert.equal(scenes[0].style.getPropertyValue('--scene-opacity'), '0.000');
    assert.ok(scenes[1].classList.has('base-photo-signaling'));

    storyTop = 900;
    listeners.get('scroll')();
    frame();
    assert.ok(!scenes[1].classList.has('base-photo-signaling'));

    motion.matches = false;
    motionEvents.get('change')();
    assert.equal(frame, null);
    const [visibility] = app.observers;
    visibility.callback([{ target: scenes[0], intersectionRatio: .5 }]);
    assert.ok(scenes[0].classList.has('base-photo-signaling'));
    unmount();
    assert.equal(listeners.size, 0);
    assert.equal(motionEvents.size, 0);
    assert.equal(visibility.observed.size, 0);
    assert.ok(scenes.every(scene => scene.events.size === 0));
});
