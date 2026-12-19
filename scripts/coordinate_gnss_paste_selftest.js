// Run after building: node scripts/coordinate_gnss_paste_selftest.js
const assert = require('node:assert/strict');
const { installBrowserGlobals } = require('../cors_dashboard/tests/frontend/support/browser-globals.cjs');
const slots = [], effects = [], sent = [], copied = [];
let index = 0, changed = false, tree, disabled = false;
const React = {
    memo: component => component,
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
        const slot = index++;
        if (!(slot in slots)) slots[slot] = initial;
        return [slots[slot], value => {
            const next = typeof value === 'function' ? value(slots[slot]) : value;
            if (next !== slots[slot]) { slots[slot] = next; changed = true; }
        }];
    },
    useRef(initial) {
        const slot = index++;
        if (!(slot in slots)) slots[slot] = { current: initial };
        return slots[slot];
    },
    useEffect(effect, dependencies) {
        const slot = index++;
        if (!slots[slot] || dependencies.some((value, i) => value !== slots[slot][i])) {
            slots[slot] = dependencies; effects.push(effect);
        }
    },
};
const context = { React, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    navigator: { clipboard: { writeText: async text => copied.push(text) } },
    document: { getElementById: () => ({ focus() {} }) },
    window: { requestAnimationFrame: callback => callback(), showError(message) { throw new Error(message); } } };
process.once('exit', installBrowserGlobals(context));
require('../cors_dashboard/frontend/js/dist/coordinate-clipboard.min.js');
require('../cors_dashboard/frontend/js/dist/receiver-coordinates.min.js');
require('../cors_dashboard/frontend/js/dist/dashboard-shared.min.js');
require('../cors_dashboard/frontend/js/dist/dashboard-forms.min.js');
const clipboard = context.window.CorsCoordinateClipboard;
const device = { serial: 'PASTE_TEST', detected_chip_type: 'Ublox', base_config: {
    base_setup_method: 'FIXED_LLA', accuracy: 0.05, coords: { lat: '20', lon: '105', alt: '2' } } };
