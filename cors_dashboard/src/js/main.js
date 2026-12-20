// main.js 

'use strict';

// === GLOBAL STATE  ===
let globalState = {
    devices: [],
    publicNetworkSummary: null,
    selectedDeviceSerial: null,
    currentUser: null,
    searchTerm: '',
    currentView: 'dashboard',
    stateVersion: 0
};
window.globalState = globalState;
const MAIN_PUBLIC_ROUTES = ['/', '/station/', '/network-status', '/coverage', '/blog', '/api/docs'];

function escapeHtmlMain(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

function isMainPublicRoute(pathname = window.location.pathname) {
    return pathname === '/login' || MAIN_PUBLIC_ROUTES.some(route => route === '/' ? pathname === '/' : pathname.startsWith(route));
}

function softGoHome() {
    try {
        if (window.location.pathname !== '/') {
            window.history.replaceState({}, '', '/');
        }
    } catch (_) {}
    if (typeof window.switchView === 'function') {
        window.switchView('homepage');
    }
}
// === REACT ROOTS ===
let deviceListRoot = null;
let detailsPanelRoot = null;
let mapRoot = null;

function dismissAppPreloader() {
    if (typeof window.hideAppPreloader === 'function') {
        window.hideAppPreloader();
        return;
    }
    const loader = document.getElementById('app-preloader');
    if (loader) loader.remove();
}

// === WEBSOCKET ===
let ws = null;
let wsReconnectAttempts = 0;
let wsReconnectTimerId = null;
const MAX_RECONNECT_ATTEMPTS = 10;

// === DASHBOARD STATE & LOGIC  ===
let currentNmeaData = { gga: null, gsa: null, satellites: {} };
window.getCurrentNmeaData = () => currentNmeaData;

// === RENDER THROTTLING LOGIC ===
let lastRenderTime = 0;
const RENDER_INTERVAL = 220;

let lastMapRenderTime = 0;
const MAP_RENDER_INTERVAL = 2000;

let dashboardRafId = null;
let mapRafId = null;
let dashboardTimerId = null;
let mapTimerId = null;
let detailsRenderTimerId = null;
let lastDetailsRenderAt = 0;
const DETAILS_RENDER_MIN_INTERVAL = 220;


let deviceListNeedsUpdate = false;
let detailsPanelNeedsUpdate = false;
let mapNeedsUpdate = false;

function renderReactComponent(root, Component, props = {}, fallbackMessage = 'Component not available') {
    if (!root) return;

    if (typeof Component !== 'function') {
        console.error(`[Main] Missing React component: ${fallbackMessage}`);
        root.render(React.createElement('div', { className: 'p-4 text-center text-muted' }, fallbackMessage));
        return;
    }

    root.render(React.createElement(Component, props));
}

function waitForGlobalComponent(componentName, timeoutMs = 5000, intervalMs = 50) {
    return new Promise(resolve => {
        const start = Date.now();
        const check = () => {
            if (Date.now() - start >= timeoutMs) return resolve(null);
            const component = window[componentName];
            if (typeof component === 'function') return resolve(component);
            setTimeout(check, intervalMs);
        };
        check();
    });
}

function toStationSlug(value) {
    return String(value || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9._-]+/g, '.')
        .replace(/\.{2,}/g, '.')
        .replace(/^\.|\.$/g, '')
        .toLowerCase();
}

function resolveDeviceFromStationPath(segment) {
    const token = decodeURIComponent(String(segment || '')).trim();
    if (!token) return null;
    const tokenSlug = toStationSlug(token);
    return globalState.devices.find((d) => {
        const serialMatch = String(d.serial || '') === token;
        const nameSlugMatch = toStationSlug(d.name || '') === tokenSlug;
        return serialMatch || nameSlugMatch;
    }) || null;
}

function buildPublicStationPath(device) {
    const fallback = String(device?.serial || '').trim();
    const slug = toStationSlug(device?.name || fallback);
    return `/station/${encodeURIComponent(slug || fallback)}`;
}

// Batch status updates to prevent UI stalls under high websocket throughput.
const STATUS_FLUSH_INTERVAL = 140;
const CONTROL_STATUS_VALUES = new Set([
    'locked', 'rebooting', 'rebooting_for_reset',
    'unprovisioned', 'awaiting_license'
]);
const LIVE_STATUS_FIELDS = [
    'status', 'timestamp', 'offline_since', 'agent_timestamp', 'server_received_at',
    'status_revision', 'status_source', 'bps', 'ntrip_connected',
    'ntrip_status', 'ntrip_stats', 'transport_status', 'gnss_quality', 'gnss_dop', 'gnss_satellites', 'gnss_rf', 'gnss_rf_monitor', 'gnss_spectrum', 'gnss_receiver', 'hacc', 'satellite_count'
];
let pendingStatusUpdates = new Map();
let lastStatusMetaBySerial = new Map();
let statusFlushTimerId = null;
let visitorPulseTimerId = null;
let lastVisitorCount = null;

function flushPendingStatusUpdates() {
    statusFlushTimerId = null;
    if (pendingStatusUpdates.size === 0) return;
    const payload = Array.from(pendingStatusUpdates.values());
    pendingStatusUpdates.clear();
    updateGlobalDevices(payload);
}

function enqueueStatusUpdate(payload) {
    const list = Array.isArray(payload) ? payload : [payload];
    list.forEach((item) => {
        if (!item?.serial) return;
        const revision = Number(item.status_revision || 0);
        const receivedAt = Number(item.server_received_at || item.timestamp || 0);
        const previous = lastStatusMetaBySerial.get(item.serial);
        if (previous && revision > 0) {
            // Revisions can restart at 1 after a backend restart/worker change.
            // A newer server receipt remains newer even with a lower revision.
            if (receivedAt < previous.receivedAt) return;
            if (receivedAt === previous.receivedAt && revision <= previous.revision) return;
        }
        if (previous && revision === 0 && receivedAt <= previous.receivedAt) {
            // Some administrative endpoints send a full DB snapshot after changing
            // config/ownership. Preserve its static fields, but never let that
            // older snapshot roll live transport state backwards.
            const existing = globalState.devices.find((device) => device.serial === item.serial);
            if (existing && !CONTROL_STATUS_VALUES.has(String(item.status || '').toLowerCase())) {
                item = { ...item };
                LIVE_STATUS_FIELDS.forEach((field) => {
                    if (Object.hasOwn(existing, field)) item[field] = existing[field];
                });
            }
        }
        if (revision > 0) lastStatusMetaBySerial.set(item.serial, { revision, receivedAt });
        pendingStatusUpdates.set(item.serial, item);
    });

    if (statusFlushTimerId !== null) return;
    statusFlushTimerId = setTimeout(flushPendingStatusUpdates, STATUS_FLUSH_INTERVAL);
}

function requestDetailsPanelUpdate(priority = 'high') {
    detailsPanelNeedsUpdate = true;
    const now = Date.now();
    const waitMs = Math.max(0, DETAILS_RENDER_MIN_INTERVAL - (now - lastDetailsRenderAt));
    if (waitMs === 0) {
        lastDetailsRenderAt = now;
        scheduleRender(priority);
        return;
    }
    if (detailsRenderTimerId) clearTimeout(detailsRenderTimerId);
    detailsRenderTimerId = setTimeout(() => {
        lastDetailsRenderAt = Date.now();
        scheduleRender(priority);
    }, waitMs);
}

function queueDashboardRender() {
    if (dashboardRafId !== null) return;
    dashboardRafId = requestAnimationFrame(() => {
        dashboardRafId = null;
        if (globalState.currentView !== 'dashboard') return;
        if (!deviceListNeedsUpdate && !detailsPanelNeedsUpdate) return;
        renderDashboard();
        lastRenderTime = Date.now();
    });
}

function queueMapRender() {
    if (mapRafId !== null) return;
    mapRafId = requestAnimationFrame(() => {
        mapRafId = null;
        if (!mapNeedsUpdate) return;
        renderMap();
        lastMapRenderTime = Date.now();
    });
}

function scheduleDashboardRender() {
    const waitMs = Math.max(0, RENDER_INTERVAL - (Date.now() - lastRenderTime));
    if (waitMs === 0) {
        queueDashboardRender();
        return;
    }
    if (dashboardTimerId) clearTimeout(dashboardTimerId);
    dashboardTimerId = setTimeout(queueDashboardRender, waitMs);
}

function scheduleMapRender(priority) {
    mapNeedsUpdate = true;
    const baseWait = Math.max(0, MAP_RENDER_INTERVAL - (Date.now() - lastMapRenderTime));
    const lowPriorityDelay = priority === 'low' ? 120 : 0;
    const waitMs = baseWait + lowPriorityDelay;
    if (waitMs === 0) {
        queueMapRender();
        return;
    }
    if (mapTimerId) clearTimeout(mapTimerId);
    mapTimerId = setTimeout(queueMapRender, waitMs);
}

function scheduleRender(priority = 'high') {
    if (priority === 'high') {
        deviceListNeedsUpdate = true;
        detailsPanelNeedsUpdate = true;
        if (globalState.currentView === 'dashboard') scheduleDashboardRender();
    }
    if (globalState.currentView === 'map') scheduleMapRender(priority);
}

// === CACHED FILTERED DEVICES ===
let cachedFilteredDevices = [];
let lastSearchTerm = null;
let lastStateVersion = -1;

