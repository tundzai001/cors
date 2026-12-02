const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const test = require('node:test');
const esbuild = require('esbuild');

const sourcePath = path.resolve(__dirname, '../../src/js/forms/service-configuration.js');
const bundlePath = path.join(path.dirname(sourcePath), `.service-configuration-test-${process.pid}.mjs`);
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

function findAll(node, predicate, result = []) {
    if (Array.isArray(node)) {
        for (const child of node) findAll(child, predicate, result);
    } else if (node && typeof node === 'object') {
        if (predicate(node)) result.push(node);
        findAll(node.children, predicate, result);
    }
    return result;
}

function textContent(node) {
    if (Array.isArray(node)) return node.map(textContent).join(' ');
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    return node && typeof node === 'object' ? textContent(node.children) : '';
}

function createDevice(overrides = {}) {
    return {
        serial: 'TEST-SERVICE', status: 'online', version: '1.0.0', is_synced: true,
        service_config: {
            server1_enabled: true, server1_stream_on_demand: true, server1_stream_active: false,
            serverhost1: 'caster.example', port1: 2101, username1: 'source', password1: 'stored-secret',
            server2_enabled: false, server2_stream_on_demand: true, server2_stream_active: false,
            serverhost2: 'backup.example', port2: 2101, username2: 'source', password2: 'second-secret',
            rtcm_enabled: false, rtcmpassword1: 'rtcm-secret', command_pass: 'command-secret',
        },
        system_info: {},
        ...overrides,
    };
}

async function loadForm() {
    const hooks = [];
    let hookIndex = 0;
    let pendingEffects = [];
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
            const index = hookIndex++;
            const hook = hooks[index] ||= {kind: 'state', value: typeof initial === 'function' ? initial() : initial};
            return [hook.value, next => {
                hook.value = typeof next === 'function' ? next(hook.value) : next;
            }];
        },
        useRef: initial => {
            const index = hookIndex++;
            const hook = hooks[index] ||= {kind: 'ref', value: {current: initial}};
            return hook.value;
        },
        useEffect: (effect, dependencies) => {
            const index = hookIndex++;
            const hook = hooks[index] ||= {kind: 'effect'};
            const changed = !hook.dependencies || dependencies.some((value, item) => !Object.is(value, hook.dependencies[item]));
            if (changed) pendingEffects.push(() => {
                effect();
                hook.dependencies = dependencies;
            });
        },
    };
    const window = {
        CorsDashboardShared: {
            getLockedServers: device => device.server_config_lock?.locked_servers || [],
            isDeviceLockApplied: () => false,
            getServerTelemetry: () => ({connected: false, hasConnection: false, hasBps: false, sleep: false, bps: 0}),
            getOfflineInfo: () => null,
            removeServiceServers: (config, removed) => Object.fromEntries(Object.entries(config).filter(([key]) =>
                !removed.some(id => key.endsWith(String(id)) && /^(server\d+_|serverhost|port|username|password|mountpoint|ntrip_version)/.test(key)))),
        },
        CorsUI: {confirmAction: async () => true},
    };
    Object.assign(globalThis, {React, window});
    fs.writeFileSync(bundlePath, output.text);
    try {
        await import(`${pathToFileURL(bundlePath).href}?render=${++loadCount}`);
    } finally {
        fs.rmSync(bundlePath, {force: true});
    }
    const ServiceConfigForm = window.ServiceConfigForm;
    return {
        render: props => {
            let tree;
            for (let pass = 0; pass < 3; pass++) {
                hookIndex = 0;
                pendingEffects = [];
                tree = ServiceConfigForm(props);
                const effects = pendingEffects;
                pendingEffects = [];
                if (!effects.length) break;
                for (const effect of effects) effect();
            }
            return renderTree(tree);
        },
    };
}

test('service configuration keeps saved credentials masked until explicitly revealed', async () => {
    const form = await loadForm();
    const props = {
        device: createDevice(), currentUser: {role: 'admin'}, disabled: false,
        onConfigureService: async () => ({delivered: true}),
    };
    const tree = form.render(props);
    const password = findAll(tree, node => node.type === 'input' && node.props.name === 'password1')[0];
    assert.equal(password.props.type, 'password');
    assert.equal(password.props.value, 'stored-secret');

    const reveal = findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Hiện mật khẩu Caster 1')[0];
    reveal.props.onClick();
    const revealedTree = form.render(props);
    const revealedPassword = findAll(revealedTree, node => node.type === 'input' && node.props.name === 'password1')[0];
    assert.equal(revealedPassword.props.type, 'text');
    assert.equal(revealedPassword.props.value, 'stored-secret');
});

test('read-only users do not receive saved service credentials', async () => {
    const form = await loadForm();
    const tree = form.render({
        device: createDevice(), currentUser: {role: 'viewer'}, disabled: true,
        onConfigureService: async () => ({delivered: true}),
    });
    const password = findAll(tree, node => node.type === 'input' && node.props.name === 'password1')[0];
    assert.equal(password.props.value, '');
    assert.equal(password.props.type, 'password');
    const credentialInputs = findAll(tree, node => node.type === 'input' && /password|pass/.test(node.props.name || ''));
    assert.ok(credentialInputs.every(input => !input.props.value));
    assert.doesNotMatch(textContent(tree), /stored-secret|second-secret|rtcm-secret|command-secret/);
    assert.match(textContent(tree), /Chế độ xem: Không thể chỉnh sửa cấu hình dịch vụ/);
    assert.equal(findAll(tree, node => node.type === 'button' && node.props.type === 'submit').length, 0);
});

test('LTE service configuration renders the separate command source and LTE guidance', async () => {
    const form = await loadForm();
    const tree = form.render({
        device: createDevice({is_lte: true}), currentUser: {role: 'admin'}, disabled: false,
        onConfigureService: async () => ({delivered: true}),
    });
    const rendered = JSON.stringify(tree);
    assert.match(rendered, /LTE Command SOURCE/);
    assert.match(rendered, /Mục LTE/);
    assert.match(rendered, /Python bridge forward RTCM nhận từ MQTT/);
    assert.match(rendered, /không áp dụng cho LTE/);
});
