const assert = require('node:assert/strict');
const { installBrowserGlobals } = require('../cors_dashboard/tests/frontend/support/browser-globals.cjs');
let slots = [], effects = [];
let index = 0, changed = false, tree;
const React = {
    memo: value => value,
    createElement: (type, props, ...children) => ({type, props: props || {}, children: children.flat(Infinity)}),
    useRef(initial) {
        const slot = index++;
        if (!(slot in slots)) slots[slot] = {current: initial};
        return slots[slot];
    },
    useState(initial) {
        const slot = index++;
        if (!(slot in slots)) slots[slot] = initial;
        return [slots[slot], value => {
            const next = typeof value === 'function' ? value(slots[slot]) : value;
            if (next !== slots[slot]) { slots[slot] = next; changed = true; }
        }];
    },
    useEffect(effect, deps) {
        const slot = index++;
        if (!slots[slot] || deps.some((value, i) => value !== slots[slot][i])) {
            slots[slot] = deps; effects.push(effect);
        }
    }
};
const context = {React, window: {}, setInterval: () => 1, clearInterval() {}};
process.once('exit', installBrowserGlobals(context));
require('../cors_dashboard/frontend/js/dist/dashboard-shared.min.js');
require('../cors_dashboard/frontend/js/dist/dashboard-forms.min.js');
let device = {serial: 'ESP_TEST', detected_chip_type: 'Ublox', status: 'auto_setup_wait_fix',
    base_config: {base_setup_method: 'AUTO_CORS'}, last_raw_gga: '$GNGGA,live,5*00',
    last_raw_gga_age: 0.5, last_gga_fix_status: 'RTK_FLOAT',
    auto_base_progress: {phase: 'wait_fix', fixed_streak: 0}};
let role = 'admin', configured;
function render() {
    do {
        index = 0; changed = false;
        tree = context.window.BaseConfigForm({device, currentUser: {role},
            onConfigureChip: async (serial, payload) => { configured = {serial, payload}; }});
        effects.splice(0).forEach(effect => effect());
    } while (changed);
}
function renderChild(component, props) {
    const previous = {slots, effects, index, changed};
    slots = []; effects = []; index = 0;
    try {
        return component(props);
    } finally {
        ({slots, effects, index, changed} = previous);
    }
}
function text(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node !== 'object') return String(node);
    if (typeof node.type === 'function') return text(renderChild(node.type, { ...node.props, children: node.children }));
    return (node.children || []).map(text).join(' ');
}
function find(node, predicate) {
    if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean) || null;
    if (!node || typeof node !== 'object') return null;
    if (predicate(node)) return node;
    if (typeof node.type === 'function') {
        return find(renderChild(node.type, { ...node.props, children: node.children }), predicate);
    }
    for (const child of node.children || []) { const result = find(child, predicate); if (result) return result; }
    return null;
}
render();
assert(text(tree).includes('$GNGGA,live,5*00'));
assert(text(tree).includes('RTK FLOAT'));
device = {...device, status: 'online', auto_base_progress: {phase: 'completed', sample_count: 54, updated_at: 1}};
render();
assert(!text(tree).includes('Kết quả Auto Base'));
assert(!text(tree).includes('Auto Base hoàn tất:'));
device = {...device, auto_base_progress: {phase: 'ready_for_review', fixed_samples_only: true, conversion_report: {transform_applied: true, k0: 0.9999, central_meridian_deg: 105, projected_coord: {north: 2300000, east: 580000, h: 25}},
    sample_count: 60, updated_at: 2, averaged_coord: {lat: 21.123456789, lon: 105.123456789, alt: 12}}};
render();
assert(text(tree).includes('Kết quả Auto Base'));
assert(text(tree).includes('múi 3°'));
assert(!text(tree).includes('Cần lấy lại từ mountpoint M6'));
assert.equal(find(tree, node => node.type === 'button' && text(node).includes('Fixed LLA')).props.disabled, false);
assert(find(tree, node => node.props.id === 'auto-l0-ESP_TEST'));
assert(find(tree, node => node.props.id === 'auto-k0-ESP_TEST'));
assert(text(tree).includes('21.123456789'));
assert(find(tree, node => node.props['aria-live'] === 'polite' && text(node).includes('Chưa áp dụng tọa độ')));
console.log('PASS: live GGA/Float, reject unverified success, update completed coordinates, accessible result');

