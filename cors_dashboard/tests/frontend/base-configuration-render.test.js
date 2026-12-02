const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const test = require('node:test');
const esbuild = require('esbuild');

const sourcePath = path.resolve(__dirname, '../../src/js/forms/base-configuration.js');
const bundlePath = path.join(path.dirname(sourcePath), `.base-configuration-test-${process.pid}.mjs`);
const output = esbuild.buildSync({
    entryPoints: [sourcePath], outfile: bundlePath,
    bundle: true, write: false,
    loader: {'.js': 'jsx'}, format: 'iife', jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment', sourcemap: 'inline', sourcesContent: true,
}).outputFiles[0];

async function loadForm() {
    fs.writeFileSync(bundlePath, output.text);
    const React = {
        Fragment: Symbol('Fragment'),
        memo: component => component,
        createElement: (type, props, ...children) => ({type, props: props || {}, children: children.flat(Infinity)}),
        useState: initial => [initial, () => {}],
        useRef: initial => ({current: initial}),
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
        await import(pathToFileURL(bundlePath).href);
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
    const tree = BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}, onReadBaseStatus: async () => {}});
    assert.ok(tree && typeof tree === 'object');
    assert.equal(tree.type, 'form');
    assert.match(JSON.stringify(tree), /Fixed/);
    assert.match(JSON.stringify(tree), /Survey-In/);
});