function getFilteredDevices() {
    const currentVersion = globalState.stateVersion;
    if (globalState.searchTerm !== lastSearchTerm || currentVersion !== lastStateVersion) {
        const term = globalState.searchTerm.toLowerCase();

        cachedFilteredDevices = globalState.devices
            .filter(d =>
                d.name?.toLowerCase().includes(term) ||
                d.serial?.toLowerCase().includes(term)
            );

        // Keep the station list stable while status/license/bps packets arrive.
        // Status is shown by badges; it should not reorder cards on every heartbeat.
        cachedFilteredDevices.sort((a, b) => {
            const nameA = String(a.name || a.serial || '').trim();
            const nameB = String(b.name || b.serial || '').trim();
            return nameA.localeCompare(nameB, 'vi', { sensitivity: 'base', numeric: true });
        });

        lastSearchTerm = globalState.searchTerm;
        lastStateVersion = currentVersion;
    }
    return cachedFilteredDevices;
}

class ErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null, errorInfo: null };
    }
    static getDerivedStateFromError(error) {
        return { hasError: true, error };
    }
    componentDidCatch(error, errorInfo) {
        console.error("[ErrorBoundary] React render error caught:", error, errorInfo);
        this.setState({ errorInfo });
    }
    render() {
        if (this.state.hasError) {
            return React.createElement('div', {
                className: 'card bg-danger text-white h-100 p-4 border border-warning shadow-lg',
                style: { minHeight: '300px', display: 'flex', flexDirection: 'column', justifyContent: 'center' }
            },
                React.createElement('div', { className: 'd-flex align-items-center gap-3 mb-3' },
                    React.createElement('i', { className: 'bi bi-exclamation-triangle-fill fs-1 text-warning' }),
                    React.createElement('h3', { className: 'mb-0 fw-bold' }, 'Lỗi Hiển Thị Chi Tiết Trạm (Details Panel Error)')
                ),
                React.createElement('p', { className: 'lead' }, 'Đã xảy ra lỗi React khi hiển thị bảng chi tiết trạm. Chi tiết lỗi:'),
                React.createElement('pre', {
                    style: {
                        whiteSpace: 'pre-wrap',
                        background: 'rgba(0,0,0,0.85)',
                        padding: '20px',
                        borderRadius: '8px',
                        color: '#ffc107',
                        fontSize: '0.9rem',
                        fontFamily: 'monospace',
                        overflowX: 'auto',
                        border: '1px solid rgba(255,255,255,0.1)'
                    }
                },
                    this.state.error ? this.state.error.toString() : 'Lỗi không xác định',
                    '\n\nStack Trace:\n',
                    this.state.error ? this.state.error.stack : ''
                )
            );
        }
        return this.props.children;
    }
}
window.ErrorBoundary = ErrorBoundary;

// === SPLIT RENDER FUNCTIONS ===
function renderDashboard() {
    //console.log("[DEBUG] renderDashboard() triggered! deviceListNeedsUpdate:", deviceListNeedsUpdate, "detailsPanelNeedsUpdate:", detailsPanelNeedsUpdate, "selectedDeviceSerial:", globalState.selectedDeviceSerial);
    if (globalState.currentView !== 'dashboard') return;
    if (!deviceListNeedsUpdate && !detailsPanelNeedsUpdate) {
        //console.log("[DEBUG] renderDashboard() returned early because no update flags were set.");
        return;
    }

    const filteredDevices = getFilteredDevices();

    // Render Device List
    if (deviceListNeedsUpdate && deviceListRoot) {
        if (!window.DeviceList) {
            console.warn("[Main] window.DeviceList is undefined. Deferring render.");
            return;
        }
        ////console.log("[DEBUG] Rendering DeviceList sidebar...");
        deviceListRoot.render(
            React.createElement(window.DeviceList, {
                devices: filteredDevices,
                selectedDeviceSerial: globalState.selectedDeviceSerial,
                onSelect: handleSelectDevice,
                onDelete: handleDeleteDevice,
                searchTerm: globalState.searchTerm,
                onSearch: handleSearchChange,
                currentUser: globalState.currentUser
            })
        );
        deviceListNeedsUpdate = false;
    }

    // Render Details Panel
    if (detailsPanelNeedsUpdate && detailsPanelRoot) {
        ////console.log("[DEBUG] detailsPanelNeedsUpdate block entered! detailsPanelRoot exists.");
        if (!window.DetailsPanel) {
            console.warn("[Main] window.DetailsPanel is undefined. Deferring render.");
            return;
        }
        const selectedDevice = globalState.devices.find(d => String(d.serial) === String(globalState.selectedDeviceSerial));
        ////console.log("[DEBUG] selectedDevice resolved for DetailsPanel:", selectedDevice);

        if (!selectedDevice) {
            detailsPanelRoot.render(null);
            detailsPanelNeedsUpdate = false;
            updateStaticUI();
            return;
        }
        
        ////console.log("[DEBUG] Triggering detailsPanelRoot.render()...");
        detailsPanelRoot.render(
            React.createElement(ErrorBoundary, null,
                React.createElement(window.DetailsPanel, {
                    device: selectedDevice,
                    nmeaData: { ...currentNmeaData },
                    currentUser: globalState.currentUser,
                    onReset: handleResetDevice,
                    onDeployLicense: handleDeployLicense,
                    onProvision: handleProvisionDevice,
                    onConfigureChip: handleConfigureChip,
                    onStopAutoBase: handleStopAutoBase,
                    onReadBaseStatus: handleReadBaseStatus,
                    onApplyAutoProvince: handleApplyAutoProvince,
                    onConfigureService: handleConfigureService,
                    onLock: handleLockDevice,
                    onUnlock: handleUnlockDevice
                })
            )
        );
        detailsPanelNeedsUpdate = false;
    }

    updateStaticUI();
}

function renderMap() {
    if (!mapNeedsUpdate || !mapRoot) return;

    if (!window.AllStationsMap) {
        return;
    }

    mapRoot.render(
        React.createElement(window.AllStationsMap, {
            devices: globalState.devices,
            currentUser: globalState.currentUser
        })
    );
    mapNeedsUpdate = false;
}

function updateStaticUI() {
    const deviceCount = document.getElementById('device-count');
    if (deviceCount) deviceCount.textContent = globalState.devices.length;

    const userInfoEl = document.getElementById('user-info');
    if (userInfoEl && globalState.currentUser) {
        userInfoEl.textContent = `${globalState.currentUser.full_name || globalState.currentUser.username} (${globalState.currentUser.role.toUpperCase()})`;
    } else if (userInfoEl) {
        userInfoEl.textContent = ''; // Clear for guest
    }
}

// === MEMOIZED HANDLERS ===
let searchDebounceTimer = null;

const handleSearchChange = (newTerm) => {
    if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
    }
    globalState.searchTerm = newTerm;

    searchDebounceTimer = setTimeout(() => {
        deviceListNeedsUpdate = true;
        scheduleRender('high');
    }, 200);
};

function updateViewLayout(viewName, previousView) {
    if (viewName !== 'dashboard') {
        document.body.classList.remove('mobile-detail-open');
    }
    const hasPublicNavigation = ['homepage', 'network', 'blog', 'api-docs', 'station-detail'].includes(viewName);
    const publicShell = hasPublicNavigation || viewName === 'login';
    document.getElementById('public-navigation')?.classList.toggle('d-none', !hasPublicNavigation);
    document.body.classList.toggle('public-page-active', hasPublicNavigation);
    document.body.classList.toggle('landing-view-active', publicShell);
    document.body.classList.toggle('dashboard-fixed-layout', ['dashboard', 'map', 'subpage'].includes(viewName));

    document.getElementById('nav-dashboard')?.classList.toggle('active', viewName === 'dashboard');
    document.getElementById('nav-map')?.classList.toggle('active', viewName === 'map');

    const viewIds = {
        dashboard: 'view-dashboard',
        map: 'view-map',
        subpage: 'view-subpage',
        'station-detail': 'view-station-detail',
        homepage: 'view-homepage',
        network: 'view-network',
        login: 'view-login',
        blog: 'view-blog',
        'api-docs': 'view-api-docs',
    };
    const activeViewId = viewIds[viewName];
    if (!activeViewId) return;

    Object.values(viewIds).forEach(id => {
        document.getElementById(id)?.classList.toggle('d-none', id !== activeViewId);
    });
    document.querySelector('.navbar')?.classList.toggle('d-none', publicShell);
}

function refreshViewContent(viewName) {
    if (viewName === 'dashboard') {
        deviceListNeedsUpdate = true;
        detailsPanelNeedsUpdate = true;
        renderDashboard();
        return;
    }
    if (viewName !== 'map') return;
    mapNeedsUpdate = true;
    queueMapRender();
    setTimeout(() => {
        if (window.mapInstance) window.mapInstance.invalidateSize();
    }, 100);
}

function mountPublicPageRoot(route, props) {
    waitForGlobalComponent(route.component, 15000).then(component => {
        const root = window[route.rootName];
        if (!component || !root || globalState.currentView !== route.view) return;
        renderReactComponent(root, component, props, route.errorMessage);
    }).catch(error => console.error('Could not render the public page:', error));
}

let publicNetworkPending = true;

