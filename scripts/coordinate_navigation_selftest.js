// Run: node scripts/coordinate_navigation_selftest.js
const fs = require('node:fs');
const {installBrowserGlobals} = require('../cors_dashboard/tests/frontend/support/browser-globals.cjs');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const records = [];
const container = { innerHTML: '' };
const publicHost = { innerHTML: '' };
const navElements = new Map([['main-nav', container], ['public-navigation', publicHost]]);
const context = {
    window: { location: { pathname: '/coordinates', search: '' } },
    document: { readyState: 'loading', addEventListener() {}, getElementById: id => navElements.get(id) ?? null },
    URLSearchParams, console,
};
const restore = installBrowserGlobals(context);
try {
    require('../cors_dashboard/src/js/nav-manager.js');
    const nav = context.window.NavigationManager;
    nav.addGroup = (_, name) => records.push({ group: name });
    nav.addNavItem = (_, item) => records.push(item);
    nav.detectCurrentPage();
    assert.equal(nav.currentPage, 'coordinates');
    assert.equal(nav.isPublicRoute('/coordinates'), false);
    for (const user of [{ role: 'viewer' }, { role: 'admin' }, { role: 'coordinator', can_create_users: true }]) {
        records.length = 0;
        nav.currentUser = user;
        nav.renderNavigation();
        assert.equal(records.at(-2).group, 'Công cụ');
        assert.equal(records.at(-1).id, 'coordinates');
        assert.equal(records.at(-1).active, true);
        assert.equal(records.filter(item => item.id === 'coordinates').length, 1);
        assert(records.findIndex(item => item.id === 'dashboard') < records.findIndex(item => item.id === 'coordinates'));
        if (user?.role === 'admin') for (const id of ['operations', 'security', 'api-keys', 'users', 'rovers']) assert(records.some(item => item.id === id), id);
        else assert(!records.some(item => item.id === 'security'));
    }
    const html = fs.readFileSync(path.join(root, 'cors_dashboard/frontend/coordinates.html'), 'utf8');
    const view = fs.readFileSync(path.join(root, 'cors_dashboard/src/js/coordinate-view.js'), 'utf8');
    nav.renderPublicNavigation();
    assert(!publicHost.innerHTML.includes('href="/coordinates"'), 'Public navigation must not expose Tools');
    for (const route of ['/network-status', '/blog', '/api/docs']) {
        assert(publicHost.innerHTML.includes(`href="${route}"`));
    }
    assert(html.includes('id="main-nav"'), 'Coordinates uses authenticated admin navbar');
    assert(!html.includes('id="public-navigation"'));
    assert(view.includes('CoordinateToolShell'));
    assert(html.includes('id="coordinate-root"'));
    assert(html.indexOf('coordinate-view.min.js') < html.indexOf('nav-manager.min.js'));
    assert(!html.includes('<form'), 'Coordinate UI is rendered by JS');
    assert(html.includes('nav-manager.min.js'));
    assert(!html.includes('<textarea'));
    assert(!html.includes('<option value="EPSG:'));
    for (const page of ['index', 'users', 'security', 'operations', 'rovers-global', 'zalo', 'coordinates']) {
        const pageHtml = fs.readFileSync(path.join(root, `cors_dashboard/frontend/${page}.html`), 'utf8');
        assert(pageHtml.includes('nav-manager.min.js?v='), `${page} loads the navigation bundle`);
    }
    console.log('PASS: shared navbar, role links, tools ordering, structured input shell');
} finally {
    restore();
}
