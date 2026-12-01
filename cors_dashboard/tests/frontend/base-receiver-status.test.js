const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('station details render receiver status and GNSS verification for supported chips', () => {
    let forceSurvey = false, stateIndex = 0;
    const React = {
        memo: component => component,
        createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
        useState: value => [forceSurvey && stateIndex++ === 1 ? 'SURVEY_IN' : value, () => {}],
        useRef: value => ({ current: value }),
        useEffect() {},
    };
    const context = vm.createContext({ React, window: {}, console });
    const bundle = path.resolve(__dirname, '../../frontend/js/dist/dashboard-forms.min.js');
    vm.runInContext(fs.readFileSync(bundle, 'utf8'), context);
    function find(node, name) {
        if (!node || typeof node !== 'object') return null;
        if (node.type?.name === name) return node;
        for (const child of node.children || []) {
            const found = find(child, name);
            if (found) return found;
        }
        return null;
    }
    for (const chip of ['Ublox', 'Unicorecomm']) {
        const device = { serial: 'TEST', detected_chip_type: chip, status: 'online', system_info: {}, base_config: {} };
        const tree = context.window.BaseConfigForm({ device, currentUser: { role: 'admin' } });
        const card = find(tree, 'BaseReceiverStatusCard');
        assert.ok(card, 'receiver status card is present');
        const verification = find(card.type(card.props), 'GnssConfigVerification');
        assert.ok(verification, `${chip} verification component is present`);
        assert.doesNotThrow(() => verification.type(verification.props));
    }
    forceSurvey = true;
    const tree = context.window.BaseConfigForm({
        device: { serial: 'TEST', detected_chip_type: 'Ublox', status: 'online', system_info: {}, base_config: {} },
        currentUser: { role: 'admin' },
    });
    const projection = find(tree, 'Vn2000Result');
    assert.ok(projection, 'VN-2000 result component is present');
    forceSurvey = false;
    assert.doesNotThrow(() => projection.type({ report: {
        transform_applied: true, central_meridian_deg: 105, k0: 0.9999,
        projected_coord: { north: 2300000, east: 500000, h: 10 },
    } }));
});
