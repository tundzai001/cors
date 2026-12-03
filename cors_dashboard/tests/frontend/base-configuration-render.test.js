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

async function loadForm(initialMethod = 'AUTO_CORS', windowOverrides = {}, stateOverrides = {}) {
    fs.writeFileSync(bundlePath, output.text);
    const stateInitialValues = [];
    const stateWrites = [];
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
            const index = stateInitialValues.length;
            stateInitialValues.push(initial);
            const value = typeof initial === 'function' ? initial() : initial;
            const overridden = Array.isArray(stateOverrides)
                ? (Object.hasOwn(stateOverrides, index) ? stateOverrides[index] : value)
                : (Object.hasOwn(stateOverrides, value) ? stateOverrides[value] : value);
            return [overridden === 'AUTO_CORS' ? initialMethod : overridden,
                next => stateWrites.push({index, next})];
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
        ...windowOverrides,
    };
    Object.assign(globalThis, {React, window});
    try {
        await import(`${pathToFileURL(bundlePath).href}?render=${++loadCount}`);
    } finally {
        fs.rmSync(bundlePath, {force: true});
    }
    return {BaseConfigForm: window.BaseConfigForm, React, stateInitialValues, stateWrites};
}

function findElement(node, predicate) {
    if (Array.isArray(node)) {
        for (const child of node) {
            const found = findElement(child, predicate);
            if (found) return found;
        }
    } else if (node && typeof node === 'object') {
        if (predicate(node)) return node;
        return findElement(node.children, predicate);
    }
    return null;
}

function collectText(node) {
    if (Array.isArray(node)) return node.map(collectText).join('');
    if (node === null || node === undefined || node === false) return '';
    if (typeof node === 'object') return collectText(node.children);
    return String(node);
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

test('receiver status renders startup, readback, coordinate comparison, and Survey-In details', async () => {
    const coordinates = {lat: 20.1, lon: 106.2, alt: 31.5, heightMsl: 24.0, undulation: 7.5, source: 'UM'};
    const {BaseConfigForm} = await loadForm('FIXED_LLA', {
        CorsReceiverCoordinates: {
            fromReceiver: (_position, instant) => instant ? null : coordinates,
            compareFixed: () => ({matches: false, horizontalMeters: 1.2345, heightMeters: 0.3456}),
        },
    });
    const device = {
        serial: 'TEST-READBACK', detected_chip_type: 'Unicorecomm', status: 'online', timestamp: 1_700_000_000,
        base_config: {base_setup_method: 'FIXED_LLA', coords: {lat: 20, lon: 106, alt: 30}},
        system_info: {
            base_startup: {state: 'pending'},
            receiver_base_readback: {
                state: 'ok', age_seconds: 2, revision: 4, mode_kind: 'rover', mode_raw: 'MODE ROVER',
                bestpos: {state: 'ok', latitude: 20.1, longitude: 106.2, height_msl: 24.0, position_type: 'FIXEDPOS'},
            },
            survey_in_status: {
                state: 'base_ready', source: 'BESTNAV', readback_age_seconds: 2,
                elapsed_since_ack_seconds: 120, target_seconds: 180, satellites: 20, hdop: 0.8,
            },
        },
        service_config: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}, onReadBaseStatus: async () => {}}));
    const rendered = JSON.stringify(tree);
    assert.match(rendered, /自動設置 Base|tự thiết lập Base/i);
    assert.match(rendered, /MODE ROVER/);
    assert.match(rendered, /LỆCH MODE/);
    assert.match(rendered, /Tọa độ Base đang giữ/);
    assert.match(rendered, /Theo dõi Survey-In/);
    assert.match(rendered, /BESTNAV: FIXEDPOS/);
});

