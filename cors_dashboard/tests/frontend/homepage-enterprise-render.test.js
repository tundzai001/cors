const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/homepage-enterprise.v2.js');

function loadHomepage({motion = false} = {}) {
    const listeners = [];
    const effects = [];
    const observers = [];
    const frames = new Map();
    const canceledFrames = [];
    let frameId = 0;
    let now = 100;
    const React = {
        Fragment: Symbol('Fragment'),
        createElement(type, props, ...children) {
            return {type, props: props || {}, children: children.flat(Infinity)};
        },
        useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
        useRef(initial) { return {current: initial}; },
        useMemo(factory) { return factory(); },
        useCallback(callback) { return callback; },
        useEffect(callback) { effects.push(callback); },
    };
    const window = {
        CorsPerformance: {decorativeMotion: motion, reducedMotion: !motion, canUse3D: false,
            tier: 'high', particleCount: 10, frameInterval: 0},
        location: {href: ''},
        innerHeight: 100, innerWidth: 100, scrollX: 0, scrollY: 0,
        performance: {now: () => now},
        matchMedia: () => ({matches: true}),
        addEventListener: (...args) => listeners.push(args),
        removeEventListener: (...args) => listeners.push(['removed', ...args]),
    };
    const documentListeners = [];
    const bodyListeners = [];
    const document = {
        visibilityState: 'visible', querySelectorAll: () => [], getElementById: () => null,
        querySelector: () => null,
        addEventListener: (...args) => documentListeners.push(args),
        removeEventListener: (...args) => documentListeners.push(['removed', ...args]),
        body: {addEventListener: (...args) => bodyListeners.push(args),
            removeEventListener: (...args) => bodyListeners.push(['removed', ...args])},
    };
    class Observer {
        constructor(callback, options) { this.callback = callback; this.options = options; observers.push(this); }
        observe(target) { this.target = target; }
        disconnect() { this.disconnected = true; }
    }
    const instrumented = fs.readFileSync(sourcePath, 'utf8').replace(
        'window.HomePageEnterprise = HomePageEnterprise;',
        'window.__homepageTestApi = {ParticleField, useCinematicScroll}; window.HomePageEnterprise = HomePageEnterprise;'
    );
    const context = vm.createContext({
        React, window, IntersectionObserver: Observer,
        document,
        localStorage: {getItem: () => null},
        sessionStorage: {getItem: () => null},
        console: {warn() {}},
        requestAnimationFrame(callback) { const id = ++frameId; frames.set(id, callback); return id; },
        cancelAnimationFrame(id) { canceledFrames.push(id); frames.delete(id); },
        Math: Object.assign(Object.create(Math), {random: () => 0.99}),
    });
    vm.runInContext(instrumented, context, {filename: sourcePath});
    return {
        render: props => window.HomePageEnterprise(props), api: window.__homepageTestApi,
        listeners, document, documentListeners, bodyListeners, effects, observers, frames, canceledFrames,
        setNow(value) { now = value; },
    };
}

function walk(node, visit) {
    if (Array.isArray(node)) return node.forEach(child => walk(child, visit));
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, 'type')) return;
    visit(node);
    walk(node.children, visit);
}

test('enterprise homepage renders network totals and canonical station directory links', () => {
    const app = loadHomepage();
    const tree = app.render({
        devices: [
            {serial: 'PI-1', name: 'Trạm Hà Nội / Bắc', status: 'online', location: 'Ba Đình, Hà Nội'},
            {serial: 'PI-2', name: 'Station Two', status: 'offline', location: 'Đà Nẵng'},
        ],
        networkSummary: {total_stations: 12, active_stations: 7, coverage_areas: 5},
    });
    const links = [];
    let directory;
    walk(tree, node => {
        if (node.type === 'a' && node.props.href?.startsWith('/station/')) links.push(node.props.href);
        if (node.props.className === 'station-directory-section container mb-5') directory = node;
    });
    assert.equal(tree.props.className, 'enterprise-homepage');
    assert.equal(directory != null, true);
    assert.deepEqual(links, ['/station/tram.ha.noi.bac', '/station/station.two']);
});

test('enterprise homepage omits the station directory when no stations are visible', () => {
    const tree = loadHomepage().render({devices: [], networkSummary: {total_stations: 0}});
    let directory = false;
    walk(tree, node => { if (String(node.props.className || '').includes('station-directory-section')) directory = true; });
    assert.equal(directory, false);
});

test('particle background draws its local network and cleans up listeners when motion is enabled', () => {
    const app = loadHomepage({motion: true});
    const calls = {clear: 0, arcs: 0, lines: 0, strokes: 0};
    const ctx = {
        clearRect() { calls.clear++; }, beginPath() {}, arc() { calls.arcs++; }, fill() {},
        moveTo() {}, lineTo() { calls.lines++; }, stroke() { calls.strokes++; },
    };
    const canvas = {
        width: 0, height: 0, offsetWidth: 100, offsetHeight: 80,
        getContext: () => ctx,
        getBoundingClientRect: () => ({left: 0, top: 0}),
    };
    const element = app.api.ParticleField();
    element.props.ref.current = canvas;
    const cleanup = app.effects.at(-1)();

    const resize = app.listeners.find(args => args[0] === 'resize')[1];
    resize();
    const mouseMove = app.listeners.find(args => args[0] === 'mousemove')[1];
    mouseMove({clientX: 99, clientY: 79});
    const observer = app.observers.at(-1);
    observer.callback([{isIntersecting: true}]);
    const [id, frame] = [...app.frames.entries()].at(-1);
    app.frames.delete(id);
    frame(200);
    app.document.visibilityState = 'hidden';
    app.documentListeners.find(args => args[0] === 'visibilitychange')[1]();
    app.document.visibilityState = 'visible';
    app.documentListeners.find(args => args[0] === 'visibilitychange')[1]();
    app.bodyListeners.find(args => args[0] === 'mouseleave')[1]();

    assert.ok(calls.clear > 0);
    assert.ok(calls.arcs > 0);
    assert.ok(calls.lines > 0);
    assert.ok(calls.strokes > 0);
    cleanup();
    assert.equal(observer.disconnected, true);
    assert.ok(app.canceledFrames.length > 0);
});
