const assert = require('node:assert/strict');
const {loadDashboard} = require('../cors_dashboard/tests/frontend/support/dashboard-test-runtime.cjs');

const messages = [];
const app = loadDashboard({window: {
    CorsUI: {
        confirmAction: async () => true,
        showToast: (level, message) => messages.push({level, message}),
    },
    ApiClient: {apiFetch: async () => ({ok: false, status: 404})},
}});
const {enqueueStatusUpdate, flushPendingStatusUpdates, handleDeleteDevice, updateGlobalDevices} = app.dashboard;
const {globalState} = app.window;
(async () => {
    updateGlobalDevices([{serial: 'LP_9896E5124B00'}, {serial: 'esp_9896E5124B00'}]);
    globalState.selectedDeviceSerial = 'LP_9896E5124B00';
    enqueueStatusUpdate({serial: 'LP_9896E5124B00', status: 'awaiting_license'});
    await handleDeleteDevice('LP_9896E5124B00', '');
    flushPendingStatusUpdates();
    assert.deepEqual(globalState.devices.map(device => device.serial), ['esp_9896E5124B00']);
    assert.equal(globalState.selectedDeviceSerial, null);
    assert.equal(messages[0].level, 'success');
    assert.match(messages[0].message, /Đã cập nhật danh sách/);
    enqueueStatusUpdate({serial: 'esp_9896E5124B00', status: 'online'});
    updateGlobalDevices([], true);
    flushPendingStatusUpdates();
    assert.equal(globalState.devices.length, 0, 'Authoritative snapshot removes stale stations and pending status');
    updateGlobalDevices([{serial: 'PI_0bd46c72e7be'}, {serial: 'pi_8893150dff03'}, {serial: 'LP_001122334455'}]);
    assert.deepEqual(globalState.devices.map(device => device.serial), ['LP_001122334455']);
    console.log('PASS: 404 removes stale card, queued status cannot resurrect deletion, reload reconciles list, PI blocked');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(app.restore);