function syncPublicPageRoots(viewName) {
    const currentPath = window.location.pathname;
    const blogPath = currentPath.startsWith('/blog') ? currentPath.split('/').pop() : 'blog';
    const stationDevice = globalState.devices.find(device => device.serial === globalState.selectedDeviceSerial)
        || globalState.devices[0];
    const routes = [
        {
            view: 'homepage', rootName: 'homepageRoot', component: 'HomePageEnterprise',
            props: { devices: globalState.devices, networkSummary: globalState.publicNetworkSummary },
            errorMessage: 'Homepage component is not loaded',
        },
        {
            view: 'network', rootName: 'baseNetworkRoot', component: 'BaseNetwork',
            props: { devices: globalState.devices, networkSummary: globalState.publicNetworkSummary, pending: publicNetworkPending },
            errorMessage: 'Network page is not loaded',
        },
        {
            view: 'login', rootName: 'baseLoginRoot', component: 'BaseLogin',
            props: {}, errorMessage: 'Login component is not loaded',
        },
        {
            view: 'blog', rootName: 'blogRoot', component: 'BlogSystem',
            props: { slug: currentPath.startsWith('/blog') && blogPath !== 'blog' ? blogPath : null },
            errorMessage: 'Blog component is not loaded',
        },
        {
            view: 'station-detail', rootName: 'enterpriseDetailRoot', component: 'EnterpriseStationDetail',
            props: stationDevice ? { device: stationDevice } : null,
            errorMessage: 'Station detail component is not loaded',
        },
        {
            view: 'api-docs', rootName: 'apiDocsRoot', component: 'ApiDocs',
            props: {}, errorMessage: 'API docs component is not loaded',
        },
    ];

    routes.forEach(route => {
        const root = window[route.rootName];
        if (!root) return;
        if (route.view !== viewName) {
            root.render(null);
            return;
        }
        if (route.props) mountPublicPageRoot(route, route.props);
    });

    if (viewName !== 'dashboard') {
        if (deviceListRoot !== undefined && deviceListRoot) deviceListRoot.render(null);
        if (detailsPanelRoot !== undefined && detailsPanelRoot) detailsPanelRoot.render(null);
    }
    if (viewName !== 'map' && mapRoot !== undefined && mapRoot) mapRoot.render(null);
}

window.switchView = function (viewName) {
    const previousView = globalState.currentView;
    globalState.currentView = viewName;
    updateViewLayout(viewName, previousView);
    refreshViewContent(viewName);
    syncPublicPageRoots(viewName);
    setTimeout(() => window.dispatchEvent(new Event('resize')), 100);
};

// Toggle auth-related buttons (login / logout / back) based on token and current view
function updateAuthButtons() {
    const token = localStorage.getItem('access_token') || sessionStorage.getItem('access_token');
    const loginBtn = document.getElementById('login-btn');
    const logoutBtn = document.getElementById('logout-btn');
    const backBtn = document.getElementById('back-home-btn');

    if (loginBtn) {
        if (token) loginBtn.classList.add('d-none'); else loginBtn.classList.remove('d-none');
    }
    if (logoutBtn) {
        if (token) logoutBtn.classList.remove('d-none'); else logoutBtn.classList.add('d-none');
    }

    // Back button visible on map and station-detail views for public users
    const isMapView = globalState.currentView === 'map' || window.location.search.includes('view=map');
    if (backBtn) {
        if (isMapView) backBtn.classList.remove('d-none'); else backBtn.classList.add('d-none');
    }
}

// Wire auth buttons if present
document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target) return;
    if (target.id === 'login-btn' || target.closest?.('#login-btn')) {
        e.preventDefault();
        softGoHome();
    }
    if (target.id === 'back-home-btn' || target.closest?.('#back-home-btn')) {
        e.preventDefault();
        window.switchView('homepage');
    }
});

function hasDeviceData(value) {
    return Boolean(value && typeof value === 'object' && Object.keys(value).length > 0);
}

function hasOwnDeviceField(device, field) {
    return Object.hasOwn(device || {}, field);
}

function normalizeDeviceOfflineSince(device, existingDevice) {
    if (!hasOwnDeviceField(device, 'status') || hasOwnDeviceField(device, 'offline_since')) return;
    const nextStatus = String(device.status || '').toLowerCase();
    const previousStatus = String(existingDevice.status || '').toLowerCase();
    if (nextStatus !== 'offline') {
        device.offline_since = null;
        return;
    }
    device.offline_since = previousStatus === 'offline'
        ? (existingDevice.offline_since ?? null)
        : (Number(device.server_received_at || device.timestamp || 0) || Math.floor(Date.now() / 1000));
}

function preserveExistingDeviceConfiguration(device, existingDevice) {
    if (!existingDevice) return;
    if ((!device.detected_chip_type || device.detected_chip_type === 'UNKNOWN')
        && existingDevice.detected_chip_type && existingDevice.detected_chip_type !== 'UNKNOWN') {
        device.detected_chip_type = existingDevice.detected_chip_type;
    }
    if (!device.name && existingDevice.name) device.name = existingDevice.name;
    if ((!hasOwnDeviceField(device, 'base_config') || !hasDeviceData(device.base_config))
        && hasDeviceData(existingDevice.base_config)) {
        device.base_config = existingDevice.base_config;
    }

    const unsyncedAgentConfig = device.status_revision > 0 && device.is_synced === false;
    const missingServiceConfig = !hasOwnDeviceField(device, 'service_config') || !hasDeviceData(device.service_config);
    if ((unsyncedAgentConfig || missingServiceConfig) && hasDeviceData(existingDevice.service_config)) {
        // Keep the backend's desired configuration available for repair.
        // An out-of-sync agent may report only a truncated deployment.
        device.service_config = existingDevice.service_config;
    } else if (hasDeviceData(existingDevice.service_config) && hasDeviceData(device.service_config)) {
        device.service_config = { ...existingDevice.service_config, ...device.service_config };
    }
    if (device.is_provisioned === undefined && existingDevice.is_provisioned !== undefined) {
        device.is_provisioned = existingDevice.is_provisioned;
    }
}

function normalizeDeviceResetConfig(device) {
    if (!['rebooting_for_reset', 'unprovisioned'].includes(device.status)) return;
    if (!hasOwnDeviceField(device, 'base_config') || !device.base_config || typeof device.base_config !== 'object') {
        device.base_config = {};
    }
    if (!hasOwnDeviceField(device, 'service_config') || !device.service_config || typeof device.service_config !== 'object') {
        device.service_config = {};
    }
}

function getNormalizedNtripServer(key, stats, rawStatus, streamState) {
    const rawServer = rawStatus[key];
    const serverStatus = rawServer && typeof rawServer === 'object' ? rawServer : {};
    const hasStatsBps = hasOwnDeviceField(stats, `${key}_bps`) && stats[`${key}_bps`] != null;
    const hasStatusBps = hasOwnDeviceField(serverStatus, 'bps') || hasOwnDeviceField(rawStatus, `${key}_bps`);
    const hasConnection = typeof rawServer === 'boolean' || typeof serverStatus.connected === 'boolean';
    if (!hasStatsBps && !hasStatusBps && !hasConnection) return null;

    const rawBps = hasStatsBps ? stats[`${key}_bps`] : (serverStatus.bps ?? rawStatus[`${key}_bps`] ?? 0);
    const parsedBps = Number(rawBps);
    const bps = Number.isFinite(parsedBps) ? Math.max(0, parsedBps) : 0;
    const reportedConnected = typeof rawServer === 'boolean' ? rawServer : serverStatus.connected;
    const connected = reportedConnected === true || bps > 0;
    const normalizedServer = { ...serverStatus, connected, bps };
    const liveStream = streamState[key];
    if (liveStream && typeof liveStream === 'object') {
        for (const stateKey of ['enabled', 'on_demand', 'active', 'can_push', 'sleep', 'mountpoint']) {
            if (hasOwnDeviceField(liveStream, stateKey)) normalizedServer[stateKey] = liveStream[stateKey];
        }
    }
    return { normalizedServer, hasBps: hasStatsBps || hasStatusBps, bps, connected };
}

function normalizeNtripStats(device) {
    const stats = device.ntrip_stats && typeof device.ntrip_stats === 'object' ? device.ntrip_stats : {};
    const rawStatus = device.ntrip_status && typeof device.ntrip_status === 'object' ? device.ntrip_status : {};
    const streamState = device.ntrip_stream_state && typeof device.ntrip_stream_state === 'object' ? device.ntrip_stream_state : {};
    const normalizedStatus = { ...rawStatus };
    let hasServerBps = false;
    let totalBps = 0;
    let anyServerConnected = false;

    for (const serverNumber of [1, 2]) {
        const key = `server${serverNumber}`;
        const normalized = getNormalizedNtripServer(key, stats, rawStatus, streamState);
        if (!normalized) continue;
        normalizedStatus[key] = normalized.normalizedServer;
        hasServerBps ||= normalized.hasBps;
        totalBps += normalized.bps;
        anyServerConnected ||= normalized.connected;
    }

    if (Object.keys(normalizedStatus).length) device.ntrip_status = normalizedStatus;
    const inputBps = Number(stats.rtcm_input_bps ?? stats.rtcm_in_bps ?? 0);
    device.rtcm_input_bps = Number.isFinite(inputBps) ? Math.max(0, inputBps) : 0;
    if (hasServerBps) device.bps = totalBps;
    if (typeof device.ntrip_connected !== 'boolean' && (hasServerBps || anyServerConnected)) {
        device.ntrip_connected = anyServerConnected;
    }
}

function normalizeDeviceNtripStatus(device, existingDevice) {
    if (device.status === 'offline') {
        device.bps = 0;
        device.ntrip_connected = false;
        device.ntrip_status = {
            server1: { connected: false, bps: 0 },
            server2: { connected: false, bps: 0 },
        };
        return;
    }
    if (device.ntrip_stats) {
        normalizeNtripStats(device);
        return;
    }
    if (existingDevice?.ntrip_status && existingDevice.bps > 0) {
        device.ntrip_stats = existingDevice.ntrip_stats;
        device.ntrip_status = existingDevice.ntrip_status;
        device.bps = existingDevice.bps;
        if (typeof device.ntrip_connected !== 'boolean') device.ntrip_connected = existingDevice.ntrip_connected;
        return;
    }
    if (device.ntrip_status) return;
    device.ntrip_status = {
        server1: { connected: false, bps: 0 },
        server2: { connected: false, bps: 0 },
    };
    device.bps = 0;
    if (typeof device.ntrip_connected !== 'boolean') device.ntrip_connected = false;
}

