// Run with: node scripts/auto_base_stop_selftest.js
const assert = require('node:assert/strict');
const { loadDashboard } = require('../cors_dashboard/tests/frontend/support/dashboard-test-runtime.cjs');

(async () => {
    const messages = [], errors = [], requests = [];
    let ok = true;
    const app = loadDashboard({window: {
        ApiClient: {async apiFetch(url, options) {
            requests.push({url, body: JSON.parse(options.body)});
            return {ok, json: async () => ({detail: 'Trạm không kết nối'})};
        }},
        CorsUI: {showToast(level, message) {
            if (level === 'success') messages.push(message);
            if (level === 'danger') errors.push(message);
        }},
    }});
    app.window.logActivity = () => {};
    const { handleStopAutoBase } = app.dashboard;
    try {
        await handleStopAutoBase('test');
        assert.deepEqual(requests[0], {url: '/api/devices/test/command', body: {command: 'STOP_AUTO_BASE', payload: {}}});
        assert.match(messages[0], /đang chờ thiết bị xác nhận/);
        ok = false;
        await assert.rejects(() => handleStopAutoBase('test'), /Trạm không kết nối/);
        assert.equal(messages.length, 1);
        assert.match(errors[0], /Trạm không kết nối/);
        console.log('PASS: stop sends STOP_AUTO_BASE, waits for device confirmation, and rejects HTTP errors');
    } finally {
        app.restore();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