test('receiver status handles offline error and readback refresh outcomes', async () => {
    const errors = [];
    const timers = [];
    const {BaseConfigForm} = await loadForm('SURVEY_IN', {
        CorsReceiverCoordinates: {
            fromReceiver: (_position, instant) => instant
                ? {lat: 20.2, lon: 106.3, alt: 33, heightMsl: 25, undulation: 8, source: 'UM'} : null,
        },
        setTimeout: callback => (timers.push(callback), timers.length),
        clearTimeout() {},
        showError: message => errors.push(message),
    });
    const device = {
        serial: 'TEST-OFFLINE-READBACK', detected_chip_type: 'Unicorecomm', status: 'offline', timestamp: 1_700_000_000,
        base_config: {base_setup_method: 'SURVEY_IN'},
        system_info: {
            base_startup: {state: 'error', error: 'not acknowledged'},
            receiver_base_readback: {state: 'ok', age_seconds: 90, revision: 2, mode_kind: 'base', mode_raw: 'MODE BASE', bestpos: {}},
            survey_in_status: {state: 'awaiting_gga', source: 'GGA', satellites: 9, hdop: 1.2, gga_age_seconds: 2},
        },
        service_config: {},
    };
    const readbackCalls = [];
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onReadBaseStatus: async serial => readbackCalls.push(serial)}));
    const rendered = JSON.stringify(tree);
    assert.match(rendered, /Thiết bị offline/);
    assert.match(rendered, /tọa độ ước tính đang hội tụ/i);
    assert.match(rendered, /MODE BASE/);
    assert.match(rendered, /Thiết bị offline; cần kết nối lại/);

    const refresh = findElement(tree, item => item.type === 'button'
        && item.props['aria-label'] === 'Đọc lại mode và tọa độ hiện tại từ receiver');
    assert.ok(refresh);
    assert.equal(refresh.props.disabled, false);
    await refresh.props.onClick();
    assert.deepEqual(readbackCalls, [device.serial]);
    assert.equal(timers.length, 1);

    const failedTree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onReadBaseStatus: async () => { throw new Error('timeout'); }}));
    const failedRefresh = findElement(failedTree, item => item.type === 'button'
        && item.props['aria-label'] === 'Đọc lại mode và tọa độ hiện tại từ receiver');
    await failedRefresh.props.onClick();
    assert.match(errors[0], /UM: timeout/);
});

test('Auto Base monitor reports progress, receiver freshness, and confirmation before stop', async () => {
    const confirmations = [];
    const {BaseConfigForm} = await loadForm('FIXED_LLA', {
        CorsUI: {confirmAction: async options => (confirmations.push(options), false)},
    });
    const device = {
        serial: 'TEST-AUTO-MONITOR', detected_chip_type: 'Ublox', status: 'auto_setup_averaging',
        base_config: {base_setup_method: 'AUTO_CORS'},
        auto_base_progress: {
            phase: 'averaging', samples_collected: 8, samples_target: 10, gga_age_seconds: 2,
            gga_fix_status: 'RTK_FIXED', last_raw_gga: '$GPGGA,TEST', rtcm_bytes: 2048, rtcm_pkts: 12,
            fixed_streak: 4, fixed_streak_required: 5, current_coord: {lat: 20.123456789, lon: 106.2},
        },
        system_info: {}, service_config: {},
    };
    const stopCalls = [];
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async serial => stopCalls.push(serial)}));
    const rendered = collectText(tree);
    assert.match(rendered, /RTK FIXED/);
    assert.match(rendered, /GGA: 2s/);
    assert.match(rendered, /80%/);
    assert.match(rendered, /\$GPGGA,TEST/);
    assert.match(rendered, /2\.0 KB/);
    assert.match(rendered, /20\.123456789/);

    const stop = findElement(tree, item => item.type === 'button' && JSON.stringify(item).includes('Dừng Auto Base'));
    assert.ok(stop);
    await stop.props.onClick();
    assert.equal(confirmations.length, 1);
    assert.equal(stopCalls.length, 0);
});

test('Auto Base stop calls the station action only after confirmation', async () => {
    const stopped = [];
    const {BaseConfigForm} = await loadForm('AUTO_CORS', {
        CorsUI: {confirmAction: async () => true},
    });
    const device = {
        serial: 'TEST-AUTO-STOP', detected_chip_type: 'Ublox', status: 'auto_setup_averaging',
        base_config: {base_setup_method: 'AUTO_CORS'},
        auto_base_progress: {phase: 'averaging'}, system_info: {}, service_config: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async serial => stopped.push(serial)}));
    const stop = findElement(tree, item => item.type === 'button'
        && collectText(item).includes('Dừng Auto Base'));
    assert.ok(stop);
    await stop.props.onClick();
    assert.deepEqual(stopped, [device.serial]);
});

