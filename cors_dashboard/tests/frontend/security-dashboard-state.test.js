const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/security.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function evaluate(startMarker, endMarker, context) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(start, -1, `${startMarker} exists`);
    assert.notEqual(end, -1, `${endMarker} exists`);
    const lineOffset = source.slice(0, start).split('\n').length - 1;
    vm.runInContext(`${'\n'.repeat(lineOffset)}${source.slice(start, end)}`, context, {
        filename: sourcePath,
    });
}

function makeContext(elements = {}) {
    return vm.createContext({
        Date,
        console: { error() {}, warn() {} },
        document: {
            getElementById: id => elements[id] || (elements[id] = { textContent: '', disabled: false, innerHTML: '' }),
            querySelectorAll: () => [],
        },
        window: {},
    });
}

test('relative security event time handles empty, recent, and older timestamps', () => {
    const context = makeContext();
    context.Date = { now: () => 100_000_000 };
    evaluate('function formatRelativeTime(', 'document.addEventListener(', context);

    assert.equal(context.formatRelativeTime(0), '—');
    assert.match(context.formatRelativeTime(99_999), /Vừa xong/);
    assert.match(context.formatRelativeTime(99_950), /50s trước/);
    assert.equal(context.formatRelativeTime(99_000), '16 phút trước');
    assert.equal(context.formatRelativeTime(90_000), '2 giờ trước');
    assert.equal(context.formatRelativeTime(13_600), '1 ngày trước');
});

test('security sessions ignore stale results and update history pagination', () => {
    const elements = {};
    const context = makeContext(elements);
    const rendered = [];
    const blocked = [];
    for (const id of ['sessions-pagination', 'sessions-prev', 'sessions-next', 'active-sessions-badge', 'sessions-page-label']) {
        elements[id] = { textContent: '', disabled: false, classList: { toggle(name, hidden) { this.value = [name, hidden]; } } };
    }
    context.sessionsView = 'history';
    context.historyPage = 2;
    context.renderActiveSessions = (...args) => rendered.push(args);
    context.renderBlockedDevices = (...args) => blocked.push(args);
    evaluate('function updateHistoryPagination(', 'function renderLoadedSecurityData(', context);

    context.renderSecuritySessions({
        active_sessions: [{ id: 'active' }],
        history_sessions: [{ id: 'history' }],
        blocked_devices: [{ id: 'blocked' }],
        pagination: { page: 2, pages: 4, total: 65 },
    }, 'history', 2);
    context.renderSecuritySessions({ history_sessions: [{ id: 'stale' }] }, 'history', 1);

    assert.equal(rendered[0][0][0].id, 'history');
    assert.equal(rendered[0][1], undefined);
    assert.equal(rendered[0][2], true);
    assert.equal(rendered.length, 1, 'stale page response is not rendered');
    assert.equal(elements['active-sessions-badge'].textContent, 'Lịch sử · 65 phiên');
    assert.equal(elements['sessions-page-label'].textContent, 'Trang 2/4 · 20 phiên/trang');
    assert.equal(elements['sessions-prev'].disabled, false);
    assert.equal(elements['sessions-next'].disabled, false);
    assert.deepEqual(elements['sessions-pagination'].classList.value, ['d-none', false]);
    assert.equal(blocked.length, 2, 'blocked-device data remains independent of session freshness');
});

test('loaded security data resets offline state, renders metrics, and rejects errored stats', () => {
    const elements = {
        'offline-overlay': { remove() { this.removed = true; } },
        'ops-card': { style: { opacity: '0.5', filter: 'blur(1px)' } },
        'proxy-block-status': { textContent: '' },
        'last-scan-time': { textContent: '' },
        'security-updated': { textContent: '' },
    };
    const context = makeContext(elements);
    const calls = [];
    context.document.querySelectorAll = () => [elements['ops-card']];
    context.currentRpsEl = { textContent: '' };
    for (const name of ['updateDashboardMetrics', 'renderBlacklistTable', 'renderTemporaryBlocksTable',
        'renderBlockHistory', 'renderSuspiciousIPs', 'updateSwitchesState', 'renderTrafficChart',
        'renderVpnIntelligence', 'handleAttackMode', 'renderSecuritySessions', 'renderSystemHealth', 'showSuccess']) {
        context[name] = (...args) => calls.push([name, ...args]);
    }
    evaluate('function renderLoadedSecurityData(', 'function handleSecurityLoadError(', context);

    context.renderLoadedSecurityData({
        timestamp: 1_700_000_000,
        rate_limiter: {
            blacklisted_ips: [], temporary_blocked_ips: [], recent_blocks: [], suspicious_ips: [],
            vpn_suspects: [], attack_mode: false, traffic_history: [1, 7],
            nginx_security: { enabled: true, state: 'error' },
        },
    }, {}, { blocked_devices: [] }, 'active', 1, true);

    assert.equal(context.window.securityErrorCount, 0);
    assert.equal(elements['offline-overlay'].removed, true);
    assert.equal(elements['ops-card'].style.opacity, '');
    assert.equal(elements['ops-card'].style.filter, '');
    assert.match(elements['proxy-block-status'].textContent, /Nginx.*lỗi/);
    assert.equal(context.currentRpsEl.textContent, 7);
    assert.ok(calls.some(([name, message]) => name === 'showSuccess' && message === 'Đã cập nhật dữ liệu bảo mật'));
    assert.throws(() => context.renderLoadedSecurityData({ status: 'error', error: 'stats unavailable' }), /stats unavailable/);
});

