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
    return { render: (props = {}) => window.HomePageEnterprise(props), effects, calls, observers };
}

function findAll(node, predicate) {
    if (Array.isArray(node)) return node.flatMap(child => findAll(child, predicate));
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, 'type')) return [];
    const children = findAll(node.children, predicate);
    return predicate(node) ? [node, ...children] : children;
}

test('landing shows network totals and canonical station directory links', () => {
    const tree = loadHomepage().render({
        devices: [
            { serial: 'PI-1', name: 'Trạm Hà Nội / Bắc', status: 'online' },
            { serial: 'PI-2', name: 'Station Two', status: 'offline' },
        ],
        networkSummary: { total_stations: 12, active_stations: 7, coverage_areas: 5 },
    });
    const links = findAll(tree, node => node.type === 'a' && node.props.href?.startsWith('/station/'));
    assert.deepEqual(links.map(link => link.props.href), ['/station/tram.ha.noi.bac', '/station/station.two']);
    assert.deepEqual(findAll(tree, node => node.type === 'dd').map(node => node.children[0]), [12, 7, 5]);
    assert.deepEqual(findAll(tree, node => node.type === 'small').map(node => node.children[0]), ['Đang hoạt động', 'Ngoại tuyến']);
});

test('landing keeps map access available when the station list is empty', () => {
    const app = loadHomepage();
    const tree = app.render({ devices: [], networkSummary: { total_stations: 0, active_stations: 0, coverage_areas: 0 } });
    assert.equal(findAll(tree, node => node.type === 'ul').length, 0);
    assert.deepEqual(findAll(tree, node => node.type === 'dd').map(node => node.children[0]), [0, 0, 0]);
    for (const mapButton of findAll(tree, node => node.type === 'button'
        && node.children.some(child => child === 'Xem bản đồ trạm' || child === 'Mở bản đồ '))) {
        mapButton.props.onClick();
    }
    assert.deepEqual(app.calls, ['map', 'map']);
});

test('system access opens the animated login drawer or routes signed-in users to the dashboard', () => {
    const visitor = loadHomepage();
    const visitorTree = visitor.render();
    const [login] = findAll(visitorTree, node => typeof node.type === 'function');
    login.props.dialogRef.current = { showModal: () => visitor.calls.push('login') };
    const [navButton] = findAll(visitorTree, node => node.props.className?.includes('btn-login-nav'));
    navButton.props.onClick();
    assert.deepEqual(visitor.calls, ['login']);

    const drawer = login.type(login.props);
    const fields = findAll(drawer, node => node.type === 'label' || node.props.type === 'submit');
    assert.equal(drawer.type, 'dialog');
    assert.deepEqual(fields.map(field => field.props.style['--step']), [2, 3, 4, 5]);

    const member = loadHomepage({ token: 'fixture-token' });
    const [accessButton] = findAll(member.render(), node => node.children.includes('Vào bảng điều khiển'));
    accessButton.props.onClick();
    assert.deepEqual(member.calls, ['dashboard']);
});

test('sections enter once when visible and skip observation in reduced motion', () => {
    const app = loadHomepage();
    const tree = app.render();
    const classes = new Set();
    const section = { classList: classes };
    tree.props.ref.current = { querySelectorAll: () => [section] };
    const cleanup = app.effects[0]();
    const [observer] = app.observers;
    assert.equal(observer.observed.has(section), true);
    observer.callback([{ target: section, isIntersecting: false }]);
    assert.equal(classes.size, 0);
    observer.callback([{ target: section, isIntersecting: true }]);
    assert.equal(classes.has('base-in-view'), true);
    assert.equal(observer.observed.has(section), false);
    cleanup();
    assert.equal(observer.observed.size, 0);

    const calm = loadHomepage({ reducedMotion: true });
    calm.render();
    assert.equal(calm.effects[0](), undefined);
    assert.equal(calm.observers.length, 0);
});
