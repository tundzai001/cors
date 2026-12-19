const assert = require('node:assert/strict');
const test = require('node:test');
const {createRoverPage} = require('../../src/js/rovers-global.js');
const {installBrowserGlobals} = require('./support/browser-globals.cjs');

function element(dataset = {}) {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    let html = '';
    return {
        dataset, attrs, listeners, children, style: {}, value: '', textContent: '', checked: false,
        disabled: false, hidden: false,
        classList: {
            contains: value => classes.has(value),
            add: value => classes.add(value),
            remove: value => classes.delete(value),
            toggle(value, active) { if (active) classes.add(value); else classes.delete(value); },
        },
        set innerHTML(value) { html = value; children.length = 0; },
        get innerHTML() { return html; },
        addEventListener(event, callback) { listeners.set(event, callback); },
        setAttribute(name, value) { attrs.set(name, value); },
        removeAttribute(name) { attrs.delete(name); },
        appendChild(child) { children.push(child); return child; },
        replaceChildren() { children.length = 0; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        focus() { this.focused = true; },
        setSelectionRange(start, end) { Object.assign(this, {selectionStart: start, selectionEnd: end}); },
        reset() { this.resetCount = (this.resetCount || 0) + 1; },
        scrollIntoView() { this.scrolled = true; },
    };
}

const response = (body, ok = true) => ({ok, status: ok ? 200 : 409, async json() { return body; }});
const settle = () => new Promise(resolve => setImmediate(resolve));
const eventFor = node => ({currentTarget: node, target: node, preventDefault() {}});
function trigger(node, event) {
    const callback = node.listeners.get(event);
    assert.equal(typeof callback, 'function', event + ' listener should be installed');
    return callback(eventFor(node));
}

function fixture(t) {
    const calls = [];
    const toasts = [];
    const nodes = new Map();
    const selectors = new Map();
    const timers = [];
    const document = {
        listeners: new Map(),
        hidden: false,
        getElementById: id => nodes.get(id) ?? null,
        createElement: () => element(),
        querySelector: selector => (selectors.get(selector) ?? []).find(node =>
            !selector.endsWith('.active') || node.classList.contains('active')) ?? null,
        querySelectorAll: selector => selectors.get(selector) ?? [],
        addEventListener(type, callback) { this.listeners.set(type, callback); },
        body: element(),
    };
    const add = (id, props = {}) => {
        const node = Object.assign(element(), props);
        nodes.set(id, node);
        return node;
    };
    for (const side of ['new', 'edit']) {
        for (const suffix of ['expiry', 'expiry-count', 'expiry-unit', 'expiry-custom']) add(side + '-' + suffix);
    }
    const routes = new Map([
        ['GET /api/auth/me', () => response({role: 'admin', username: 'operator', permissions: ['manage:caster']})],
        ['GET /api/caster/config', () => response({hosts: []})],
        ['GET /api/devices', () => response([])],
        ['GET /api/rovers/all', () => response([])],
        ['GET /api/caster/users', () => response({items: []})],
        ['GET /api/admin/caster-sources', () => response({all: []})],
    ]);
    const decisions = {confirm: true};
    const window = {
        location: {search: ''},
        scrollY: 45,
        requestAnimationFrame: fn => fn(),
        scrollTo() {},
        ApiRoutes: {
            rovers: {
                history: name => '/history/' + name,
                historySession: (name, sessionId) => '/history/' + name + '/sessions/' + sessionId,
                bulkRenew: '/bulk-renew',
                syncStatus: '/sync-status',
            },
        },
        CorsUI: {
            confirmAction: async () => decisions.confirm,
            showToast: (level, message) => toasts.push({level, message}),
        },
        ApiClient: {
            async apiFetch(url, {method = 'GET', body, headers} = {}) {
                const call = {url, method, data: body ? JSON.parse(body) : undefined, headers};
                calls.push(call);
                const handler = routes.get(method + ' ' + url.split('?')[0]);
                if (!handler) throw new Error('Unexpected fixture request: ' + method + ' ' + url);
                return handler(call);
            },
        },
    };
    t.mock.method(globalThis, 'setInterval', (callback, delay) => timers.push({callback, delay}));
    t.mock.method(console, 'error', () => {});
    const page = createRoverPage({window, document, token: 'fixture', initialUser: {role: 'admin'}});
    return {calls, toasts, nodes, add, selectors, document, timers, routes, decisions, window, page};
}

test('rover status table merges database and caster records, then runs selected operations', async t => {
    const f = fixture(t);
    const now = Math.floor(Date.now() / 1000);
    const live = {id: 1, username: 'Crew A', base_serial: 'base-a', mountpoints: 'NORTH', max_connections: 5,
        is_active: true, show_position: true, auto_save_fixed_points: true, auto_save_sessions: false,
        target_casters: 'caster.example', expires_at: now + 86400};
    const idle = {id: 2, username: 'Crew B', base_serial: 'base-b', mountpoints: '', expires_at: now + 864000};
    const dormant = {id: 3, username: 'Crew C', base_serial: 'base-b', expires_at: now - 172800};
    const connection = {server: 'caster.example', mountpoint: 'NORTH', requested_mountpoint: 'NORTH',
        selected_mountpoint: 'REF-A', started_at: now - 120, duration_seconds: 120,
        client_id: 'Unit 1', receiver_id: 'esp_01'};
    const caster = {username: 'crew a', server: 'caster.example', mountpoints: ['NORTH'], status: 1200,
        nclient: 1, maxclient: 0, show_position: false, active_connections: [connection]};
    const secondCaster = {...caster, server: 'backup.example',
        active_connections: [{...connection, client_id: 'Unit 2', selected_mountpoint: 'NORTH'}]};
    const blocked = {username: 'External rover', server: 'caster.example', mountpoints: ['SOUTH'],
        status: 0, nclient: 0, is_blocked: true};
    const devices = [{serial: 'base-a', name: 'North Base', mountpoint: 'North',
        service_config: {server1_enabled: true, mountpoint1: 'NORTH', serverhost1: 'caster.example',
            server2_enabled: true, mountpoint2: 'NORTH-B', serverhost2: 'backup.example'}},
    {serial:'base-b', name:'South Base', mountpoint:'SOUTH'}];
    f.routes.set('GET /api/devices', () => response(devices));
    f.routes.set('GET /api/rovers/all', () => response([live, idle, dormant]));
    f.routes.set('GET /api/caster/users', () => response({items:[caster, secondCaster, blocked], server_time:now}));
    f.routes.set('POST /bulk-renew', () => response({updated:['Crew A']}));
    f.routes.set('POST /sync-status', () => response({count:1}));
    const tbody = f.add('rovers-table-body');
    const displayed = f.add('displayed-count');
    const count = f.add('rover-selected-count');
    const statUnknown = f.add('stat-unknown');
    const statBlocked = f.add('stat-blocked');
    const search = f.add('search-box');
    const station = f.add('filter-station');
    const status = f.add('filter-status');
    const expiry = f.add('filter-expiring-btn');
    const all = f.add('rover-select-all');
    const newChecklist = f.add('station-checklist');
    const renew = f.add('bulk-renew-btn');
    const sync = f.add('bulk-sync-btn');
    const exportButton = f.add('bulk-export-btn');
    f.add('bulk-renew-days', {value:'30'});
    f.add('rover-bulk-toolbar');
    const firstCheck = element({usernameKey: 'crew a'});
    const secondCheck = element({usernameKey: 'crew b'});
    f.selectors.set('.rover-row-check', [firstCheck, secondCheck]);

    await f.page.start();
    await settle();
    assert.equal(displayed.textContent, 4);
    assert.equal(statUnknown.textContent, 1);
    assert.equal(statBlocked.textContent, 1);
    assert.match(newChecklist.children[0].innerHTML, /NORTH;NORTH-B|NORTH,NORTH-B/);
    const row = tbody.children.find(item => item.dataset.usernameKey === 'crew a');
    assert.match(row.innerHTML, /RTCM từ REF-A/);
    assert.match(row.innerHTML, /Không giới hạn/);
    assert.match(row.innerHTML, /Vị trí đang ẨN/);
    assert.match(row.innerHTML, /Tự lưu điểm vị trí đang bật/);
    assert.match(tbody.children.at(-1).innerHTML, /Caster only/);
    assert.match(tbody.children.at(-1).innerHTML, /caster-unblock-btn/);

    search.value = 'External';
    trigger(search, 'input');
    assert.deepEqual(tbody.children.map(item => item.dataset.usernameKey), ['external rover']);
    search.value = '';
    station.value = 'base-b';
    trigger(station, 'change');
    assert.equal(displayed.textContent, 3);
    status.value = 'blocked';
    trigger(status, 'change');
    assert.equal(displayed.textContent, 1);
    assert.equal(tbody.children[0].dataset.usernameKey, 'external rover');
    status.value = 'expired';
    trigger(status, 'change');
    assert.equal(displayed.textContent, 2);
    status.value = 'standby';
    trigger(status, 'change');
    assert.equal(displayed.textContent, 1);
    assert.equal(tbody.children[0].dataset.usernameKey, 'crew b');
    status.value = 'active';
    trigger(status, 'change');
    assert.equal(displayed.textContent, 0);
    assert.match(tbody.innerHTML, /Không tìm thấy/);
    status.value = '';
    station.value = '';
    trigger(status, 'change');
    trigger(expiry, 'click');
    assert.ok(expiry.classList.contains('active'));
    assert.deepEqual(tbody.children.map(item => item.dataset.usernameKey), ['crew a', 'crew b']);
    trigger(expiry, 'click');

    all.checked = true;
    trigger(all, 'change');
    assert.equal(count.textContent, '2');
    secondCheck.checked = false;
    secondCheck.onchange();
    assert.equal(count.textContent, '1');
    assert.equal(all.indeterminate, true);
    f.decisions.confirm = false;
    trigger(renew, 'click');
    await settle();
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
    f.decisions.confirm = true;
    trigger(renew, 'click');
    trigger(sync, 'click');
    await settle();
    assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.data), [
        {usernames:['Crew A']},
        {usernames:['Crew A'], expiry_days:30},
    ]);
    assert.ok(f.toasts.some(toast => toast.message.includes('Renewed 1')));
    assert.ok(f.toasts.some(toast => toast.message.includes('Synced 1')));

    let downloaded;
    t.mock.method(URL, 'createObjectURL', blob => { downloaded = blob; return 'blob:fixture'; });
    t.mock.method(URL, 'revokeObjectURL', () => {});
    t.mock.method(f.document, 'createElement', () => ({click() {}, remove() {}}));
    trigger(exportButton, 'click');
    const csv = await downloaded.text();
    assert.match(csv, /username,password,mountpoints/);
    assert.match(csv, /"Crew A",""/);
    assert.doesNotMatch(csv, /Crew B/);
});