function normalizeRealtimeDevice(device, existingDevice) {
    if (existingDevice) {
        normalizeDeviceOfflineSince(device, existingDevice);
        preserveExistingDeviceConfiguration(device, existingDevice);
    }
    normalizeDeviceResetConfig(device);
    normalizeDeviceNtripStatus(device, existingDevice);
    if (device.is_synced === undefined) device.is_synced = true;
}

function mergeRealtimeDevice(device, existingDevice, deviceMap) {
    if (!existingDevice) {
        deviceMap.set(device.serial, { ...device, last_update_local: Date.now() });
        return { hasChanges: true, hasStatusChanges: false, hasStructuralChanges: true };
    }

    let hasChanges = false;
    let hasStatusChanges = false;
    for (const key in device) {
        const nextValue = device[key];
        const previousValue = existingDevice[key];
        if (nextValue && typeof nextValue === 'object') {
            if (JSON.stringify(nextValue) === JSON.stringify(previousValue)) continue;
            hasChanges = true;
            break;
        }
        if (nextValue === previousValue) continue;
        hasChanges = true;
        hasStatusChanges = key === 'status' || key === 'name';
        break;
    }
    if (hasChanges) {
        deviceMap.set(device.serial, { ...existingDevice, ...device, last_update_local: Date.now() });
    }
    return { hasChanges, hasStatusChanges, hasStructuralChanges: false };
}

function publishRealtimeDeviceChanges(deviceMap, changes) {
    if (!changes.hasChanges) return;
    globalState.devices = Array.from(deviceMap.values());
    globalState.stateVersion++; // Trigger cache refresh in getFilteredDevices.
    if (changes.hasStructuralChanges || changes.hasStatusChanges) lastSearchTerm = null;
    deviceListNeedsUpdate = true;
    mapNeedsUpdate = true;
    scheduleRender(globalState.currentView === 'dashboard' ? 'high' : 'low');
}

function updateGlobalDevices(newDeviceData, replace = false) {
    const devicesToAddOrUpdate = (Array.isArray(newDeviceData) ? newDeviceData : [newDeviceData])
        .filter(device => device && !/^PI_/i.test(String(device.serial || '').trim()));
    const incomingSerials = new Set(devicesToAddOrUpdate.map(device => device.serial));
    for (const device of globalState.devices.slice()) {
        if (/^PI_/i.test(String(device.serial || '').trim()) || (replace && !incomingSerials.has(device.serial))) {
            removeDeviceFromList(device.serial);
        }
    }

    const deviceMap = new Map(globalState.devices.map(device => [device.serial, device]));
    const changes = { hasChanges: false, hasStatusChanges: false, hasStructuralChanges: false };
    for (const device of devicesToAddOrUpdate) {
        if (!device?.serial) continue;
        const existingDevice = deviceMap.get(device.serial);
        normalizeRealtimeDevice(device, existingDevice);
        const result = mergeRealtimeDevice(device, existingDevice, deviceMap);
        changes.hasChanges ||= result.hasChanges;
        changes.hasStatusChanges ||= result.hasStatusChanges;
        changes.hasStructuralChanges ||= result.hasStructuralChanges;
    }
    publishRealtimeDeviceChanges(deviceMap, changes);
}

function handleSelectDevice(serial) {
    if (window.matchMedia?.('(max-width: 767.98px)').matches) {
        document.body.classList.add('mobile-detail-open');
        window.scrollTo({ top: 0, behavior: 'auto' });
    }
    if (globalState.selectedDeviceSerial === serial) return;

    globalState.selectedDeviceSerial = serial;
    currentNmeaData = { gga: null, gsa: null, satellites: {} };

    detailsPanelNeedsUpdate = true;
    scheduleRender('high');
}
window.selectDashboardDevice = handleSelectDevice;

function selectDeviceFromDashboardQuery() {
    const params = new URLSearchParams(window.location.search);
    const requestedSerial = params.get('station') || params.get('serial') || params.get('device');
    if (!requestedSerial) return false;

    const normalized = requestedSerial.trim().toLowerCase();
    const device = globalState.devices.find(d =>
        String(d.serial || '').toLowerCase() === normalized ||
        String(d.name || '').toLowerCase() === normalized
    );
    if (!device) {
        console.warn('[Routing] Station query did not match a loaded device:', requestedSerial);
        return false;
    }

    globalState.selectedDeviceSerial = device.serial;
    currentNmeaData = { gga: null, gsa: null, satellites: {} };
    deviceListNeedsUpdate = true;
    detailsPanelNeedsUpdate = true;
    switchView('dashboard');
    if (window.matchMedia?.('(max-width: 767.98px)').matches) {
        document.body.classList.add('mobile-detail-open');
    }
    return true;
}

// ===============================================================================
// === EVENT HANDLERS ===
// ===============================================================================

async function handleRenameDevice(serial, newName) {
    if (!newName?.trim()) {
        showError('Tên trạm không được để trống!');
        return;
    }

    try {
        const response = await apiFetch(`/api/devices/${serial}/name`, {
            method: 'PUT',
            body: JSON.stringify({ name: newName })
        });

        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.detail || 'Đổi tên thất bại');
        }

        updateGlobalDevices({ serial: serial, name: newName });
        showSuccess(`Đã đổi tên thành công: "${newName}"`);

    } catch (e) {
        showError(`Lỗi đổi tên: ${e.message}`);
    }
}
window.handleRenameDevice = handleRenameDevice;

async function handleRenameSerial(oldSerial, newSerial) {
    try {
        const response = await apiFetch(`/api/devices/${encodeURIComponent(oldSerial)}/serial`, {
            method: 'PUT',
            body: JSON.stringify({ new_serial: newSerial })
        });

        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.detail || 'Đổi serial thất bại');
        }

        globalState.selectedDeviceSerial = newSerial;
        showSuccess(`Đã đổi serial thành công: "${newSerial}". Đang làm mới danh sách...`);
        await loadInitialDevices();
        deviceListNeedsUpdate = true;
        detailsPanelNeedsUpdate = true;
        scheduleRender('high');

    } catch (e) {
        showError(`Lỗi đổi serial: ${e.message}`);
    }
}
window.handleRenameSerial = handleRenameSerial;

function removeDeviceFromList(serial) {
    pendingStatusUpdates.delete(serial);
    lastStatusMetaBySerial.delete(serial);
    globalState.devices = globalState.devices.filter(device => device.serial !== serial);
    if (globalState.selectedDeviceSerial === serial) globalState.selectedDeviceSerial = null;
    globalState.stateVersion++;
    lastSearchTerm = '';
    deviceListNeedsUpdate = true;
    detailsPanelNeedsUpdate = true;
    mapNeedsUpdate = true;
    scheduleRender('high');
}

async function handleDeleteDevice(serial, name) {
    const ok = await window.CorsUI.confirmAction({
        title: 'Xóa trạm',
        message: `Xóa trạm ${name || serial} khỏi danh sách quản trị? Thao tác này không reset thiết bị.`,
        confirmText: 'Xóa',
        cancelText: 'Hủy',
        tone: 'danger'
    });
    if (!ok) return;

    try {
        const response = await apiFetch(`/api/devices/${encodeURIComponent(serial)}`, { method: 'DELETE' });

        if (response.ok || response.status === 404) {
            removeDeviceFromList(serial);
            showSuccess(response.status === 404
                ? 'Trạm không còn trên máy chủ. Đã cập nhật danh sách.'
                : `Đã xóa trạm '${name || serial}' khỏi danh sách`);
        } else {
            const error = await response.json();
            throw new Error(error.detail || 'Xóa thất bại');
        }
    } catch (error) {
        showError(`Không thể xóa: ${error.message}`);
    }
}

async function handleResetDevice(serial) {
    try {
        await apiFetch(`/api/devices/${serial}/reset`, { method: 'POST' });
        showSuccess(`Đã gửi lệnh khởi động lại đến thiết bị. Giao diện sẽ tự cập nhật.`);
    } catch (error) {
        showError(`Không thể gửi lệnh khởi động lại: ${error.message}`);
        throw error;
    }
}

async function handleDeployLicense(serial, licenseKey) {
    try {
        await apiFetch(`/api/devices/${serial}/command`, {
            method: 'POST',
            body: JSON.stringify({ command: 'DEPLOY_LICENSE', payload: { license_key: licenseKey } })
        });
        showSuccess('Đã gửi license! Chờ thiết bị khởi động lại...');
    } catch (e) {
        showError(`Lỗi gửi license: ${e.message}`);
        throw e;
    }
}

