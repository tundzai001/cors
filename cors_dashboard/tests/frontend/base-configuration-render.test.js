const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const test = require('node:test');
const esbuild = require('esbuild');

const sourcePath = path.resolve(__dirname, '../../src/js/forms/base-configuration.js');
const bundlePath = path.join(path.dirname(sourcePath), `.base-configuration-test-${process.pid}.mjs`);
let loadCount = 0;
const output = esbuild.buildSync({
    entryPoints: [sourcePath], outfile: bundlePath,
    bundle: true, write: false,
    loader: {'.js': 'jsx'}, format: 'iife', jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment', sourcemap: 'inline', sourcesContent: true,
}).outputFiles[0];

function renderTree(node) {
    if (Array.isArray(node)) return node.map(renderTree);
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, 'type')) return node;
    if (typeof node.type === 'function') return renderTree(node.type(node.props));
    return {...node, children: node.children.map(renderTree)};
}

async function loadForm(initialMethod = 'AUTO_CORS') {
    fs.writeFileSync(bundlePath, output.text);
    const React = {
        Fragment: Symbol('Fragment'),
        memo: component => component,
        createElement: (type, props, ...children) => {
            const flatChildren = children.flat(Infinity);
            const normalizedProps = {...(props || {})};
            if (flatChildren.length) {
                normalizedProps.children = flatChildren.length === 1 ? flatChildren[0] : flatChildren;
            }
            return {type, props: normalizedProps, children: flatChildren};
        },
        useState: initial => {
            const value = typeof initial === 'function' ? initial() : initial;
            return [value === 'AUTO_CORS' ? initialMethod : value, () => {}];
        },
        useRef: initial => ({current: initial}),
        useMemo: factory => factory(),
        useCallback: callback => callback,
        useEffect() {},
    };
    const window = {
        CorsDashboardShared: {
            getLockedServers: () => [], isDeviceLockApplied: () => false,
            getDeviceStatus: device => device.status, isDeviceStaleOffline: () => false,
        },
    };
    Object.assign(globalThis, {React, window});
    try {
        await import(`${pathToFileURL(bundlePath).href}?render=${++loadCount}`);
    } finally {
        fs.rmSync(bundlePath, {force: true});
    }
    return {BaseConfigForm: window.BaseConfigForm, React};
}

test('base configuration form renders supported receiver choices without crashing', async () => {
    const {BaseConfigForm} = await loadForm();
    const device = {
        serial: 'TEST-BASE', detected_chip_type: 'Ublox', status: 'online',
        base_config: {base_setup_method: 'FIXED_LLA', coords: {lat: 20, lon: 106, alt: 10}},
        service_config: {}, system_info: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}, onReadBaseStatus: async () => {}}));
    assert.ok(tree && typeof tree === 'object');
    assert.equal(tree.type, 'form');
    assert.match(JSON.stringify(tree), /Fixed/);
    assert.match(JSON.stringify(tree), /Survey-In/);
});

test('fixed base form renders the VN-2000 projection controls', async () => {
    const {BaseConfigForm} = await loadForm('FIXED_LLA');
    const device = {
        serial: 'TEST-PROJECTION', detected_chip_type: 'Ublox', status: 'online',
        base_config: {
            base_setup_method: 'FIXED_LLA', coords: {lat: 20, lon: 106, alt: 10},
            conversion_report: {
                transform_applied: true,
                projected_coord: {north: 2300000, east: 580000, h: 10},
                central_meridian_deg: 105, k0: 0.9999,
            },
        },
        service_config: {}, system_info: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}, onReadBaseStatus: async () => {}}));
    const rendered = JSON.stringify(tree);
    assert.match(rendered, /Northing/);
    assert.match(rendered, /Easting/);
});