test('security load errors stop polling after repeated failures and restore manual refresh', () => {
    const elements = { 'security-updated': { textContent: '' }, 'refresh-btn': { disabled: true, innerHTML: 'loading' } };
    const context = makeContext(elements);
    const shown = [];
    let offline = 0;
    let stopped = 0;
    context.refreshBtn = elements['refresh-btn'];
    context.showError = message => shown.push(message);
    context.showOfflineState = () => offline++;
    context.stopPolling = () => stopped++;
    evaluate('function handleSecurityLoadError(', 'async function fetchSecurityData(', context);

    context.handleSecurityLoadError(new Error('Unauthorized'));
    for (let index = 0; index < 3; index++) context.handleSecurityLoadError(new Error('offline'));
    assert.equal(context.window.securityErrorCount, 3);
    assert.equal(offline, 3);
    assert.equal(stopped, 1);
    assert.ok(shown.includes('Auto-refresh disabled. Click Refresh to retry'));
    assert.match(elements['security-updated'].textContent, /đang giữ dữ liệu/);

    context.restoreManualRefresh(false);
    assert.equal(elements['refresh-btn'].disabled, true);
    context.restoreManualRefresh(true);
    assert.equal(elements['refresh-btn'].disabled, false);
    assert.match(elements['refresh-btn'].innerHTML, /Làm mới/);
    assert.equal(context.window.securityErrorCount, 0);
});

test('security data fetch caches settings and tolerates a failed sessions request', async () => {
    const context = makeContext();
    const urls = [];
    context.cachedSecuritySettings = { theme: 'dark' };
    context.settingsUpdatedAt = Date.now();
    context.apiFetch = async url => {
        urls.push(url);
        if (url.startsWith('/api/admin/security/sessions')) throw new Error('sessions unavailable');
        return url.endsWith('/stats') ? { status: 'ok' } : { setting: true };
    };
    evaluate('async function fetchSecurityData(', 'async function loadSecurityData(', context);

    const result = await context.fetchSecurityData('history', 3, false);
    assert.deepEqual(urls, ['/api/admin/security/sessions?history_page=3', '/api/admin/security/stats']);
    assert.deepEqual(result[1], { theme: 'dark' });
    assert.equal(result[2].error, 'sessions unavailable');
    assert.equal(result[2].active_sessions.length, 0);
});

test('security data loading prevents overlap and restores the refresh button after success or failure', async () => {
    const refreshButton = { disabled: false, innerHTML: 'Làm mới' };
    const context = makeContext();
    const rendered = [];
    const errors = [];
    context.loadingSecurityData = false;
    context.sessionsView = 'active';
    context.historyPage = 1;
    context.refreshBtn = refreshButton;
    let resolveFetch;
    context.fetchSecurityData = () => new Promise(resolve => { resolveFetch = resolve; });
    context.renderLoadedSecurityData = (...args) => rendered.push(args);
    context.handleSecurityLoadError = error => errors.push(error.message);
    context.restoreManualRefresh = manual => {
        if (manual) {
            refreshButton.disabled = false;
            refreshButton.innerHTML = 'Làm mới';
        }
    };
    evaluate('async function loadSecurityData(', 'function renderSystemHealth(', context);

    context.loadingSecurityData = true;
    await context.loadSecurityData(true);
    assert.equal(rendered.length, 0, 'an existing request prevents overlap');
    context.loadingSecurityData = false;

    const pending = context.loadSecurityData(true);
    assert.equal(refreshButton.disabled, true);
    assert.match(refreshButton.innerHTML, /Đang tải/);
    resolveFetch([{ status: 'ok' }, {}, {}]);
    await pending;
    assert.equal(rendered.length, 1);
    assert.equal(refreshButton.disabled, false);
    assert.equal(refreshButton.innerHTML, 'Làm mới');

    context.fetchSecurityData = async () => { throw new Error('offline'); };
    await context.loadSecurityData(true);
    assert.deepEqual(errors, ['offline']);
    assert.equal(context.loadingSecurityData, false);
    assert.equal(refreshButton.disabled, false);
});