async function handleProvisionDevice(serial, newName) {
    try {
        const response = await apiFetch(`/api/devices/${serial}/command`, {
            method: 'POST',
            body: JSON.stringify({ command: 'PROVISION_DEVICE', payload: { name: newName } })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.detail || 'Không lưu được tên trạm.');
        updateGlobalDevices({serial, name: result.name || newName});
        showSuccess('Đã gửi lệnh kích hoạt! Giao diện sẽ tự cập nhật.');
    } catch (e) {
        showError(`Lỗi kích hoạt: ${e.message}`);
        throw e;
    }
}

async function handleConfigureChip(serial, payload) {
    try {
        const response = await apiFetch(`/api/devices/${serial}/configure-chip`, {
            method: 'POST',
            timeoutMs: 60000,
            body: JSON.stringify({ command: 'CONFIGURE_CHIP', payload: payload })
        }, 0);
        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            throw new Error(err.detail || 'Cau hinh chip that bai');
        }
        const result = await response.json().catch(() => ({}));
        const existingDev = (window.devices || []).find(d => d.serial === serial);
        const existingBase = existingDev?.base_config || {};
        updateGlobalDevices({
            serial,
            base_config: {
                ...existingBase,
                ...payload?.params,
                gnss_options: payload?.params?.gnss_options || existingBase.gnss_options,
                ...(payload?.auto_cors?.source_mode ? {auto_cors_source_mode: payload.auto_cors.source_mode} : {}),
                sensor_type: payload?.sensor_type,
                mode: payload?.mode
            },
            ...(payload?.params?.base_setup_method !== 'AUTO_CORS' ? {
                auto_base_progress: {},
                last_raw_gga: null
            } : {})
        });
        showSuccess(result.auto_cors_selection === 'awaiting_gga'
            ? 'Đã chuyển ESP32 sang Rover. Backend đang chờ vị trí GNSS để chọn CORS gần nhất.'
            : 'Đã gửi cấu hình GNSS! Giao diện sẽ tự cập nhật.');
    } catch (e) {
        showError(`Lỗi cấu hình chip: ${e.message}`);
        throw e;
    }
}

