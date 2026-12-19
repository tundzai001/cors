const assert = require('node:assert/strict');
const { installBrowserGlobals } = require('../cors_dashboard/tests/frontend/support/browser-globals.cjs');
const values = [], effects = [];
let cursor = 0, changed = false;
const React = {
  memo: fn => fn,
  useState(initial) {
    const index = cursor++;
    if (!(index in values)) values[index] = initial;
    return [values[index], value => { values[index] = typeof value === 'function' ? value(values[index]) : value; changed = true; }];
  },
  useRef(initial) { const index = cursor++; values[index] ||= { current: initial }; return values[index]; },
  useEffect(fn, deps) {
    const index = cursor++;
    if (!values[index] || deps.some((dep, i) => !Object.is(dep, values[index][i]))) {
      values[index] = deps; effects.push(fn);
    }
  },
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
};
const window = {};
const context = { React, window, console };
process.once('exit', installBrowserGlobals(context));
require('../cors_dashboard/frontend/js/dist/dashboard-shared.min.js');
require('../cors_dashboard/frontend/js/dist/dashboard-forms.min.js');
let sent;
let props = { currentUser: { role: 'admin' }, disabled: false,
  device: { serial: 'TEST', status: 'online', timestamp: Date.now() / 1000, is_synced: true,
    service_config: { server1_enabled: true, serverhost1: 'caster', port1: 2101, mountpoint1: 'BASE',
      stream_on_demand: false, stream_active: true, server1_stream_on_demand: false, server1_stream_active: true },
    ntrip_status: { server1: { connected: true, bps: 0, sleep: true } } },
  onConfigureService: async (serial, payload) => { sent = payload; } };
function render() {
  let tree;
  do { changed = false; cursor = 0; tree = window.ServiceConfigForm(props); while (effects.length) effects.shift()(); } while (changed);
  return tree;
}
function nodes(node) {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== 'object') return [];
  const content = typeof node.type === 'function' ? node.type({...node.props, children: node.children}) : node.children;
  return [node, ...nodes(content)];
}
function input(tree, name) { return nodes(tree).find(node => node.type === 'input' && node.props.name === name); }
(async () => {
  let tree = render();
  assert.equal(input(tree, 'server1_stream_on_demand').props.checked, false);
  input(tree, 'server1_stream_on_demand').props.onChange({ target: { name: 'server1_stream_on_demand', type: 'checkbox', checked: true } });
  tree = render();
  assert.equal(input(tree, 'server1_stream_on_demand').props.checked, true);
  await tree.props.onSubmit({ preventDefault() {} });
  tree = render();
  assert.equal(sent.server1_stream_on_demand, true);
  assert.equal(sent.server1_stream_active, false);
  assert.equal(input(tree, 'server1_stream_on_demand').props.checked, true, 'Successful save must not reload pre-save Always-On props');
  props = { ...props, device: { ...props.device, service_config: { ...props.device.service_config, ...sent } } };
  tree = render();
  const text = JSON.stringify(tree);
  assert(text.includes('Đã kết nối Caster'), 'Authenticated caster indicator remains visible in sleep');
  assert(text.includes('Ngủ · chờ rover'), 'Sleep is shown separately from caster connection');
  assert.equal(input(tree, 'server1_stream_on_demand').props.checked, true);
  props = { ...props, device: { ...props.device,
    service_config: {...props.device.service_config, stream_on_demand: false,
      server1_stream_on_demand: false, server1_stream_active: true},
    ntrip_status: {server1: {connected: true, bps: 0, sleep: false}},
    ntrip_stats: {rtcm_input_bps: 0} } };
  assert(JSON.stringify(render()).includes('ESP không nhận được RTCM từ chip GNSS.'));
  props.device = {...props.device, system_info: {base_startup: {state: 'awaiting_auto_base'}}};
  assert(JSON.stringify(render()).includes('Đang chờ bắt đầu Auto Base.'));
  props.device = {...props.device, system_info: {}, ntrip_stats: {}};
  assert(JSON.stringify(render()).includes('Chưa xác định được nguyên nhân'));
  props.device = {...props.device, ntrip_status: {server1: {connected: true, bps: 120}}};
  assert(!JSON.stringify(render()).includes('Chưa xác định được nguyên nhân'));
  console.log('PASS: zero-throughput reasons shown next to connected caster; positive throughput clears reason');
  console.log('PASS: sleep selection survives save and source refresh; caster-connected + sleeping badges coexist');
})().catch(error => { console.error(error); process.exitCode = 1; });
