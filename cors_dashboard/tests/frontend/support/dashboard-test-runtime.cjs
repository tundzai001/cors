'use strict';
const {installBrowserGlobals} = require('./browser-globals.cjs');

function createReactFixture() {
    return {
        Component: class Component {
            constructor(props) { this.props = props; }
        },
        memo: component => component,
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect() { /* Effects are driven explicitly by these tests. */ },
        useLayoutEffect() { /* No layout engine in this fixture. */ },
        useRef: value => ({current: value}),
        useMemo: fn => fn(),
        createElement: (type, props, ...children) => ({type, props: props || {}, children}),
    };
}

function loadDashboard({window = {}, document = {}, ...bindings} = {}) {
    const browserWindow = {addEventListener() {}, dispatchEvent() {}, ...window};
    const dom = {readyState: 'loading', addEventListener() {}, getElementById: () => null, ...document};
    const restore = installBrowserGlobals({
        window: browserWindow, document: dom, React: createReactFixture(),
        setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, requestAnimationFrame: () => 1, ...bindings,
    });
    const entry = require.resolve('../../../src/js/main.js');
    try {
        delete require.cache[entry];
        const dashboard = require('../../../src/js/main.js');
        return {window: browserWindow, document: dom, dashboard, restore};
    } catch (error) {
        restore();
        throw error;
    }
}

module.exports = {loadDashboard};