(async () => {
    context.window.apiFetch = async (url, options) => {
        assert.equal(url, '/api/coordinates/auto-base-location');
        const input_coord = JSON.parse(options.body);
        return {ok:true,json:async()=>({input_coord,state:'resolved',province_code:'01',province_name:'Thành phố Hà Nội',l0_deg:105,k0:0.9999})};
    };
    const candidate = {lat:'21.084990131093591',lon:'105.78665745895107',alt:'-8.1155038587749004'};
    device = {serial:'ESP_REVIEW',detected_chip_type:'Unicorecomm',status:'online',
        system_info:{auto_base_review_supported:true},
        base_config:{base_setup_method:'SURVEY_IN',survey_in_duration:120},
        auto_base_progress:{phase:'ready_for_review',fixed_samples_only:true,sample_count:56,
            averaged_coord:candidate,conversion_report:{transform_applied:true,
                input_coord:{lat:'21.084988050505846',lon:'105.78666048577483',alt:'-9.7167894736842086'},output_coord:candidate,calculated_coord:candidate,projected_coord:{north:2331863,east:581515,h:17},
                projection_source:'rtcm1025',processor:'esp32',k0:'0.9996',
                rtcm1025:{raw_l0:'9545454545',raw_k0:660000000,l0_deg:'104.999999995',k0:'0.9996',projection_type:1,frame_hex:'d30019',frame_bytes:31}}}};
    render();
    assert(text(tree).includes('Kết quả Auto Base'), 'Review must remain visible after restoring saved Survey-In');
    await new Promise(resolve=>setImmediate(resolve)); render();
    assert(text(tree).includes('Thành phố Hà Nội'), 'Province must resolve even with projection supplied by 1025');
    const resultNode = find(tree,node=>typeof node.type === 'function' && node.props.report?.processor === 'esp32');
    assert(resultNode, 'Projection result component must render');
    const auditText = text(renderChild(resultNode.type, resultNode.props));
    assert(auditText.includes('660000000') && auditText.includes('9545454545') && auditText.includes('ESP32'));
    assert(auditText.includes('CORS · RTCM 1025') && auditText.includes('suy theo k₀'));
    const legacyText = text(renderChild(resultNode.type, {report:{...resultNode.props.report,rtcm1025:undefined}}));
    assert(legacyText.includes('Báo cáo cũ chưa lưu trường thô') && !legacyText.includes('660000000'));
    for (const [source,label] of [['manual','Nhập L₀/k₀ thủ công'],['server_catalog','Danh mục tỉnh trên máy chủ']]) {
        const sourceText = text(renderChild(resultNode.type, {report:{...resultNode.props.report,projection_source:source,rtcm1025:undefined}}));
        assert(sourceText.includes(label) && !sourceText.includes('Đối chiếu giải mã RTCM 1025'));
    }
    const approve = find(tree,node=>node.type === 'button' && text(node).includes('Duyệt và áp dụng LLH'));
    assert(approve && !approve.props.disabled);
    await approve.props.onClick({preventDefault(){}});
    assert.equal(configured.serial,'ESP_REVIEW');
    assert.equal(configured.payload.params.base_setup_method,'FIXED_LLA');
    assert.deepEqual(structuredClone(configured.payload.params.coords),{lat:"21.0849901310",lon:"105.7866574589",alt:"-8.1155"});
    assert.equal(configured.payload.params.altitude_reference,'ELLIPSOID');
    assert.equal(configured.payload.params.coordinate_source,'AUTO_CORS');
    assert.equal(configured.payload.params.conversion_report.output_coord.alt,'-8.1155');
    assert.equal(configured.payload.params.conversion_report.calculated_coord.alt,candidate.alt);
    assert.equal(configured.payload.params.conversion_report.province_code,'01');
    assert.equal(configured.payload.params.conversion_report.k0,'0.9996', 'Province lookup must not replace CORS projection with provincial k0');
    assert(!configured.payload.auto_cors, 'Approval must apply LLH, not start another sampling session');
    resultNode.props.onReviewChange({pending:true});
    render();
    const reviewButton = () => find(tree,node=>node.type === 'button' && text(node).includes('Duyệt và áp dụng LLH'));
    assert(reviewButton().props.disabled);
    resultNode.props.onReviewChange({result:{calculated_coord:{lat:21.0849903,lon:105.7866571,alt:-8.11739},
        projected_coord:{north:2332563.4,east:581540.08,h:17},central_meridian_deg:105,k0:0.9999}});
    render();
    assert(text(tree).includes('-8.1174'));
    await reviewButton().props.onClick({preventDefault(){}});
    assert.deepEqual(structuredClone(configured.payload.params.coords),
        {lat:'21.0849903000',lon:'105.7866571000',alt:'-8.1174'});
    assert.equal(configured.payload.params.conversion_report.k0,'0.9999');
    console.log('PASS: Survey-In restoration retains review; approval submits 10-decimal UM coordinates and retains full-precision calculations');
    const draftDevice = {serial:'DRAFT_A',detected_chip_type:'Unicorecomm',status:'online',base_config:{base_setup_method:'SURVEY_IN',survey_in_duration:120},system_info:{auto_base_review_supported:true}};
    device=draftDevice; render();
    const field = id=>find(tree,node=>node.props.id===id);
    field('base-method-DRAFT_A').props.onChange({target:{value:'AUTO_CORS'}}); render();
    field('cors-source-mode-DRAFT_A').props.onChange({target:{value:'manual'}}); render();
    for (const [key,value] of [['host','caster-A'],['user','user-A'],['password','secret-A']]) {
        field(`cors-${key}-DRAFT_A`).props.onChange({target:{value}}); render();
    }
    context.window.ApiRoutes={devices:{corsMountpoints:()=>'/mock-cors'}};
    context.window.apiFetch=async()=>({ok:true,json:async()=>({sources:[{mountpoint:'VRS.105M6'}]})});
    context.window.showSuccess=()=>{};
    await find(tree,node=>node.type==='button' && text(node).includes('Kết nối Base & Lấy danh sách')).props.onClick(); render();
    device={...draftDevice,status:'auto_setup_averaging',auto_base_progress:{phase:'averaging'}}; render();
    device={...draftDevice,serial:'DRAFT_B'}; render();
    field('base-method-DRAFT_B').props.onChange({target:{value:'AUTO_CORS'}}); render();
    field('cors-source-mode-DRAFT_B').props.onChange({target:{value:'manual'}}); render();
    assert.equal(field('cors-host-DRAFT_B').props.value,'');
    assert.equal(field('cors-password-DRAFT_B').props.value,'');
    device={...draftDevice,status:'auto_setup_averaging',auto_base_progress:{phase:'averaging'}}; render();
    assert.equal(field('base-method-DRAFT_A').props.value,'AUTO_CORS');
    assert.equal(field('cors-host-DRAFT_A').props.value,'caster-A');
    assert.equal(field('cors-user-DRAFT_A').props.value,'user-A');
    assert.equal(field('cors-password-DRAFT_A').props.value,'secret-A');
    assert.equal(field('cors-mountpoint-DRAFT_A').props.value,'VRS.105M6');
    device={...device,system_info:{...device.system_info,base_startup:{state:'configured'}}}; render();
    assert.equal(field('cors-host-DRAFT_A').props.value,'caster-A', 'Startup telemetry must not clear draft');
    console.log('PASS: active Auto Base wins over saved Survey-In; CORS fields and mountpoint survive A/B/A without station leakage');
    device = {serial: 'LTE_TEST', detected_chip_type: 'Unicorecomm', is_lte: true, status: 'sleep',
        base_config: {base_setup_method: 'FIXED_LLA', coords: {lat: '18.3863077210', lon: '105.5089184600', alt: '49.92'}}};
    render();
    const mode = () => find(tree, node => node.props.id === `gnss-output-mode-${device.serial}`);
    const msm = () => find(tree, node => node.props.id === `gnss-msm-level-${device.serial}`);
    assert.equal(mode().props.disabled, false);
    assert.equal(msm().props.disabled, false);
    assert.equal(mode().props.value, 'rtcm_only');
    assert.equal(msm().props.value, 'both');
    mode().props.onChange({target: {value: 'diagnostics_rtcm'}});
    render();
    assert.equal(msm().props.value, 'both', 'enabling NMEA must preserve the chosen MSM level');
    assert(!find(msm(), node => node.type === 'option' && node.props.value === 'both').props.disabled);
    msm().props.onChange({target: {value: '7'}});
    render();
    find(tree, node => node.props?.['aria-label'] === 'Bản tin GPS').props.onChange({target: {checked: false}});
    render();
    await find(tree, node => node.type === 'form').props.onSubmit({preventDefault() {}});
    assert.equal(configured.serial, 'LTE_TEST');
    const options = configured.payload.params.gnss_options;
    assert.equal(options.output_mode, 'diagnostics_rtcm');
    assert.equal(options.msm_level, 7);
    assert.equal(options.constellations.gps, false);
    assert.equal(configured.payload.params.coords.alt, '49.92');
    assert(!('ports' in options), 'receiver port remains owned by the LTE source config');
    device = {...device, serial: 'LTE_RELOAD', base_config: {...device.base_config, gnss_options: options}};
    render();
    assert.equal(mode().props.value, 'diagnostics_rtcm');
    assert.equal(msm().props.value, '7');
    assert.equal(find(tree, node => node.props?.['aria-label'] === 'Bản tin GPS').props.checked, false);
    role = 'coordinator'; render();
    assert.equal(mode().props.disabled, true);
    assert.equal(msm().props.disabled, true);
    console.log('PASS: LTE admin controls enabled, NMEA/MSM/satellite selection submitted and restored; non-admin read only');
})().catch(error => { console.error(error); process.exitCode = 1; });
