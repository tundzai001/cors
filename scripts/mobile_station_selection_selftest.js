const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'cors_dashboard/src/js/main.js'), 'utf8');
for (const width of [320, 390, 669, 767, 768]) {
    const classes = new Set();
    const context = vm.createContext({
        window: { matchMedia: query => ({ matches: width <= parseFloat(query.match(/[\d.]+/)[0]) }), scrollTo() {} },
        document: { body: { classList: { add: name => classes.add(name) } } },
        globalState: { selectedDeviceSerial: null }, scheduleRender() {},
    });
    vm.runInContext(source.slice(source.indexOf('function handleSelectDevice'), source.indexOf('function selectDeviceFromDashboardQuery')), context);
    context.handleSelectDevice('TEST');
    assert.equal(context.globalState.selectedDeviceSerial, 'TEST');
    assert.equal(classes.has('mobile-detail-open'), width < 768);
    classes.clear();
    context.handleSelectDevice('TEST');
    assert.equal(classes.has('mobile-detail-open'), width < 768, 'Reopening the same station must reveal details');
}
const window = {};
const React = {memo: value => value, useState: value => [value, () => {}], useEffect() {}, useRef: value => ({current:value}), useMemo: fn => fn(), createElement: (type, props, ...children) => ({type,props:props||{},children})};
const context = vm.createContext({window, React, console, Date, setInterval, clearInterval});
vm.runInContext(fs.readFileSync(path.join(root, 'cors_dashboard/src/js/dashboard-shared.js'), 'utf8'), context);
vm.runInContext(fs.readFileSync(path.join(root, 'cors_dashboard/frontend/js/dist/dashboard-list.min.js'), 'utf8'), context);
let selections = 0;
const card = window.DeviceListItem({device:{serial:'TEST', status:'online',timestamp:Date.now()/1000}, currentUser:{role:'admin'}, onSelect: () => selections++});
card.props.onClick({target:{closest:()=>null}});
assert.equal(selections,1,'Card content selects a station');
card.props.onClick({target:{closest:()=>({})}});
assert.equal(selections,1,'Nested buttons keep their own action');
console.log('PASS mobile selection, reopening, card content, and independent buttons');
