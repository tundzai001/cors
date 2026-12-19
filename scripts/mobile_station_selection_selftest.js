const assert = require('node:assert/strict');
const {loadDashboard} = require('../cors_dashboard/tests/frontend/support/dashboard-test-runtime.cjs');

let width = 0;
const classes = new Set();
const app = loadDashboard({
    window: {
        matchMedia: query => ({matches: width <= Number.parseFloat(query.match(/[\d.]+/)[0])}),
        scrollTo() { /* Scroll position is not part of selection state. */ },
    },
    document: {body: {classList: {add: name => classes.add(name)}}},
});
try {
    for (width of [320, 390, 669, 767, 768]) {
        classes.clear();
        app.window.globalState.selectedDeviceSerial = null;
        app.window.selectDashboardDevice('TEST');
        assert.equal(app.window.globalState.selectedDeviceSerial, 'TEST');
        assert.equal(classes.has('mobile-detail-open'), width < 768);
        classes.clear();
        app.window.selectDashboardDevice('TEST');
        assert.equal(classes.has('mobile-detail-open'), width < 768, 'Reopening the same station must reveal details');
    }

    require('../cors_dashboard/src/js/dashboard-shared.js');
    require('../cors_dashboard/frontend/js/dist/dashboard-list.min.js');
    let selectedSerial;
    let deletedSerial;
    const card = app.window.DeviceListItem({
        device: {serial: 'TEST', status: 'online', timestamp: Date.now() / 1000},
        currentUser: {role: 'admin'},
        isSelected: true,
        onSelect: serial => { selectedSerial = serial; },
        onDelete: serial => { deletedSerial = serial; },
    });
    const controls = collectNodes(card).filter(node => node.type === 'button');
    const select = controls.find(node => node.props.className === 'dashboard-device-card__select');
    const remove = controls.find(node => node.props.title === 'Xóa trạm');
    assert.equal(select.props['aria-pressed'], true);
    select.props.onClick();
    assert.equal(selectedSerial, 'TEST', 'Native selection button selects the station');
    assert.equal(deletedSerial, undefined);
    selectedSerial = undefined;
    remove.props.onClick();
    assert.equal(deletedSerial, 'TEST');
    assert.equal(selectedSerial, undefined, 'Delete button has a separate action');
    console.log('PASS: mobile selection, reopening, and independent native controls');
} finally {
    app.restore();
}

function collectNodes(node) {
    if (Array.isArray(node)) return node.flatMap(collectNodes);
    return node && typeof node === 'object' ? [node, ...collectNodes(node.children)] : [];
}