function render() {
    do {
        changed = false; index = 0;
        tree = context.window.BaseConfigForm({ device, disabled, currentUser: { role: 'admin' },
            onConfigureChip: async (_, payload) => sent.push(payload) });
        effects.splice(0).forEach(effect => effect());
    } while (changed);
}
function find(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (predicate(node)) return node;
    if (typeof node.type === 'function') {
        return find(node.type({ ...node.props, children: node.children }), predicate);
    }
    for (const child of node.children || []) { const match = find(child, predicate); if (match) return match; }
    return null;
}
const field = name => find(tree, node => node.props.id === `base-${name}-${device.serial}`);
const position = () => ['latitude', 'longitude', 'altitude'].map(name => field(name).props.value);
function paste(name, text) {
    let prevented = false;
    field(name).props.onPaste({ clipboardData: { getData: () => text }, preventDefault() { prevented = true; } });
    render(); return prevented;
}
(async () => {
    render();
    assert.equal(clipboard.parse('105.8542'), null);
    assert.equal(clipboard.parse('105.8542\t21.0285\t30'), null, 'Do not guess unnamed coordinate order');
    const text = clipboard.encode({ lat: 20.845, lon: 106.688, alt: 30 });
    for (const name of ['latitude', 'longitude', 'altitude']) {
        assert.equal(paste(name, text), true);
        assert.deepEqual(position(), ['20.845000000', '106.688000000', '30.0000']);
        assert.equal(sent.length, 0, 'Paste must not configure the device');
        assert.equal(field('accuracy').props.value, '0.05', 'Paste must preserve measurement accuracy');
    }
    await tree.props.onSubmit({ preventDefault() {} }); render();
    assert.deepEqual(structuredClone(sent[0].params.coords), { lat: '20.845000000', lon: '106.688000000', alt: '30.0000' });
    assert.equal(sent[0].params.accuracy, '0.05');
    assert.equal(sent[0].params.altitude_reference, 'ELLIPSOID');
    const precise = clipboard.encode({lat: '20,123456789099', lon: '106.987654321099', alt: '-30.123456789099'});
    assert.deepEqual(JSON.parse(precise).coords, {lat: '20.1234567890', lon: '106.9876543210', alt: '-30.1234567890'});
    paste('latitude', precise);
    await tree.props.onSubmit({ preventDefault() {} }); render();
    assert.deepEqual(structuredClone(sent.at(-1).params.coords), {lat: '20.123456789', lon: '106.987654321', alt: '-30.1234'},
        'Ublox receives exactly nine decimal LLA digits and four height digits without rounding');
    assert.deepEqual(position(), ['20.123456789', '106.987654321', '-30.1234']);
    for (const [name, value] of [['latitude', '20.999999999'], ['longitude', '106,123456789'], ['altitude', '-30.999999']]) {
        field(name).props.onChange({target:{value}}); render();
    }
    for (const name of ['latitude', 'longitude']) {
        const previous = field(name).props.value;
        field(name).props.onChange({target:{value:previous+'9'}}); render();
        assert.equal(field(name).props.value, previous, 'Ublox rejects the tenth decimal digit');
        field(name).props.onChange({target:{value:previous.replace('.', ',')+'9'}}); render();
        assert.equal(field(name).props.value, previous, 'Comma input uses the same nine-digit limit');
        assert(field(name).props['aria-describedby'].includes('base-ublox-precision-'));
    }
    assert(find(tree, node => node.props.id === 'base-ublox-precision-PASTE_TEST'));
    await tree.props.onSubmit({preventDefault(){}}); render();
    assert.deepEqual(structuredClone(sent.at(-1).params.coords), {lat:'20.999999999',lon:'106.123456789',alt:'-30.9999'});
    field('accuracy').props.onChange({target:{value:'0.0029'}}); render();
    await tree.props.onSubmit({preventDefault(){}}); render();
    assert.equal(sent.at(-1).params.accuracy, '0.0029', 'Accuracy is sent as decimal meters without unit conversion');
    assert.equal(field('accuracy').props.step, '0.0001');
    assert.equal(field('accuracy').props.min, '0.0001');
    field('accuracy').props.onChange({target:{value:'0.0001'}}); render();
    await tree.props.onSubmit({preventDefault(){}}); render();
    assert.equal(sent.at(-1).params.accuracy, '0.0001', 'u-center minimum is preserved in meters');
    const before = position();
    for (const patch of [{ crs: 'EPSG:9210' }, { height_type: 'orthometric' }, { version: 2 },
        { coords: { lat: 91, lon: 106, alt: 30 } }, { coords: { lat: 20, lon: 106 } },
        { coords: { lat: 20, lon: 106, alt: null } }, { coords: { lat: '', lon: 106, alt: 30 } }]) {
        assert.equal(paste('latitude', JSON.stringify({ ...JSON.parse(text), ...patch })), true);
        assert.deepEqual(position(), before, 'Invalid packets must not partially overwrite the form');
        assert(find(tree, node => node.props['aria-live'] === 'polite' && node.props.className?.includes('text-danger')));
    }
    assert.equal(paste('longitude', '107.25'), false, 'Normal single-field paste stays native');
    const zero = clipboard.encode({ lat: 0, lon: 0, alt: 0 });
    assert.equal(paste('altitude', zero), true);
    assert.deepEqual(position(), ['0.000000000', '0.000000000', '0.0000']);
    disabled = true; render();
    assert.equal(paste('latitude', text), false);
    assert.deepEqual(position(), ['0.000000000', '0.000000000', '0.0000']);
    assert(field('latitude').props.disabled);
    assert.throws(() => clipboard.encode({ lat: 20, lon: 106, alt: Number.NaN }));
    disabled = false;
    device.serial = 'UNICORE_LEGACY'; device.detected_chip_type = 'Unicorecomm'; render();
    assert(!find(tree, node => node.props.id === 'base-ublox-precision-UNICORE_LEGACY'));
    assert(find(tree, node => node.props.id === 'base-unicore-precision-UNICORE_LEGACY'));
    assert(field('latitude').props['aria-describedby'].includes('base-unicore-precision-'));
    field('latitude').props.onChange({target:{value:'20.1234567890'}}); render();
    assert.equal(field('latitude').props.value, '20.1234567890', 'Unicore still accepts ten digits');
    assert.equal(field('altitude-reference').props.value, 'LEGACY');
    await tree.props.onSubmit({ preventDefault() {} }); render();
    assert.equal(sent.at(-1).params.altitude_reference, 'LEGACY');
    const sentBeforePaste = sent.length;
    assert.equal(paste('altitude', text), true);
    assert.equal(sent.length, sentBeforePaste);
    assert.equal(field('altitude-reference').props.value, 'ELLIPSOID');
    await tree.props.onSubmit({ preventDefault() {} }); render();
    assert.equal(sent.at(-1).params.altitude_reference, 'ELLIPSOID');
    assert.equal(sent.at(-1).params.coords.alt, '30.0000000000');
    device.serial = 'UNICORE_NEW'; device.base_config = {base_setup_method: 'FIXED_LLA'}; render();
    assert.equal(field('altitude-reference').props.value, 'ELLIPSOID');

    const bestpos = { state: 'ok', position_type: 'FIXEDPOS', latitude: 21.08496722, longitude: 105.7866644,
        raw: '#BESTNAVA,97,GPS,FINE;SOL_COMPUTED,FIXEDPOS,21.08496721936,105.78666444748,12.3269,-28.2571,WGS84,0,0,0*12345678' };
    assert.equal(context.window.CorsReceiverCoordinates.fromUnicore({ ...bestpos,
        raw: bestpos.raw.replace('-28.2571', '0.0000') }).alt, '12.3269',
        'CONFIG UNDULATION 0 makes the reported height ellipsoidal; do not apply any default geoid');
    device.serial = 'UNICORE_SURVEY_RESULT'; device.status = 'online';
    device.base_config = { base_setup_method: 'SURVEY_IN' };
    device.system_info = { receiver_base_readback: { state: 'ok', revision: 1, age_seconds: 2,
        mode_kind: 'survey_in', mode_raw: 'MODE BASE TIME 120 0 0', bestpos }, survey_in_status: { state: 'base_ready' } };
    const receiverButton = label => find(tree, node => node.type === 'button' && node.children.includes(label));
    render();
    assert(receiverButton('Điền vào Fixed LLA'));
    const surveyOutput = find(tree, node => node.props.id === `gnss-output-mode-${device.serial}`);
    assert.equal(surveyOutput.props.disabled, false);
    surveyOutput.props.onChange({ target: { value: 'rtcm_only' } }); render();
    await tree.props.onSubmit({ preventDefault() {} }); render();
    assert.equal(sent.at(-1).params.gnss_options.output_mode, 'rtcm_only');
    const sentBeforeFill = sent.length;
    await receiverButton('Sao chép tọa độ').props.onClick(); render();
    assert.deepEqual(JSON.parse(copied.at(-1)).coords, { lat: '21.0849672193', lon: '105.7866644474', alt: '-15.9302000000' });
    receiverButton('Điền vào Fixed LLA').props.onClick(); render();
    assert.deepEqual(position(), ['21.0849672193', '105.7866644474', '-15.9302'], 'Use raw LLA precision and convert MSL + geoid to ellipsoid');
    assert.equal(field('altitude-reference').props.value, 'ELLIPSOID');
    assert.equal(sent.length, sentBeforeFill, 'Filling/copying must not send commands to UM');
    field('latitude').props.onChange({ target: { value: '21.0849670000' } }); render();
    await tree.props.onSubmit({ preventDefault() {} }); render();
    assert.equal(sent.at(-1).params.coords.lat, '21.0849670000', 'User can correct the survey coordinate before applying');
    assert.equal(sent.at(-1).params.coords.alt, '-15.9302');
    assert.equal(sent.at(-1).params.altitude_reference, 'ELLIPSOID');
    for (const patch of [{ position_type: 'SINGLE' }, { raw: bestpos.raw.replace('-28.2571', 'NaN') },
        { raw: bestpos.raw.replace('WGS84', 'OTHER') }, { raw: bestpos.raw.replace('21.08496721936', '91') }]) {
        assert.equal(context.window.CorsReceiverCoordinates.fromUnicore({ ...bestpos, ...patch }), null);
    }
    for (const status of ['stale', 'offline', 'disabled']) {
        device.system_info.receiver_base_readback.age_seconds = status === 'stale' ? 61 : 2;
        device.status = status === 'offline' ? 'offline' : 'online';
        disabled = status === 'disabled'; render();
        assert.equal(receiverButton('Điền vào Fixed LLA').props.disabled, true);
        const previous = position(); receiverButton('Điền vào Fixed LLA').props.onClick(); render();
        assert.deepEqual(position(), previous, 'Blocked receiver coordinates must not overwrite the form');
    }
    disabled = false;
    device.status = 'online';
    device.base_config = { base_setup_method: 'FIXED_LLA' };
    device.system_info.survey_in_status = { state: 'not_monitoring' };
    device.system_info.survey_in_result = { bestpos };
    render();
    assert(find(tree, node => node.type === 'summary' && node.children.includes('Kết quả Survey-In đã lưu')),
        'The saved survey result remains available after switching to Fixed LLA');
    const ubxPosition = { message: 'UBX', state: 'ok', position_type: 'FIXEDPOS', datum: 'WGS84',
        altitude_reference: 'ELLIPSOID', lat: '21.08498763643', lon: '105.78671418840', alt: '2.9193' };
    assert.equal(context.window.CorsReceiverCoordinates.fromReceiver(ubxPosition).alt, '2.9193');
    assert.equal(context.window.CorsReceiverCoordinates.fromReceiver({ ...ubxPosition, datum: 'UNKNOWN' }), null);
    assert.equal(context.window.CorsReceiverCoordinates.fromReceiver({ ...ubxPosition, state: 'unavailable' }), null);
    device.serial = 'UBLOX_BOOT'; device.detected_chip_type = 'Ublox';
    device.base_config = {}; device.system_info = { base_startup: { state: 'pending' } }; render();
    device.base_config = { base_setup_method: 'SURVEY_IN', survey_in_duration: 120, survey_in_accuracy: 5 };
    device.system_info = { base_startup: { state: 'survey_started' },
        survey_in_status: { state: 'base_ready', source: 'NAV-SVIN', elapsed_seconds: 120, observations: 95 },
        receiver_base_readback: { state: 'ok', chip: 'Ublox', revision: 1, age_seconds: 2,
            mode_kind: 'survey_in', mode_raw: 'Survey-In (NAV-SVIN)', bestpos: ubxPosition } };
    render();
    assert(find(tree, node => node.children.includes('Đang Survey-In 120 giây theo lựa chọn đã lưu. Cấu hình từ UI dùng thời lượng đã chọn.')));
    assert(find(tree, node => node.children.includes('u-blox đã xác nhận khảo sát hoàn tất (NAV-SVIN valid).')));
    assert(find(tree, node => node.type === 'select' && node.props.value === 'SURVEY_IN'),
        'A late boot configuration updates the form without switching devices');
    assert(receiverButton('Điền vào Fixed LLA'));
    const beforeBootFill = sent.length;
    receiverButton('Điền vào Fixed LLA').props.onClick(); render();
    assert.deepEqual(position(), ['21.084987636', '105.786714188', '2.9193']);
    assert.equal(sent.length, beforeBootFill);
    device.serial = 'UBLOX_SAVED_PRECISION'; device.status = 'online';
    device.base_config = {base_setup_method:'FIXED_LLA',coords:{lat:'21.0849876369',lon:'105.7867141889',alt:'2.9193'}};
    render();
    assert.deepEqual(position(), ['21.084987636', '105.786714188', '2.9193'], 'Saved u-blox coordinates load at nine digits');
    device.auto_base_progress = {phase:'ready_for_review',fixed_samples_only:true,
        averaged_coord:{lat:'21.0849876369',lon:'105.7867141889',alt:'2.9193'}};
    find(tree, node => node.type === 'select' && node.props.id === `base-method-${device.serial}`).props.onChange({target:{value:'AUTO_CORS'}});
    const beforeCandidate = sent.length;
    render();
    const approveCandidate = find(tree, node => node.type === 'button' && node.children.includes('Duyệt và áp dụng LLH vào Base (Fixed LLA)'));
    assert(approveCandidate && !approveCandidate.props.disabled);
    assert.equal(sent.length, beforeCandidate, 'Review does not write the receiver before approval');
    await approveCandidate.props.onClick({preventDefault() {}}); render();
    assert.equal(sent.length, beforeCandidate + 1, 'Only explicit approval configures the receiver');
    assert.deepEqual(structuredClone(sent.at(-1).params.coords),
        {lat:'21.084987636',lon:'105.786714188',alt:'2.9193'}, 'Approved Auto Base coordinates use nine decimal degrees');
    device.status = 'offline'; render();
    assert.equal(receiverButton('Điền vào Fixed LLA').props.disabled, true);
    console.log('PASS: u-blox saved/readback/Auto Base prefill all use nine decimal digits');
    console.log('PASS: shipped GNSS form fills all fields from any coordinate input, validates frame/height, preserves accuracy, blocks partial writes, and configures only on submit');
    console.log('PASS: survey coordinates preserve raw precision, convert geoid height, copy/prefill without commands, allow correction, and reject stale/offline/invalid results');
})().catch(error => { console.error(error); process.exitCode = 1; });