test('approved Auto Base review renders transform provenance and submits reviewed coordinates', async () => {
    const {BaseConfigForm} = await loadForm('AUTO_CORS');
    const device = {
        serial: 'TEST-AUTO-REVIEW', detected_chip_type: 'Ublox', status: 'online',
        base_config: {base_setup_method: 'AUTO_CORS'},
        auto_base_progress: {
            phase: 'ready_for_review', fixed_samples_only: true, samples_collected: 60,
            averaged_coord: {lat: 20.123456789, lon: 106.123456789, alt: 12.3456},
            conversion_report: {
                transform_applied: true,
                input_coord: {lat: 20.1, lon: 106.1, alt: 12},
                calculated_coord: {lat: 20.123456789, lon: 106.123456789, alt: 12.3456},
                projected_coord: {north: 2300000, east: 580000, h: 12.3456},
                central_meridian_deg: 105, k0: 0.9999,
                source: {station_name: 'Base test', mountpoint: 'BASE.MP', distance_m: 2500},
                location: {province_name: 'Tỉnh test', state: 'projection_selection_required'},
                parameter_source: 'rtcm1021', residual_source: 'rtcm1023', projection_source: 'manual',
                parameters: {dx: 1}, received_messages: {'1021': 1, '1025': 1},
            },
        },
        system_info: {auto_base_review_supported: true, auto_base_nearest_supported: true},
        service_config: {},
    };
    const submitted = [];
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async (...args) => submitted.push(args), onStopAutoBase: async () => {}}));
    const rendered = collectText(tree);
    assert.match(rendered, /Kết quả Auto Base/);
    assert.match(rendered, /Base test \/ BASE\.MP/);
    assert.match(rendered, /Tỉnh test/);
    assert.match(rendered, /RTCM 1021/);
    assert.match(rendered, /RTCM 1025/);
    assert.match(rendered, /LLH sau tính/);

    const approve = findElement(tree, item => item.type === 'button'
        && JSON.stringify(item).includes('Duyệt và áp dụng LLH vào Base'));
    assert.ok(approve);
    await approve.props.onClick({preventDefault() {}});
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0][0], device.serial);
    assert.equal(submitted[0][1].params.base_setup_method, 'FIXED_LLA');
    assert.equal(submitted[0][1].params.coordinate_source, 'AUTO_CORS');
});

test('manual CORS fields keep credentials in password control and gate unsupported agents', async () => {
    const {BaseConfigForm} = await loadForm('AUTO_CORS', {}, {nearest: 'manual'});
    const device = {
        serial: 'TEST-MANUAL-CORS', detected_chip_type: 'Ublox', status: 'online',
        base_config: {}, system_info: {auto_base_review_supported: false, auto_base_nearest_supported: false},
        service_config: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}, onReadBaseStatus: async () => {}}));
    const rendered = collectText(tree);
    assert.match(rendered, /Cần cập nhật agent ESP32/);
    assert.match(rendered, /chưa hỗ trợ tự chuyển Rover/);
    assert.match(rendered, /IP \/ Host Base/);
    assert.match(rendered, /Username Base/);
    assert.match(rendered, /Password Base/);

    const password = findElement(tree, item => item.type === 'input' && item.props.type === 'password');
    assert.ok(password);
    assert.equal(password.props.autoComplete, 'current-password');
});

test('Survey-In fields show Ublox accuracy control and Unicore receiver guidance', async () => {
    const {BaseConfigForm} = await loadForm('SURVEY_IN');
    const base = {
        serial: 'TEST-SURVEY', status: 'online', base_config: {base_setup_method: 'SURVEY_IN'},
        system_info: {}, service_config: {},
    };
    const ublox = collectText(renderTree(BaseConfigForm({
        device: {...base, detected_chip_type: 'Ublox'}, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}, onReadBaseStatus: async () => {},
    })));
    assert.match(ublox, /Giới hạn sai số/);

    const unicore = collectText(renderTree(BaseConfigForm({
        device: {...base, detected_chip_type: 'Unicorecomm'}, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}, onReadBaseStatus: async () => {},
    })));
    assert.match(unicore, /UM tự lấy trung bình theo thời gian/);
});

test('Auto CORS mountpoint lookup filters results and reports an upstream error safely', async () => {
    const stateOverrides = [];
    stateOverrides[11] = 'caster.example';
    stateOverrides[12] = 'manual';
    stateOverrides[15] = '2101';
    stateOverrides[16] = 'fixture-user';
    stateOverrides[17] = 'fixture-password';
    const requests = [];
    const successMessages = [];
    const {BaseConfigForm, stateWrites} = await loadForm('AUTO_CORS', {
        ApiRoutes: {devices: {corsMountpoints: serial => `/api/devices/${serial}/mountpoints`}},
        apiFetch: async (url, options) => {
            requests.push({url, options});
            return {ok: true, json: async () => ({sources: [
                {mountpoint: 'BASE.A'}, null, {mountpoint: '  '}, {mountpoint: 'BASE.B'},
            ]})};
        },
        showSuccess: message => successMessages.push(message),
    }, stateOverrides);
    const device = {
        serial: 'TEST-MOUNTPOINT-LOOKUP', detected_chip_type: 'Ublox', status: 'online',
        base_config: {}, system_info: {}, service_config: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}}));
    const load = findElement(tree, item => item.type === 'button'
        && collectText(item).includes('Lấy danh sách Mountpoint'));
    assert.ok(load);
    await load.props.onClick();

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, `/api/devices/${device.serial}/mountpoints`);
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        host: 'caster.example', port: 2101, username: 'fixture-user', password: 'fixture-password',
    });
    assert.ok(stateWrites.some(write => write.index === 18
        && JSON.stringify(write.next) === JSON.stringify([{mountpoint: 'BASE.A'}, {mountpoint: 'BASE.B'}])));
    assert.ok(successMessages.some(message => message.includes('2 mountpoint')));

    const failed = await loadForm('AUTO_CORS', {
        ApiRoutes: {devices: {corsMountpoints: () => '/mountpoints'}},
        apiFetch: async () => ({ok: false, json: async () => ({detail: 'upstream denied'})}),
    }, stateOverrides);
    const failedTree = renderTree(failed.BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}}));
    const failedLoad = findElement(failedTree, item => item.type === 'button'
        && collectText(item).includes('Lấy danh sách Mountpoint'));
    await failedLoad.props.onClick();
    assert.ok(failed.stateWrites.some(write => write.index === 21 && write.next === 'upstream denied'));
    assert.ok(failed.stateWrites.some(write => write.index === 20 && write.next === false));
});

