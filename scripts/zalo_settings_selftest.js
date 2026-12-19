const assert = require('node:assert/strict');
const createZaloSettings = require('../cors_dashboard/src/js/zalo-settings.js');

const table = {innerHTML: ''};
let deliveryMode = 'cors_only';
const fields = Object.create(null);
function field(id) {
    fields[id] ||= {
        value: '', textContent: '',
        classList: {
            hidden: false,
            add() { this.hidden = true; },
            toggle(name, value) { this.hidden = value; },
        },
    };
    return fields[id];
}
const document = {
    getElementById: id => id === 'binding-list' ? table : field(id),
    querySelector: () => ({value: deliveryMode}),
    querySelectorAll: () => [],
};
const otpRequests = [];
let apiFetch = async ({url}) => { otpRequests.push(url); };
const controller = createZaloSettings({
    ApiRoutes: {admin: {referenceNetworkSettings: '/api/admin/reference-network-settings'}, auth: {}},
    ApiClient: {apiFetch: (url, options) => apiFetch({url, options})},
}, document);
const { state, renderBindings, updateScopeEditor, updateGroupOtpFields, generateGroupOtp, updateCorsCheck } = controller;
state.isAdmin = true;
state.items = [
    {id: 1, chat_id: 'group-1', chat_type: 'group', binding_type: 'cors_public', is_active: true, station_scope_mode: 'none'},
    {id: 2, chat_id: 'private-1', chat_type: 'private', binding_type: 'cors_public', is_active: false, station_scope_mode: 'none'},
];
renderBindings();
assert(table.innerHTML.includes('Dừng gửi'));
assert(table.innerHTML.includes('Cho gửi'));
assert(table.innerHTML.includes('Chỉ tình trạng CORS Cục'));
assert(!table.innerHTML.includes('Tài khoản không khả dụng'), 'Public callers do not need a dashboard account');
state.items[1].bot_key = 'tb';
renderBindings();
assert(table.innerHTML.includes('Bot CORS Manager'));
assert(table.innerHTML.includes('Bot TB CORS'));
state.botFilter = 'tb';
renderBindings();
assert(table.innerHTML.includes('Bot TB CORS'));
assert(!table.innerHTML.includes('Bot CORS Manager'));
state.botFilter = '';
state.query = 'Bot TB CORS';
renderBindings();
assert(table.innerHTML.includes('Bot TB CORS'));
assert(!table.innerHTML.includes('Bot CORS Manager'));
state.query = '';
state.isAdmin = false;
renderBindings();
assert(!table.innerHTML.includes('data-toggle-sending'), 'Only admins can pause entire chats');
state.isAdmin = true;
state.items.push(
    {id: 3, chat_id: 'group-admin', chat_type: 'group', binding_type: 'group_admin', is_active: true},
    {id: 4, chat_id: 'linked-user', chat_type: 'private', binding_type: 'private',
        dashboard_username: 'Linked User', dashboard_role: 'member', is_active: true},
);
renderBindings();
assert.match(table.innerHTML, /Mọi thành viên có quyền quản trị/);
assert.match(table.innerHTML, /scope-full">Toàn quyền/);
assert.match(table.innerHTML, /Linked User/);
assert.match(table.innerHTML, /scope-partial">Theo tài khoản web/);
field('edit-binding-id').value = 1;
field('edit-binding-type').value = 'cors_public';
updateScopeEditor();
assert.equal(field('cors-delivery-settings').classList.hidden, false);
assert.equal(field('standard-scope-settings').classList.hidden, true);
deliveryMode = 'paused';
updateScopeEditor();
assert.equal(field('cors-delivery-settings').classList.hidden, true);
assert(field('delivery-preview').textContent.includes('không gửi'));
deliveryMode = 'standard';
updateScopeEditor();
assert.equal(field('standard-scope-settings').classList.hidden, false);
console.log('PASS: public chat labels, per-chat pause/resume controls, admin-only controls');

// Public CORS needs no OTP or Base scope. Switching policy hides stale codes.
field('group-otp-type').value = 'cors_public';
field('group-otp-scope').value = 'selected';
updateGroupOtpFields();
assert.equal(field('group-public-guide').classList.hidden, false);
assert.equal(field('group-otp-action').classList.hidden, true);
assert.equal(field('group-otp-scope-field').classList.hidden, true);
assert.equal(field('group-otp-result').classList.hidden, true);
(async () => {
    await generateGroupOtp();
    assert.equal(otpRequests.length, 0, 'Public CORS must never create a registration OTP');
    field('group-otp-type').value = 'group_public';
    updateGroupOtpFields();
    assert.equal(field('group-public-guide').classList.hidden, true);
    assert.equal(field('group-otp-action').classList.hidden, false);
    assert.equal(field('group-otp-scope-field').classList.hidden, false);
    assert.equal(field('group-otp-stations-wrap').classList.hidden, false);
    field('group-otp-type').value = 'group_admin';
    updateGroupOtpFields();
    assert.equal(field('group-otp-action').classList.hidden, false);
    assert.equal(field('group-otp-scope-field').classList.hidden, true);
    console.log('PASS: public CORS bypasses OTP; Base scopes remain explicit; stale OTP is hidden');

    const calls = [];
    const ok = data => ({ok: true, json: async () => data});
    const check = enabled => ({rtcm_check_enabled: enabled,
        web_check_interval_seconds: 30, rtcm_check_interval_seconds: 900});
    apiFetch = async ({url, options}) => {
        calls.push({url, options});
        return ok(check(options.method === 'PUT' ? JSON.parse(options.body).rtcm_check_enabled : true));
    };
    await updateCorsCheck();
    assert.equal(field('cors-check-toggle').checked, true);
    assert.equal(field('cors-check-toggle').disabled, false);
    assert.equal(field('cors-check-interval').textContent, 'Web: 30 giây · RTCM: 15 phút');
    await updateCorsCheck(false);
    assert.equal(field('cors-check-toggle').checked, false);
    assert(field('cors-check-note').textContent.includes('form đăng nhập như cũ'));
    assert.equal(calls.at(-1).url, '/api/admin/reference-network-settings');
    assert.equal(calls.at(-1).options.method, 'PUT');
    let resolve;
    const pendingRequests = [];
    apiFetch = request => new Promise(done => { pendingRequests.push(request); resolve = done; });
    const pending = updateCorsCheck(true);
    assert.equal(field('cors-check-toggle').disabled, true);
    assert(field('cors-check-note').textContent.includes('Đang cập nhật'));
    await updateCorsCheck(true);
    assert.equal(pendingRequests.length, 1);
    assert.equal(pendingRequests[0].options.method, 'PUT');
    resolve(ok(check(true)));
    await pending;
    assert.equal(field('cors-check-toggle').checked, true);
    apiFetch = async ({options}) => {
        assert.equal(options.method, 'PUT');
        throw new Error('Lưu thất bại');
    };
    await updateCorsCheck(false);
    assert.equal(field('cors-check-toggle').checked, true, 'Failed save restores persisted switch state');
    assert.equal(field('cors-check-error').textContent, 'Lưu thất bại');
    assert.equal(field('cors-check-error').classList.hidden, false);
    state.isAdmin = false;
    const nonAdminCalls = [];
    apiFetch = async ({url}) => { nonAdminCalls.push(url); };
    await updateCorsCheck(false);
    assert.equal(nonAdminCalls.length, 0, 'Non-admin must not send a request');
    assert.equal(state.corsCheck.error, 'Lưu thất bại');
    console.log('PASS: Zalo RTCM switch loads shared settings, saves, blocks duplicate writes, handles errors, and requires admin');
})().catch(error => { console.error(error); process.exitCode = 1; });
