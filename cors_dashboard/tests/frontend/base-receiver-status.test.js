const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('station details render receiver status and GNSS verification for supported chips', () => {
    const React = {
        memo: component => component,
        createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
        useState: value => [value, () => {}],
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
});