test('rover history renders current and ended sessions, interacts with a map and refreshes after edits', async t => {
    const f = fixture(t);
    const now = Math.floor(Date.now() / 1000);
    f.routes.set('GET /api/rovers/all', () => response([{id: 7, username:'Survey team', is_active:true}]));
    f.add('rovers-table-body');
    const open = element({username: 'Survey team', page: '2', date:'2026-10-12'});
    f.selectors.set('.rover-history-btn', [open]);

    const modal = element();
    const name = element();
    const body = element();
    const filter = element();
    const date = element();
    const clear = element();
    const route = element({sessionId:'41'});
    const panel = element();
    const canvas = element();
    const pageButton = element({username:'Survey team', date:'2026-10-12', page:'3'});
    const copy = element({copyValue:'21.125'});
    const deleteSession = element({sessionId:'42', date:'2026-10-12', page:'2'});
    const deletePoint = element({sessionId:'41', pointId:'3', date:'2026-10-12', page:'2'});
    const historyNodes = {
        '#rover-history-filter': filter,
        '#rover-history-date': date,
        '#rover-history-clear-date': clear,
    };
    const historyButtons = {
        '.rover-history-page-button': [pageButton],
        '.rover-history-show-route': [route],
        '.rover-history-copy': [copy],
        '.rover-history-delete-session': [deleteSession],
        '.rover-history-delete-point': [deletePoint],
    };
    body.querySelector = selector => historyNodes[selector] ?? null;
    body.querySelectorAll = selector => historyButtons[selector] ?? [];
    modal.querySelector = selector => selector === '#rover-history-content' ? body : name;
    const mount = f.add('rover-history-modal-root');
    mount.querySelector = () => mount.innerHTML ? modal : null;
    route.closest = () => ({querySelector: () => panel});
    panel.hidden = true;
    panel.querySelector = () => canvas;

    let modalShows = 0;
    const bootstrap = {Modal:{getOrCreateInstance: () => ({show() { modalShows++; }})}};
    f.window.bootstrap = bootstrap;
    const clipboard = [];
    let clipboardUnavailable = false;
    const navigator = {
        userAgent: 'Mobile',
        clipboard: {async writeText(value) {
            if (clipboardUnavailable) throw new Error('Clipboard unavailable');
            clipboard.push(value);
        }},
    };
    t.after(installBrowserGlobals({bootstrap, navigator, requestAnimationFrame: callback => callback()}));

    const maps = [];
    const markers = [];
    f.window.L = {
        map(el, options) {
            assert.equal(el, canvas);
            assert.equal(options.scrollWheelZoom, false);
            const map = {
                fitBounds(bounds, options) { Object.assign(this, {bounds, options}); },
                setView(center, zoom) { Object.assign(this, {center, zoom}); },
                invalidateSize() { this.resized = true; },
                remove() { this.removed = true; },
            };
            maps.push(map);
            return map;
        },
        tileLayer: () => ({addTo() {}}),
        polyline(coordinates) { return {addTo() { return this; }, getBounds: () => coordinates}; },
        circleMarker(position, options) {
            const marker = {position, options, addTo() { return this; }, bindPopup(html) { this.popup = html; }};
            markers.push(marker);
            return marker;
        },
    };
    const points = Array.from({length: 7}, (_, i) => ({
        id: i + 1, lat: 21.125 + i * 0.01, lon: 106.5 + i * 0.01,
        label: 'Mark ' + (i + 1), satellites: i % 2 ? 13 : null, fix_quality: 4,
        recorded_at: now - 150 + i, saved_at: now - 149 + i, created_by:'Survey team',
    }));
    points.splice(1, 0, {...points[1], id: 9, lat: 0, lon: 0});
    const session = {
        id:41, server:'caster.example', receiver_id:'unit-7', client_id:'client-7', base_name:'North Base',
        mountpoint:'REF-1', started_at:now - 180, last_seen_at:now - 1, uptime_seconds:179,
        current_fix_quality:4, satellites:13,
        last_position: points[0], points,
    };
    const history = {
        account:{username:'Survey team'}, total_sessions:19, receiver_count:2, total_pages:12, page:2,
        auto_save_fixed_points:true, fixed_point_auto_interval_seconds:90,
        sessions:[session, {...session, id:42, points:[], ended_at:now - 120, last_position:null}],
        caster_status:[{active_connections:[{}]}],
        events:[{severity:'warning', message:'Correction stream paused', timestamp:now},
            {severity:'error', message:'Receiver offline'}, {severity:'success', message:'Receiver reconnected'},
            {type:'maintenance', message:'Field team & North'}],
    };
    let mode = 'data';
    let releaseSlow;
    f.routes.set('GET /history/Survey team', call => {
        if (mode === 'slow') return new Promise(resolve => { releaseSlow = resolve; });
        if (mode === 'error') return response({detail:'History temporarily unavailable'}, false);
        if (mode === 'empty') return response({});
        const query = new URLSearchParams(call.url.split('?')[1]);
        return response({...history, page:Number(query.get('page'))});
    });
    f.routes.set('DELETE /history/Survey team/sessions/41/points/3', () => response({}));
    f.routes.set('DELETE /history/Survey team/sessions/42', () => response({detail:'Deletion is unavailable'}, false));

    await f.page.start();
    await settle();
    open.dataset.username = '';
    await open.onclick(eventFor(open));
    assert.equal(modalShows, 0);
    open.dataset.username = 'Survey team';
    mode = 'slow';
    const earlier = open.onclick(eventFor(open));
    assert.equal(body.attrs.get('aria-busy'), 'true');
    assert.match(body.innerHTML, /Đang tải lịch sử/);
    mode = 'data';
    await open.onclick(eventFor(open));
    releaseSlow(response({account:{username:'obsolete response'}}));
    await earlier;
    assert.equal(modalShows, 2);
    assert.equal(body.attrs.get('aria-busy'), 'false');
    assert.equal(name.textContent, 'Survey team');
    assert.match(body.innerHTML, /Ngày 2026-10-12 · 19 phiên · 2 receiver/);
    assert.match(body.innerHTML, /aria-current="page" aria-label="Trang 2"/);
    assert.match(body.innerHTML, /Tự lưu điểm vị trí đang bật, theo chu kỳ 90 giây/);
    assert.match(body.innerHTML, /Phiên đang chạy chỉ xóa được sau khi kết thúc/);
    assert.match(body.innerHTML, /Chưa ghi nhận tọa độ hợp lệ/);
    assert.match(body.innerHTML, /Chưa lưu điểm đo nào/);
    assert.match(body.innerHTML, /Field team &amp; North/);
    assert.doesNotMatch(body.innerHTML, /obsolete response/);
    assert.equal((body.innerHTML.match(/rover-history-route-link/g) || []).length, 2);
    assert.match(body.innerHTML, /Tuyến 2\/2 · điểm 5–7/);
    assert.match(body.innerHTML, /&amp;query=21\.125%2C106\.5/);

    trigger(route, 'click');
    assert.equal(route.attrs.get('aria-expanded'), 'true');
    assert.equal(maps.length, 1);
    assert.equal(markers.length, 7);
    assert.match(markers[1].popup, /Điểm 3/);
    assert.equal(markers[0].options.fillColor, '#34d399');
    assert.equal(markers.at(-1).options.fillColor, '#fb7185');
    assert.equal(maps[0].bounds.length, 7);
    assert.ok(maps[0].resized && panel.scrolled);
    trigger(route, 'click');
    assert.equal(panel.hidden, true);
    trigger(route, 'click');
    assert.equal(maps.length, 1, 'opening the same session reuses its map');

    await trigger(copy, 'click');
    assert.deepEqual(clipboard, ['21.125']);
    clipboardUnavailable = true;
    await trigger(copy, 'click');
    assert.match(f.toasts.at(-1).message, /Không thể sao chép/);
    f.decisions.confirm = false;
    await trigger(deletePoint, 'click');
    assert.ok(!f.calls.some(call => call.method === 'DELETE'));
    f.decisions.confirm = true;
    await trigger(deletePoint, 'click');
    assert.equal(f.calls.at(-2).method, 'DELETE');
    assert.match(f.calls.at(-1).url, /page=2&date=2026-10-12$/);
    assert.ok(maps[0].removed);
    await trigger(deleteSession, 'click');
    assert.equal(deleteSession.disabled, false);
    assert.equal(f.toasts.at(-1).message, 'Deletion is unavailable');
    await trigger(pageButton, 'click');
    assert.match(body.innerHTML, /aria-current="page" aria-label="Trang 3"/);
    date.value = '2026-10-13';
    trigger(filter, 'submit');
    await settle();
    assert.match(f.calls.at(-1).url, /page=1&date=2026-10-13$/);
    mode = 'empty';
    trigger(clear, 'click');
    await settle();
    assert.match(f.calls.at(-1).url, /\?page=1$/);
    assert.match(body.innerHTML, /Chưa có phiên nào được ghi nhận/);
    mode = 'error';
    await open.onclick(eventFor(open));
    assert.equal(body.attrs.get('aria-busy'), 'false');
    assert.match(body.innerHTML, /History temporarily unavailable/);
});