async function handleStopAutoBase(serial) {
    try {
        const response = await apiFetch(`/api/devices/${serial}/command`, {
            method: 'POST',
            body: JSON.stringify({ command: 'STOP_AUTO_BASE', payload: {} })
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(typeof data.detail === 'string' ? data.detail : 'Không gửi được lệnh dừng.');
        }
        showSuccess('Đã gửi lệnh dừng; đang chờ thiết bị xác nhận.');
    } catch (e) {
        showError(`Lỗi dừng Auto Base: ${e.message}`);
        throw e;
    }
}

async function handleReadBaseStatus(serial) {
    const response = await apiFetch(`/api/devices/${serial}/command`, {
        method: 'POST',
        body: JSON.stringify({ command: 'CHECK_BASE_STATUS', payload: {} })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.detail || 'Không gửi được yêu cầu đọc receiver.');
    showSuccess('Đã gửi lệnh đọc; đang chờ receiver phản hồi.');
}

async function handleApplyAutoProvince(serial, provinceCode) {
    try {
        await apiFetch(`/api/devices/${serial}/command`, {
            method: 'POST',
            body: JSON.stringify({ command: 'APPLY_VN2000_PROVINCE', payload: { province_code: provinceCode } })
        });
        showSuccess(`Đã áp dụng lại ITRF->VN2000 theo tỉnh ${provinceCode}.`);
    } catch (e) {
        showError(`Lỗi áp dụng tỉnh VN2000: ${e.message}`);
        throw e;
    }
}

async function handleConfigureService(serial, payload) {
    try {
        const response = await apiFetch(`/api/devices/${serial}/configure-service`, {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        const result = await response.json();
        if (!response.ok && response.status !== 503) {
            throw new Error(result.detail || 'Lỗi không xác định');
        }
        // The endpoint saves before sending. Keep its saved intent in the form,
        // including when delivery fails, so old telemetry cannot undo the edit.
        const current = globalState.devices.find(device => device.serial === serial);
        const savedConfig = result.service_config || window.CorsDashboardShared.removeServiceServers(
            { ...current?.service_config, ...payload }, payload.removed_servers || []);
        delete savedConfig.removed_servers;
        if (current) current.service_config = savedConfig;
        const currentPolicy = current?.server_config_lock;
        const serverLock = result.server_config_lock || (currentPolicy && Object.keys(currentPolicy).length
            ? Object.fromEntries(Object.keys(currentPolicy).map(key => [key, key === "locked_servers" ? currentPolicy[key] : savedConfig[key]])) : currentPolicy);
        updateGlobalDevices({ serial, service_config: savedConfig, server_config_lock: serverLock, is_synced: false });
        if (response.status === 503) {
            showError('Đã lưu cấu hình nhưng chưa gửi được tới trạm. Bấm áp dụng lại.');
        } else {
            showSuccess('Đã lưu và gửi cấu hình dịch vụ! Thiết bị sẽ áp dụng sau giây lát.');
        }
        return { service_config: savedConfig, delivered: response.ok };
    } catch (e) {
        showError(`Lỗi cấu hình dịch vụ: ${e.message}`);
        throw e;
    }
}


async function handleLockDevice(serial) {
    const device = globalState.devices.find(item => item.serial === serial);
    if (!device) return;
    const config = device.service_config || {};
    const modal = document.createElement('dialog');
    modal.className = 'station-host-lock-dialog bg-dark text-light border border-secondary rounded-3';
    modal.setAttribute('aria-labelledby', 'host-lock-title');
    modal.innerHTML = `<form><div class="p-4"><h2 id="host-lock-title" class="h5">Khoá host / server</h2>
        <p class="text-secondary small">Bật nút gạt để khoá server: server bị khoá không gửi dữ liệu, dù cấu hình vẫn bật. Tắt nút gạt để mở khoá server đó. Người dùng không được sửa server bị khoá hoặc tắt server còn lại.</p>
        <div class="host-lock-servers"></div><p class="small text-secondary mt-3 mb-0">Khoá độc lập với nút Kích hoạt Server trong Dịch vụ.</p>
        <p class="host-lock-error text-danger mt-3 mb-0" role="alert"></p></div>
        <div class="d-flex justify-content-end gap-2 p-3 border-top border-secondary"><button type="button" class="btn btn-outline-secondary host-lock-cancel">Hủy</button><button type="submit" class="btn btn-warning">Lưu khoá host</button></div></form>`;
    const rows = modal.querySelector('.host-lock-servers');
    for (const sid of [1, 2]) {
        const label = document.createElement('label'); label.className = 'd-flex gap-3 align-items-center border border-secondary rounded p-3 mt-2';
        const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.setAttribute('role', 'switch'); checkbox.setAttribute('aria-label', `Khoá Server ${sid}`); checkbox.className = 'form-check-input flex-shrink-0'; checkbox.value = sid;
        checkbox.checked = window.CorsDashboardShared.getLockedServers(device).includes(sid);
        checkbox.style.margin = '0';
        label.classList.add('form-switch');
        const text = document.createElement('span');
        const title = document.createElement('strong'); title.className = 'd-block'; title.textContent = `Khoá Server ${sid}`;
        const serverHost = config[`serverhost${sid}`];
        const serverPort = config[`port${sid}`];
        const host = document.createElement('small'); host.className = 'text-secondary'; host.textContent = serverHost ? `${serverHost}:${serverPort || '—'}` : 'Chưa cấu hình host/cổng';
        text.append(title, host); label.append(checkbox, text); rows.append(label);
    }
    document.body.append(modal);
    modal.showModal();
    let busy = false;
    return new Promise(resolve => {
        modal.addEventListener('close', () => { modal.remove(); resolve(); });
        modal.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
        const cancel = modal.querySelector('.host-lock-cancel');
        cancel.addEventListener('click', () => modal.close());
        modal.querySelector('form').addEventListener('submit', async event => {
            event.preventDefault();
            if (busy) return;
            busy = true;
            const submit = modal.querySelector('[type="submit"]'); submit.disabled = true; cancel.disabled = true; submit.textContent = 'Đang lưu…';
            try {
                const locked_servers = [...rows.querySelectorAll('input:checked')].map(input => Number(input.value));
                const response = await apiFetch(`/api/devices/${encodeURIComponent(serial)}/lock`, { method: 'POST', body: JSON.stringify({locked_servers}) });
                const result = await response.json();
                if (!response.ok) throw new Error(result.detail || 'Không lưu được khoá host.');
                updateGlobalDevices({serial, server_config_lock: result.server_config_lock, service_config: result.service_config, is_synced: false});
                modal.close();
                showSuccess(result.delivered ? 'Đã gửi thay đổi khoá. Đang chờ trạm xác nhận.' : 'Đã lưu khoá host. Đang chờ trạm kết nối để áp dụng.');
            } catch (error) { modal.querySelector('.host-lock-error').textContent = error.message; }
            finally { busy = false; submit.disabled = false; cancel.disabled = false; submit.textContent = 'Lưu khoá host'; }
        });
    });
}

async function handleUnlockDevice(serial) {
    try {
        const response = await apiFetch(`/api/devices/${encodeURIComponent(serial)}/unlock`, { method: 'POST' });
        const result = await response.json();
        if (!response.ok) throw new Error(result.detail || 'Không mở được khoá host.');
        updateGlobalDevices({serial, server_config_lock: result.server_config_lock});
        showSuccess('Đã gửi yêu cầu mở khoá. Đang chờ trạm xác nhận.');
    } catch (e) { showError(`Lỗi mở khóa: ${e.message}`); throw e; }
}

// ===============================================================================
// === WEBSOCKET LOGIC                                                         ===
// ===============================================================================
function connectWebSocket() {
    if (window.ApiClient?.isSessionInvalidated?.() || !window.ApiClient?.hasToken?.()) return;
    if (ws && [WebSocket.OPEN, WebSocket.CONNECTING].includes(ws.readyState)) return;
    if (wsReconnectTimerId) {
        clearTimeout(wsReconnectTimerId);
        wsReconnectTimerId = null;
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let host = window.location.host;

    // 🔥 Force correct domain if hitting via legacy/monitoring host
    if (host.includes('monitoring.')) {
        host = 'base.aitogy.com';
    }

    if (window.ApiClient?.createAuthenticatedWebSocket) {
        ws = window.ApiClient.createAuthenticatedWebSocket('/ws/updates', host);
    } else {
        const wsUrl = `${protocol}//${host}/ws/updates`;
        ws = new WebSocket(wsUrl);
    }
    if (!ws) return;
    const socket = ws;

    ws.onopen = () => {
        if (ws !== socket) return;
        updateConnectionStatus(true);
        wsReconnectAttempts = 0;
        lastStatusMetaBySerial.clear();
        void refreshDashboardSnapshot(socket);
        //console.log('✓ WebSocket connected');
    };

    ws.onmessage = (event) => {
        if (ws !== socket) return;
        try {
            const message = JSON.parse(event.data);
            handleWebSocketMessage(message);
        } catch (e) {
            console.error('Error parsing WebSocket message:', e);
        }
    };

    ws.onerror = (error) => {
        if (ws !== socket) return;
        console.error('WebSocket error:', error);
        updateConnectionStatus(false);
    };

    ws.onclose = (event) => {
        if (ws !== socket) return;
        ws = null;
        updateConnectionStatus(false);

        if (window.ApiClient?.isAuthWebSocketClose?.(event)) {
            window.ApiClient.forceLogout('websocket_auth_failed');
            return;
        }
        if (window.ApiClient?.isSessionInvalidated?.() || !window.ApiClient?.hasToken?.()) return;

        const delay = Math.min(1000 * Math.pow(2, wsReconnectAttempts), 30000);
        wsReconnectAttempts = Math.min(wsReconnectAttempts + 1, MAX_RECONNECT_ATTEMPTS);
        wsReconnectTimerId = setTimeout(connectWebSocket, delay);
    };
}

async function refreshDashboardSnapshot(socket) {
    const revisions = new Map(lastStatusMetaBySerial);
    try {
        const response = await apiFetch('/api/devices', { cache: 'no-store' });
        if (!response.ok) throw new Error('Snapshot request failed');
        const devices = await response.json();
        if (ws !== socket || window.ApiClient?.isSessionInvalidated?.()) return;
        // A heartbeat received during the request takes precedence over its snapshot.
        enqueueStatusUpdate(devices.filter(device =>
            lastStatusMetaBySerial.get(device.serial) === revisions.get(device.serial)));
    } catch (error) {
        if (ws === socket && !window.ApiClient?.isSessionInvalidated?.()) {
            console.warn('Could not refresh station snapshot after reconnect:', error);
        }
    }
}

function resumeDashboardConnection() {
    if (document.hidden || window.ApiClient?.isSessionInvalidated?.() || !window.ApiClient?.hasToken?.()) return;
    if (wsReconnectTimerId) clearTimeout(wsReconnectTimerId);
    wsReconnectTimerId = null;
    const previous = ws;
    ws = null;
    if (previous) {
        try { previous.close(1000, 'page resumed'); } catch (_) {}
    }
    wsReconnectAttempts = 0;
    updateConnectionStatus(false);
    connectWebSocket();
}

document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resumeDashboardConnection();
});
window.addEventListener('online', resumeDashboardConnection);
window.addEventListener('pageshow', event => {
    if (event.persisted) resumeDashboardConnection();
});
let lastDashboardWakeCheck = Date.now();
setInterval(() => {
    const now = Date.now();
    if (now - lastDashboardWakeCheck > 30000) resumeDashboardConnection();
    lastDashboardWakeCheck = now;
}, 5000);

window.addEventListener('cors:session-expired', () => {
    if (wsReconnectTimerId) {
        clearTimeout(wsReconnectTimerId);
        wsReconnectTimerId = null;
    }
    if (ws && ws.readyState !== WebSocket.CLOSED) {
        try { ws.close(1000, 'session expired'); } catch (_) {}
    }
});

let lastSatelliteGcTs = 0;

function pruneStaleSatelliteEntries(now) {
    if (now - lastSatelliteGcTs <= 10000) return;
    lastSatelliteGcTs = now;
    const satellites = currentNmeaData.satellites;
    if (!satellites) return;

    let changed = false;
    Object.keys(satellites).forEach(key => {
        if (now - satellites[key].lastSeen <= 30000) return;
        delete satellites[key];
        changed = true;
    });
    if (changed && detailsPanelNeedsUpdate === false) requestDetailsPanelUpdate('low');
}

function storeSatelliteTelemetry(satellite, key, source, preservePosition = false) {
    const existing = currentNmeaData.satellites[key];
    const next = { ...existing, ...satellite, telemetry_source: source, lastSeen: Date.now() };
    if (!preservePosition || !existing) {
        currentNmeaData.satellites[key] = next;
        return;
    }

    const newAzimuth = Number(satellite.azimuth) || 0;
    const newElevation = Number(satellite.elevation) || 0;
    const hasNewPosition = newAzimuth !== 0 || newElevation !== 0;
    const hasOldPosition = existing && (Number(existing.azimuth) !== 0 || Number(existing.elevation) !== 0);
    if (!hasNewPosition && hasOldPosition) {
        next.azimuth = existing.azimuth;
        next.elevation = existing.elevation;
    }
    currentNmeaData.satellites[key] = next;
}

function mergeStatusSatelliteData(satellites) {
    Object.values(satellites || {}).forEach(satellite => {
        const key = satellite.id || `${satellite.talker || satellite.system || 'GN'}:${satellite.prn}`;
        const source = satellite.telemetry_source
            || (/^RTCM(?::|$)/i.test(String(satellite.id || satellite.talker || '')) ? 'rtcm' : 'nmea');
        storeSatelliteTelemetry(satellite, key, source);
    });
}

function updateSelectedStationStatus(statusSerial, data) {
    const isSelected = statusSerial === globalState.selectedDeviceSerial;
    const status = String(data?.status || '').toLowerCase();
    const stationIsUnavailable = ['offline', 'awaiting_license'].includes(status);
    if (isSelected && stationIsUnavailable) {
        const savedBaseCoords = currentNmeaData.base_coords;
        currentNmeaData = { gga: null, gsa: null, satellites: {} };
        if (savedBaseCoords) currentNmeaData.base_coords = savedBaseCoords;
        requestDetailsPanelUpdate('high');
    }
    if (isSelected && data.base_coords) {
        currentNmeaData.base_coords = data.base_coords;
        requestDetailsPanelUpdate('high');
    }
    if (!isSelected || !data.nmea_data || stationIsUnavailable) return;

    const nmea = data.nmea_data;
    if (nmea.gga) currentNmeaData.gga = nmea.gga;
    if (nmea.gsa) currentNmeaData.gsa = nmea.gsa;
    if (nmea.base_coords) currentNmeaData.base_coords = nmea.base_coords;
    mergeStatusSatelliteData(nmea.satellites);
    requestDetailsPanelUpdate('high');
}

function handleStatusUpdateMessage(serial, data) {
    const incomingSerial = serial || data?.serial;
    const normalizedSerial = String(incomingSerial || '').trim().toUpperCase();
    const knownDevice = globalState.devices.find(device =>
        String(device.serial || '').trim().toUpperCase() === normalizedSerial
    );
    const statusSerial = knownDevice?.serial || incomingSerial;
    if (data && statusSerial) data.serial = statusSerial;

    // The backend scopes station updates by the user's visible serials.
    const userRole = String(globalState.currentUser?.role || '').toLowerCase();
    if (['coordinator', 'viewer'].includes(userRole) && !knownDevice) return;
    if (data?.timestamp) {
        const agentTimestamp = Number(data.agent_timestamp);
        const serverReceivedAt = Number(data.server_received_at);
        data.measured_latency = Number.isFinite(agentTimestamp) && agentTimestamp > 0
            && Number.isFinite(serverReceivedAt) && serverReceivedAt > 0
            ? Math.max(0, serverReceivedAt - agentTimestamp)
            : Math.max(0, (Date.now() / 1000) - Number(data.timestamp));
    }
    enqueueStatusUpdate(data);
    updateSelectedStationStatus(statusSerial, data);
}

function handleVisitorUpdate(count) {
    const visitorEl = document.getElementById('live-visitors-count');
    if (!visitorEl || lastVisitorCount === count) return;
    lastVisitorCount = count;
    visitorEl.textContent = count;
    visitorEl.style.color = '#ffffff';
    visitorEl.style.textShadow = '0 0 15px #ffffff';
    if (visitorPulseTimerId) clearTimeout(visitorPulseTimerId);
    visitorPulseTimerId = setTimeout(() => {
        visitorEl.style.color = '#ff00ff';
        visitorEl.style.textShadow = 'none';
        visitorPulseTimerId = null;
    }, 300);
}

function updateTrackedSatellites(activeSats) {
    if (!activeSats || !currentNmeaData.satellites) return;
    Object.values(currentNmeaData.satellites).forEach(satellite => {
        satellite.isTracking = activeSats.includes(satellite.prn);
    });
}

function handleNmeaUpdateMessage(data) {
    if (data.type === 'GSA') {
        currentNmeaData.gsa = { ...data, received_at: Date.now() / 1000 };
        updateTrackedSatellites(data.active_sats);
    } else if (data.type === 'GSV' && data.satellites) {
        data.satellites.forEach(satellite => {
            const key = satellite.id || `${satellite.talker || satellite.system || 'GN'}:${satellite.prn}`;
            storeSatelliteTelemetry(satellite, key, 'nmea');
        });
    } else if (data.type === 'GGA') {
        currentNmeaData.gga = { ...data, received_at: Date.now() / 1000 };
    } else if (data.type === 'GST') {
        currentNmeaData.gst = { ...data, received_at: Date.now() / 1000 };
    } else {
        return;
    }
    requestDetailsPanelUpdate('high');
}

function handleRtcmSignalUpdate(serial, incomingData) {
    const data = incomingData || {};
    const satellites = Array.isArray(data.satellites) ? data.satellites : [];
    const device = globalState.devices.find(item => item.serial === serial);
    if (device && data.packets && !Array.isArray(data.packets)) device.rtcm_stats = data.packets;
    if (data.base_coords) currentNmeaData.base_coords = data.base_coords;
    currentNmeaData.rtcm = {
        packets: data.packets || {}, errors: data.errors || 0,
        bufferedBytes: data.bufferedBytes || 0, lastSeen: Date.now(),
    };
    requestDetailsPanelUpdate('high');
    satellites.forEach(satellite => {
        const key = satellite.id || `RTCM:${satellite.system || 'un'}:${satellite.prn}`;
        storeSatelliteTelemetry(satellite, key, 'rtcm', true);
    });
}

function handleWebSocketMessage(message) {
    const { type, data, serial, count } = message;
    pruneStaleSatelliteEntries(Date.now());

    if (type === 'status_update') return handleStatusUpdateMessage(serial, data);
    if (type === 'user_assignment_updated') {
        if (data.user_id === globalState.currentUser?.id) window.location.reload();
        return;
    }
    if (type === 'device_deleted') {
        const existed = globalState.devices.some(device => device.serial === serial);
        removeDeviceFromList(serial);
        if (existed) showSuccess('Một trạm đã được xóa khỏi danh sách.');
        return;
    }
    if (type === 'visitor_update') return handleVisitorUpdate(count);
    if (type === 'nmea_update' && serial === globalState.selectedDeviceSerial) {
        return handleNmeaUpdateMessage(data);
    }
    if (type === 'rtcm_signal_update' && serial === globalState.selectedDeviceSerial) {
        return handleRtcmSignalUpdate(serial, data);
    }
    if (type === 'activity_log_event') window.logActivity(data.type, data.message, data.icon);
}

// ===============================================================================
// === UTILITIES                                                               ===
// ===============================================================================

async function apiFetch(url, options = {}, retries = 3) {
    if (window.ApiClient?.apiFetch) {
        return window.ApiClient.apiFetch(url, options, retries);
    }
    const token = localStorage.getItem('access_token') || sessionStorage.getItem('access_token');
    const headers = { 'Content-Type': 'application/json', ...options.headers };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    try {
        const response = await fetch(url, { ...options, headers, signal: controller.signal });
        clearTimeout(timeoutId);

        if (response.status === 401) {
            if (typeof NavigationManager !== 'undefined') {
                NavigationManager.forceLogout();
            } else {
                localStorage.removeItem('access_token');
                sessionStorage.removeItem('access_token');
                softGoHome();
            }
            throw new Error('Unauthorized');
        }

        if (response.status >= 500 && retries > 0) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            return apiFetch(url, options, retries - 1);
        }

        return response;
    } catch (error) {
        clearTimeout(timeoutId);
        if (error.name === 'AbortError' && retries > 0) {
            return apiFetch(url, options, retries - 1);
        }
        updateConnectionStatus(false);
        throw error;
    }
}

function removeDeviceLocal(serial) {
    const initialLength = globalState.devices.length;
    globalState.devices = globalState.devices.filter(d => d.serial !== serial);

    if (globalState.selectedDeviceSerial === serial) {
        globalState.selectedDeviceSerial = null;
    }

    if (globalState.devices.length < initialLength) {
        lastSearchTerm = '';
        deviceListNeedsUpdate = true;
        detailsPanelNeedsUpdate = true;
        scheduleRender('high');
    }
}

function showToast(message, type) {
    window.CorsUI.showToast(type, message);
}

window.logActivity = function (type, message, icon) {
    const event = new CustomEvent('activity-log', {
        detail: { type, message, icon, timestamp: Date.now() }
    });
    window.dispatchEvent(event);
};

function showSuccess(message) {
    showToast(message, 'success');
    window.logActivity('success', message, '✅');
}

function showError(message) {
    const userMessage = (typeof message === 'string' && (message.includes('NetworkError') || message.includes('fetch')))
        ? 'Lỗi kết nối mạng. Vui lòng kiểm tra internet.'
        : message;

    showToast(userMessage, 'danger');
    window.logActivity('error', userMessage, '❌');
}

function updateConnectionStatus(connected) {
    const pill = document.getElementById('connection-status-pill');
    if (!pill) return;
    const dot = pill.querySelector('.ops-connection-dot');
    if (dot) {
        dot.classList.toggle('online', Boolean(connected));
        dot.classList.toggle('offline', !connected);
    }
    const rawText = connected ? 'Đã kết nối' : 'Mất kết nối';
    const labelText = window.AppI18n?.translate ? window.AppI18n.translate(rawText) : rawText;
    const label = pill.querySelector('.ops-connection-label');
    if (label) {
        label.textContent = labelText;
    } else if (dot) {
        while (dot.nextSibling) dot.nextSibling.remove();
        pill.append(document.createTextNode(labelText));
    }
    pill.title = labelText;
}

function hasPermission(permission) {
    return globalState.currentUser?.permissions?.includes(permission);
}

async function loadCurrentUser() {
    try {
        const response = await apiFetch('/api/auth/me');
        if (response.ok) {
            globalState.currentUser = await response.json();
            window.APP_VERSION = globalState.currentUser.app_version || 'UNKNOWN';
        } else {
            throw new Error('Failed to load user info');
        }
    } catch (error) {
        console.debug('User bootstrap failed; continuing with public-page behavior:', error?.message);
        if (isMainPublicRoute()) return;
        localStorage.removeItem('access_token');
        sessionStorage.removeItem('access_token');
        softGoHome();
    }
}

async function loadInitialDevices() {
    try {
        const token = localStorage.getItem('access_token') || sessionStorage.getItem('access_token');
        const isPublicVisitor = !token;
        const apiUrl = isPublicVisitor ? '/api/public/map-stations' : '/api/map/stations';

        const response = await apiFetch(apiUrl);
        if (!response.ok) throw new Error('Failed to load devices');

        let devicesFromApi = await response.json();

        // Public endpoint returns lean station data; normalize to the shape expected by UI components.
        if (isPublicVisitor) {
            try {
                const summaryResponse = await apiFetch('/api/public/network-summary');
                if (summaryResponse.ok) {
                    globalState.publicNetworkSummary = await summaryResponse.json();
                }
            } catch (summaryError) {
                console.warn('Could not load public network summary:', summaryError);
            }

            devicesFromApi = (Array.isArray(devicesFromApi) ? devicesFromApi : []).map((d) => ({
                serial: d.serial,
                name: d.name,
                status: d.status,
                timestamp: d.timestamp,
                offline_since: d.offline_since,
                bps: d.bps || 0,
                ntrip_connected: !!d.ntrip_connected,
                ntrip_status: d.ntrip_status || null,
                service_config: d.service_config || {},
                detected_chip_type: d.detected_chip_type,
                is_provisioned: d.is_provisioned,
                is_mobile: d.is_mobile,
                base_config: {
                    coords: {
                        lat: d.lat,
                        lon: d.lon
                    }
                },
                system_info: d.system_info || {}
            }));
        } else {
            devicesFromApi = (Array.isArray(devicesFromApi) ? devicesFromApi : []).map((d) => ({
                ...d,
                base_config: { coords: { lat: d.lat, lon: d.lon, alt: d.alt } },
                system_info: d.system_info || {},
            }));
        }

        updateGlobalDevices(devicesFromApi, true);
    } catch (error) {
        if (error.message !== 'Unauthorized') {
            showError('Không thể tải danh sách trạm');
        }
    }
}

function setupUIbasedOnPermissions() {
    // === HIỂN THỊ WIDGET MONITORING CHO ADMIN ===
    const monitorWidget = document.getElementById('admin-monitoring-widget');
    if (monitorWidget) {
        if (globalState.currentUser?.role === 'admin') {
            monitorWidget.classList.remove('d-none');
        } else {
            monitorWidget.classList.add('d-none');
        }
    }
}

function setupEventListeners() {

    const mobileStationListBtn = document.getElementById('mobile-station-list-btn');
    if (mobileStationListBtn) {
        mobileStationListBtn.addEventListener('click', () => {
            document.body.classList.remove('mobile-detail-open');
            window.scrollTo({ top: 0, behavior: 'auto' });
        });
    }

}

// === ENTRY POINT ===
const PUBLIC_ROUTES = ['/', '/station/', '/network-status', '/coverage', '/blog', '/api/docs'];

function isPublicRoute(path) {
    return path === '/login' || PUBLIC_ROUTES.some(route => route === '/' ? path === '/' : path.startsWith(route));
}

function hasAccessToken() {
    return Boolean(localStorage.getItem('access_token') || sessionStorage.getItem('access_token'));
}

function redirectUnauthenticatedUser() {
    if (typeof NavigationManager !== 'undefined') {
        NavigationManager.forceLogout();
        return;
    }
    localStorage.removeItem('access_token');
    sessionStorage.removeItem('access_token');
    softGoHome();
}

function createPublicPageRoots() {
    const roots = [
        ['homepage-root', 'homepageRoot'],
        ['base-network-root', 'baseNetworkRoot'],
        ['base-login-root', 'baseLoginRoot'],
        ['enterprise-detail-root', 'enterpriseDetailRoot'],
        ['blog-root', 'blogRoot'],
        ['api-docs-root', 'apiDocsRoot'],
    ];
    roots.forEach(([containerId, rootName]) => {
        const container = document.getElementById(containerId);
        if (container && !window[rootName]) window[rootName] = ReactDOM.createRoot(container);
    });
}

function createAuthenticatedPageRoots() {
    deviceListRoot = ReactDOM.createRoot(document.getElementById('device-list-root'));
    detailsPanelRoot = ReactDOM.createRoot(document.getElementById('details-panel-root'));
    const roots = [
        ['homepage-root', value => { window.homepageRoot = value; }],
        ['base-network-root', value => { window.baseNetworkRoot = value; }],
        ['base-login-root', value => { window.baseLoginRoot = value; }],
        ['enterprise-detail-root', value => { window.enterpriseDetailRoot = value; }],
        ['blog-root', value => { window.blogRoot = value; }],
        ['api-docs-root', value => { window.apiDocsRoot = value; }],
        ['map-root', value => { mapRoot = value; }],
    ];
    roots.forEach(([containerId, setRoot]) => {
        const container = document.getElementById(containerId);
        if (container) setRoot(ReactDOM.createRoot(container));
    });

    const modalContainer = document.createElement('div');
    document.body.appendChild(modalContainer);
    return ReactDOM.createRoot(modalContainer);
}

function loadModalComponents(modalRoot) {
    waitForGlobalComponent('CasterConfigModal', 30000).then(comp => {
        if (comp) renderReactComponent(modalRoot, comp, {}, 'Caster config modal is not loaded');
    }).catch(() => {});
    waitForGlobalComponent('CasterSourcesModal', 30000).then(comp => {
        if (!comp) return;
        const sourcesContainer = document.createElement('div');
        document.body.appendChild(sourcesContainer);
        const sourcesRoot = ReactDOM.createRoot(sourcesContainer);
        renderReactComponent(sourcesRoot, comp, {}, 'Caster sources modal is not loaded');
    }).catch(() => {});
}

function renderLandingAfterRefresh() {
    loadInitialDevices().then(() => {
        publicNetworkPending = false;
        if (globalState.currentView === 'network') syncPublicPageRoots('network');
        if (globalState.currentView === 'homepage' && window.homepageRoot && window.HomePageEnterprise) {
            renderReactComponent(window.homepageRoot, window.HomePageEnterprise, {
                devices: globalState.devices,
                networkSummary: globalState.publicNetworkSummary,
            });
        }
    }).catch(error => console.warn('[Landing] Async station refresh failed:', error));
}

async function initializePublicRoute(currentPath) {
    createPublicPageRoots();
    if (currentPath === '/login') {
        document.title = 'Đăng nhập | Aitogy Base';
        switchView('login');
        return;
    } else if (currentPath === '/' || currentPath === '/network-status' || currentPath === '/coverage') {
        switchView(currentPath === '/' ? 'homepage' : 'network');
        dismissAppPreloader();
        renderLandingAfterRefresh();
    } else if (currentPath.startsWith('/blog')) {
        switchView('blog');
    } else if (currentPath.startsWith('/station/')) {
        await loadInitialDevices();
        const token = currentPath.split('/').pop();
        const device = resolveDeviceFromStationPath(token);
        if (device) globalState.selectedDeviceSerial = device.serial;
        switchView('station-detail');
        if (device) {
            const canonicalPath = buildPublicStationPath(device);
            if (window.location.pathname !== canonicalPath) window.history.replaceState({}, '', canonicalPath);
        }
    } else if (currentPath === '/api/docs') {
        switchView('api-docs');
    }
    dismissAppPreloader();
}

function initializeAuthenticatedRoute(currentPath) {
    let initialView = 'dashboard';
    if (currentPath.startsWith('/station/')) {
        const token = currentPath.split('/').pop();
        const device = resolveDeviceFromStationPath(token);
        if (device) {
            globalState.selectedDeviceSerial = device.serial;
            switchView('station-detail');
            const canonicalPath = buildPublicStationPath(device);
            if (window.location.pathname !== canonicalPath) window.history.replaceState({}, '', canonicalPath);
        }
    } else if (currentPath === '/network-status' || currentPath === '/coverage') {
        publicNetworkPending = false;
        switchView('network');
    } else if (currentPath.startsWith('/blog')) {
        switchView('blog');
        dismissAppPreloader();
        return '';
    } else if (currentPath === '/api/docs') {
        switchView('api-docs');
        dismissAppPreloader();
        return '';
    } else if (!selectDeviceFromDashboardQuery() && window.location.search.includes('view=map')) {
        initialView = 'map';
        switchView('map');
    } else {
        switchView('dashboard');
    }
    return initialView;
}

async function initializeAuthenticatedApp(currentPath) {
    await Promise.allSettled([loadCurrentUser(), loadInitialDevices()]);
    if (!globalState.currentUser) {
        console.warn('[Main] Failed to load current user, stopping authenticated init.');
        dismissAppPreloader();
        return;
    }

    setupUIbasedOnPermissions();
    setupEventListeners();
    updateAuthButtons();
    const modalRoot = createAuthenticatedPageRoots();
    loadModalComponents(modalRoot);
    window.fetchInitialDevices = loadInitialDevices;
    connectWebSocket();

    const initialView = initializeAuthenticatedRoute(currentPath);
    if (!initialView) return;
    window.renderBlog = (slug = null) => {
        if (window.blogRoot) renderReactComponent(window.blogRoot, window.BlogSystem, {slug}, 'Blog component is not loaded');
    };
    dismissAppPreloader();
}

async function initializeCorsApp() {
    const currentPath = window.location.pathname;
    const publicRoute = isPublicRoute(currentPath);
    const authenticated = hasAccessToken();
    if (currentPath === '/login' && authenticated) {
        window.location.replace('/');
        return;
    }
    if (!publicRoute && !authenticated) {
        redirectUnauthenticatedUser();
        return;
    }
    if (publicRoute && !authenticated) {
        await initializePublicRoute(currentPath);
        return;
    }
    await initializeAuthenticatedApp(currentPath);
}

const startCorsApp = async () => {
    try {
        await initializeCorsApp();
    } catch (error) {
        console.error('Could not initialize the dashboard:', error);
    }
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startCorsApp, { once: true });
else queueMicrotask(startCorsApp);

function publicMapStations(devices) {
    const inVietnam = ({ lat, lon }) => lat >= 8 && lat <= 24.5 && lon >= 102 && lon <= 110.5;
    const stations = [];
    for (const device of devices) {
        let coords = { lat: Number(device.lat), lon: Number(device.lon) };
        if (!inVietnam(coords)) coords = { lat: coords.lon, lon: coords.lat };
        if (!inVietnam(coords)) continue;
        const status = window.CorsDashboardShared?.getMapEffectiveStatus?.(device)
            || String(device.status || 'offline').toLowerCase();
        stations.push({ device, coords, status });
    }
    return stations;
}

function publicStationPopup({ device, coords, status }) {
    let label = 'Ngoại tuyến';
    if (status === 'sleep') label = 'Chế độ ngủ';
    else if (['online', 'streaming', 'starting'].includes(status)) label = 'Đang hoạt động';
    return `<strong translate="no">${escapeHtmlMain(device.name || device.serial)}</strong>
        <p class="small mb-0 mt-2">${label}</p>
        <p class="small text-secondary mb-0">${coords.lat.toFixed(5)}°, ${coords.lon.toFixed(5)}°</p>`;
}

let showPublicMap;
window.openPublicMap = function(trigger) {
    if (!showPublicMap) {
        const modalEl = document.getElementById('publicMapModal');
        const host = document.getElementById('publicMapContainer');
        const status = document.getElementById('publicMapStatus');
        if (!modalEl || !host || !status) return;

        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        let request;
        let renderer;
        let opener;
        const showStatus = (message, failed = false) => {
            if (failed) status.setAttribute('role', 'alert');
            else status.removeAttribute('role');
            status.textContent = message;
            status.hidden = false;
        };
        modalEl.addEventListener('shown.bs.modal', async () => {
            const controller = new AbortController();
            request = controller;
            showStatus('Đang tải bản đồ…');
            try {
                const response = await fetch('/api/public/map-stations', { signal: controller.signal });
                if (!response.ok) throw new Error('Could not load public stations');
                const devices = await response.json();
                if (controller.signal.aborted) return;
                const stations = publicMapStations(devices);
                const latitudes = stations.map(({ coords }) => coords.lat);
                const longitudes = stations.map(({ coords }) => coords.lon);
                renderer = window.createMapboxGlobeView();
                status.hidden = true;
                await renderer.attach(host, {
                    stations,
                    projection: 'mercator',
                    center: { lat: 16.2, lng: 106.3 },
                    zoom: 5,
                    stationPopup: publicStationPopup,
                    onReady: map => {
                        if (!stations.length) return;
                        map.fitBounds([
                            [Math.min(...longitudes), Math.min(...latitudes)],
                            [Math.max(...longitudes), Math.max(...latitudes)],
                        ], { padding: 56, maxZoom: 11, duration: 0 });
                    },
                    onFailure: ({ reason }) => {
                        renderer.detach();
                        renderer = null;
                        showStatus(reason, true);
                    },
                });
            } catch {
                if (!controller.signal.aborted) showStatus('Không tải được bản đồ trạm. Vui lòng thử lại.', true);
            }
        });
        modalEl.addEventListener('hide.bs.modal', () => {
            request?.abort();
            renderer?.detach();
            renderer = null;
        });
        modalEl.addEventListener('hidden.bs.modal', () => opener?.focus({ preventScroll: true }));
        showPublicMap = element => {
            opener = element ?? document.activeElement;
            modal.show(opener);
        };
    }
    showPublicMap(trigger);
};

// The browser uses the classic-script entry point; Node tests consume explicit exports.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        connectWebSocket, enqueueStatusUpdate, flushPendingStatusUpdates,
        handleDeleteDevice, handleStopAutoBase, handleWebSocketMessage, updateGlobalDevices,
    };
}