test('Fixed coordinate paste intercepts structured coordinates and preserves ordinary paste', async () => {
    let parseCount = 0;
    const {BaseConfigForm, stateWrites} = await loadForm('FIXED_LLA', {
        CorsCoordinateClipboard: {
            parse: () => {
                parseCount += 1;
                if (parseCount === 1) return {lat: 20.123456789, lon: 106.234567891, alt: 12.5};
                if (parseCount === 2) throw new Error('invalid clipboard');
                return null;
            },
        },
    });
    const device = {
        serial: 'TEST-COORDINATE-PASTE', detected_chip_type: 'Ublox', status: 'online',
        base_config: {}, system_info: {}, service_config: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}}));
    const latitude = findElement(tree, item => item.type === 'input'
        && item.props.id === `base-latitude-${device.serial}`);
    assert.ok(latitude);

    const prevented = [];
    const event = () => ({clipboardData: {getData: () => 'coordinates'}, preventDefault: () => prevented.push(true)});
    latitude.props.onPaste(event());
    assert.deepEqual(prevented, [true]);
    assert.ok(stateWrites.some(write => write.index === 5));
    assert.ok(stateWrites.some(write => write.index === 6));
    assert.ok(stateWrites.some(write => write.index === 7));

    latitude.props.onPaste(event());
    latitude.props.onPaste(event());
    assert.deepEqual(prevented, [true, true]);
    assert.ok(stateWrites.some(write => write.index === 8 && write.next.error === true));
});

test('receiver coordinates can fill Fixed LLA and clipboard failure stays recoverable', async () => {
    const coordinates = {lat: 20.1, lon: 106.2, alt: 31.5, heightMsl: 24, undulation: 7.5, source: 'UM'};
    const frames = [];
    const {BaseConfigForm, stateWrites} = await loadForm('FIXED_LLA', {
        CorsReceiverCoordinates: {
            fromReceiver: () => coordinates,
            compareFixed: () => ({matches: true}),
            encode: value => JSON.stringify(value),
        },
        requestAnimationFrame: callback => callback(),
    });
    const device = {
        serial: 'TEST-RECEIVER-COORDS', detected_chip_type: 'Unicorecomm', status: 'online',
        timestamp: 1_700_000_000,
        base_config: {base_setup_method: 'FIXED_LLA', coords: {lat: 20.1, lon: 106.2, alt: 31.5}},
        system_info: {receiver_base_readback: {
            state: 'ok', age_seconds: 2, revision: 1, mode_kind: 'base',
            bestpos: {state: 'ok', latitude: 20.1, longitude: 106.2, height_msl: 24},
        }},
        service_config: {},
    };
    const tree = renderTree(BaseConfigForm({device, currentUser: {role: 'admin'}, disabled: false,
        onConfigureChip: async () => {}, onStopAutoBase: async () => {}}));
    const fill = findElement(tree, item => item.type === 'button'
        && collectText(item).includes('Điền vào Fixed LLA'));
    const copy = findElement(tree, item => item.type === 'button'
        && collectText(item).includes('Sao chép tọa độ'));
    assert.ok(fill);
    assert.ok(copy);

    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        getElementById: id => ({focus: () => frames.push(id)}),
    }});
    try {
        await fill.props.onClick();
    } finally {
        if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
        else delete globalThis.document;
    }
    assert.ok(stateWrites.some(write => write.index === 1 && write.next === 'FIXED_LLA'));
    assert.ok(stateWrites.some(write => write.index === 5 && write.next === '20.1000000000'));
    assert.deepEqual(frames, [`base-latitude-${device.serial}`]);

    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const previousDebug = console.debug;
    Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {
        clipboard: {writeText: async () => { throw new Error('clipboard disabled'); }},
    }});
    console.debug = () => {};
    try {
        await copy.props.onClick();
    } finally {
        console.debug = previousDebug;
        if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
        else delete globalThis.navigator;
    }
    assert.ok(stateWrites.some(write => write.index === 32 && write.next === ''));
    assert.ok(stateWrites.some(write => write.index === 32 && write.next.includes('Không sao chép')));
});
