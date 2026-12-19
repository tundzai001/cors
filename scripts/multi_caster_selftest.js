const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installBrowserGlobals } = require('../cors_dashboard/tests/frontend/support/browser-globals.cjs');

const [option, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || (option !== undefined && option !== '--preview')) {
  throw new Error('Only --preview is supported; file paths are not accepted.');
}
const preview = option === '--preview';
const log = preview ? console.error : console.log;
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
let confirmRemoval = true;
const window = { CorsUI: { confirmAction: async () => confirmRemoval } };
const context = { React, window, console };
process.once('exit', installBrowserGlobals(context));
const dist = path.join(__dirname, '../cors_dashboard/frontend/js/dist');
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
  return [node, ...nodes(node.children)];
}
function input(tree, name) { return nodes(tree).find(node => node.type === 'input' && node.props.name === name); }
(async () => {
  let tree = render();
  const addButton = tree => nodes(tree).find(node => node.type === 'button' && node.children.includes('Thêm NTRIP caster'));
  assert(!input(tree, 'serverhost3'));
  addButton(tree).props.onClick(); tree = render();
  assert(input(tree, 'serverhost3'));
  addButton(tree).props.onClick(); tree = render();
  assert(input(tree, 'serverhost4'));
  assert.equal(input(tree, 'ntrip_version3').props.type, 'radio', 'Extra host must use the same protocol controls as host 1/2');
  const change = (name, value, type = 'text') => {
    input(tree, name).props.onChange({ target: { name, type, value, checked: value } }); tree = render();
  };
  change('server3_enabled', true, 'checkbox');
  change('serverhost3', 'third.caster.test');
  change('port3', '2101'); change('mountpoint3', 'BASE3');
  change('password3', 'third-secret', 'password');
  change('server3_stream_on_demand', false, 'checkbox');
  await tree.props.onSubmit({ preventDefault() {} });
  assert.equal(sent.port3, 2101);
  assert.equal(sent.password3, 'third-secret');
  assert.equal(sent.server3_stream_active, true);
  assert.equal(sent.server4_enabled, false);
  props = { ...props, device: { ...props.device,
    service_config: { ...props.device.service_config, ...sent },
    ntrip_status: { server3: true }, ntrip_stats: { server3_bps: 512 } } };
  tree = render();
  assert.equal(input(tree, 'serverhost3').props.value, 'third.caster.test');
  assert(input(tree, 'serverhost4'));
  assert(JSON.stringify(tree).includes('Đang gửi RTCM · 512 B/s'));
  change('password3', '', 'password');
  await tree.props.onSubmit({ preventDefault() {} });
  assert.ok(sent && !Object.hasOwn(sent, 'password3'), 'Blank extra password must not erase stored credential');
  props = { ...props, currentUser: { role: 'viewer' } }; tree = render();
  assert.equal(input(tree, 'password3').props.value, '', 'Viewer must not hydrate extra secrets');
  if (preview) {
    const attributeNames = new Map([['className', 'class'], ['htmlFor', 'for']]);
    function html(node) {
      if (Array.isArray(node)) return node.map(html).join('');
      if (node == null || typeof node === 'boolean') return '';
      const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
      if (typeof node !== 'object') return escape(node);
      const attrs = Object.entries(node.props).filter(([key, value]) => !key.startsWith('on') && !['key', 'style', 'children'].includes(key) && value != null && value !== false)
        .map(([key, value]) => ` ${attributeNames.get(key) ?? key}="${escape(value)}"`).join('');
      return `<${node.type}${attrs}>${html(node.children)}</${node.type}>`;
    }
    const css = ['style', 'enterprise-theme', 'dashboard', 'ops-ui'].map(name => fs.readFileSync(path.join(__dirname, `../cors_dashboard/frontend/css/dist/${name}.min.css`), 'utf8')).join('\n');
    process.stdout.write(`<!doctype html><html lang="vi" data-bs-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css"><style>${css}</style><body class="p-3"><main style="max-width:1100px;margin:auto">${html(tree)}</main></body></html>`);
  }
  props = { ...props, currentUser: { role: 'admin' } }; tree = render();
  const remove = () => nodes(tree).find(node => node.props['aria-label'] === 'Xoá Host 3');
  confirmRemoval = false;
  await remove().props.onClick(); tree = render();
  assert(input(tree, 'serverhost3'), 'Cancel must preserve host');
  confirmRemoval = true;
  await remove().props.onClick(); tree = render();
  assert(!input(tree, 'serverhost3'), 'Removed host must leave the form');
  assert(input(tree, 'serverhost4'), 'Other hosts must remain');
  await tree.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(Array.from(sent.removed_servers), [3]);
  assert.ok(sent && !Object.hasOwn(sent, 'password3'));
  const saved = window.CorsDashboardShared.removeServiceServers(props.device.service_config, sent.removed_servers);
  props = { ...props, device: { ...props.device, service_config: saved } }; tree = render();
  assert(!input(tree, 'serverhost3'), 'Reload must not restore removed host');
  assert(input(tree, 'serverhost4'));
  log('PASS: default 2 slots, add caster 3/4, save typed port, independent stream mode, reload, live bitrate, blank/password redaction');
  log('PASS: matching protocol layout, cancel/remove host, removal payload and reload without resurrection');
})().catch(error => { console.error(error); process.exitCode = 1; });
