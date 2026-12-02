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

async function loadForm(sharedOverrides = {}) {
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
            isDeviceLockApplied: device => !!device.lock_applied,
            getServerTelemetry: () => ({connected: false, hasConnection: false, hasBps: false, sleep: false, bps: 0}),
            getOfflineInfo: () => null,
            removeServiceServers: (config, removed) => Object.fromEntries(Object.entries(config).filter(([key]) => {
                const match = /^server(\d+)_\w+$|^(?:ntrip_version|username|serverhost|port|mountpoint|password)(\d+)$/.exec(key);
                return !match || !removed.includes(Number(match[1] || match[2]));
            })),
            ...sharedOverrides,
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

test('caster error and no-data states explain missing RTCM telemetry', async () => {
    const disconnected = {connected: false, hasConnection: true, hasBps: true, sleep: false, bps: 0};
    const errorForm = await loadForm({getServerTelemetry: () => disconnected});
    const errorTree = errorForm.render({
        device: createDevice({ntrip_status: {server1: {error: 'connection refused'}}}),
        currentUser: {role: 'admin'}, disabled: false, onConfigureService: async () => ({delivered: true}),
    });
    assert.match(textContent(errorTree), /Caster:\s*connection refused/);

    const noDataForm = await loadForm({
        getServerTelemetry: () => ({connected: true, hasConnection: true, hasBps: true, sleep: false, bps: 0}),
    });
    const noDataTree = noDataForm.render({
        device: createDevice({
            status: 'auto_setup_survey', auto_base_progress: {phase: 'survey'},
            ntrip_stats: {rtcm_input_bps: 0},
        }),
        currentUser: {role: 'admin'}, disabled: false, onConfigureService: async () => ({delivered: true}),
    });
    assert.match(textContent(noDataTree), /Đang chạy Auto Base \(survey\); chưa phát RTCM Base/);

    const sleepingForm = await loadForm({
        getServerTelemetry: () => ({
            connected: false, hasConnection: false, hasBps: false,
            onDemand: true, active: false, bps: 0,
        }),
    });
    const sleepingTree = sleepingForm.render({
        device: createDevice(), currentUser: {role: 'admin'}, disabled: false,
        onConfigureService: async () => ({delivered: true}),
    });
    assert.match(textContent(sleepingTree), /Ngủ · chờ rover/);
});

test('service form adds and removes caster hosts and submits only edited settings', async () => {
    const form = await loadForm();
    const calls = [];
    let completeSave;
    const props = {
        device: createDevice(), currentUser: {role: 'admin'}, disabled: false,
        onConfigureService: async (...args) => {
            calls.push(args);
            return new Promise(resolve => { completeSave = resolve; });
        },
    };
    let tree = form.render(props);
    findAll(tree, node => node.type === 'button' && textContent(node.children).includes('Thêm NTRIP caster'))[0].props.onClick();
    tree = form.render(props);
    assert.ok(findAll(tree, node => node.type === 'input' && node.props.name === 'serverhost3').length);

    await findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Xoá Host 3')[0].props.onClick();
    tree = form.render(props);
    assert.equal(findAll(tree, node => node.type === 'input' && node.props.name === 'serverhost3').length, 0);

    findAll(tree, node => node.type === 'input' && node.props.name === 'serverhost1')[0].props.onChange({
        target: {name: 'serverhost1', value: 'new.caster.example', type: 'text', checked: false},
    });
    tree = form.render(props);
    const submit = tree.props.onSubmit({preventDefault() {}});
    tree = form.render(props);
    const pendingSave = findAll(tree, node => node.type === 'button' && node.props.type === 'submit')[0];
    assert.equal(pendingSave.props.disabled, true);
    assert.match(textContent(pendingSave.children), /Đang lưu/);
    completeSave({delivered: true});
    await submit;
    tree = form.render(props);
    assert.equal(findAll(tree, node => node.type === 'button' && node.props.type === 'submit')[0].props.disabled, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'TEST-SERVICE');
    assert.equal(calls[0][1].serverhost1, 'new.caster.example');
    assert.deepEqual(calls[0][1].removed_servers, [3]);
    assert.equal(Object.hasOwn(calls[0][1], 'password1'), false);
});

test('scoped host locks render the applied state and omit protected host fields on submit', async () => {
    const form = await loadForm();
    const calls = [];
    const device = createDevice({
        lock_applied: true,
        server_config_lock: {
            locked_servers: [2], serverhost2: 'backup.example', port2: 2101, server2_enabled: true,
        },
    });
    const props = {
        device, currentUser: {role: 'coordinator'}, disabled: false,
        onConfigureService: async (...args) => {
            calls.push(args);
            return {delivered: true};
        },
    };
    let tree = form.render(props);
    assert.match(textContent(tree), /Đã khoá · ngừng gửi/);
    assert.equal(findAll(tree, node => node.type === 'input' && node.props.name === 'serverhost2')[0].props.disabled, true);

    findAll(tree, node => node.type === 'input' && node.props.name === 'serverhost1')[0].props.onChange({
        target: {name: 'serverhost1', value: 'changed.example', type: 'text', checked: false},
    });
    tree = form.render(props);
    await tree.props.onSubmit({preventDefault() {}});
    const payload = calls[0][1];
    assert.equal(payload.serverhost1, 'changed.example');
    assert.equal(Object.hasOwn(payload, 'serverhost2'), false);
    assert.equal(Object.hasOwn(payload, 'username2'), false);
    assert.equal(Object.hasOwn(payload, 'password2'), false);

    const adminForm = await loadForm();
    const adminTree = adminForm.render({...props, currentUser: {role: 'admin'}});
    assert.match(textContent(adminTree), /Admin quản lý khoá server/);
});
