const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const createCorsUI = require('../../src/js/ops-ui.js');

function load(relativePath) {
    const filename = path.resolve(__dirname, relativePath);
    return { filename, source: fs.readFileSync(filename, 'utf8') };
}

function evaluate(file, context, name, nextName) {
    const start = file.source.indexOf(`function ${name}(`);
    const end = file.source.indexOf(`function ${nextName}(`, start);
    assert.notEqual(start, -1, `${name} exists`);
    assert.notEqual(end, -1, `${nextName} exists`);
    const lineOffset = file.source.slice(0, start).split('\n').length - 1;
    vm.runInNewContext(`${'\n'.repeat(lineOffset)}${file.source.slice(start, end)}`, context, {
        filename: file.filename,
    });
}

test('operations alerts and events escape untrusted text and attributes', () => {
    const injected = '<img src=x onerror=alert(1)>';
    const elements = { 'ops-alerts-list': { innerHTML: '' }, 'ops-alert-count': { textContent: '' },
        'ops-events-list': { innerHTML: '' }, 'ops-event-count': { textContent: '' } };
    const context = {
        $: id => elements[id],
        badgeClass: () => 'badge', severityLabel: () => 'Warning', fmtTime: () => 'now',
        targetHref: () => '#',
    };
    const file = load('../../src/js/operations.js');
    evaluate(file, context, 'html', 'severityLabel');
    evaluate(file, context, 'renderAlerts', 'renderEvents');
    evaluate(file, context, 'renderEvents', 'renderSummary');

    context.renderAlerts({ items: [{ id: injected, title: injected, message: injected, device_serial: injected, severity: 'warning' }] });
    context.renderEvents({ items: [{ message: injected, device_serial: injected, severity: 'warning' }] });
    for (const id of ['ops-alerts-list', 'ops-events-list']) {
        assert.ok(elements[id].innerHTML.includes('&lt;img'));
        assert.ok(!elements[id].innerHTML.includes('<img'));
    }
});

function mockElement(tagName) {
    return {
        tagName, children: [], attributes: {}, dataset: {}, events: {}, style: {},
        setAttribute(key, value) { this.attributes[key] = value; },
        addEventListener(name, callback) { this.events[name] = callback; },
        appendChild(child) { this.children.push(child); child.parentElement = this; },
        focus() { this.focused = true; },
        remove() { this.removed = true; },
    };
}

test('toast renders text and keeps notification attributes and dismissal behavior', () => {
    const message = 'Máy A & B <đang chờ>';
    const body = mockElement('body');
    const shown = [];
    const document = {
        getElementById: id => body.children.find(node => node.id === id),
        querySelector: () => null,
        createElement: mockElement,
        body,
    };
    const ui = createCorsUI(document, () => ({ Toast: class {
        constructor(node, options) { this.node = node; this.options = options; }
        show() { shown.push(this); }
    } }));
    ui.showToast('danger', message);
    ui.showToast('unsupported', null);

    const [first, fallback] = shown;
    const [layout] = first.node.children;
    const [content, close] = layout.children;
    assert.equal(first.node.className, 'toast ops-toast danger');
    assert.equal(first.node.attributes.role, 'alert');
    assert.equal(first.options.delay, 5000);
    assert.equal(layout.className, 'd-flex align-items-center');
    assert.equal(content.textContent, message);
    assert.equal(content.innerHTML, undefined);
    assert.equal(close.tagName, 'button');
    assert.equal(close.type, 'button');
    assert.equal(close.dataset.bsDismiss, 'toast');
    assert.equal(close.attributes['aria-label'], 'Đóng thông báo');
    first.node.events['hidden.bs.toast']();
    assert.equal(first.node.removed, true);
    assert.equal(fallback.node.className, 'toast ops-toast info');
    assert.equal(fallback.node.children[0].children[0].textContent, '');
});

test('confirmation buttons keep focus, text, tone, and resolution behavior', async () => {
    const text = 'Trạm A & B <thứ hai>';
    const body = mockElement('body');
    body.contains = element => body.children.includes(element);
    const keyboard = new Map();
    const document = {
        createElement: mockElement,
        addEventListener: (name, handler) => keyboard.set(name, handler),
        removeEventListener: name => keyboard.delete(name),
        body,
    };
    const ui = createCorsUI(document);
    const result = ui.confirmAction({title: text, message: text, confirmText: text, cancelText: text, tone: 'danger'});
    const [backdrop] = body.children;
    const [dialog] = backdrop.children;
    const [heading, message, actions] = dialog.children;
    const [cancel, confirm] = actions.children;
    assert.equal(dialog.attributes.role, 'dialog');
    assert.equal(dialog.attributes['aria-modal'], 'true');
    for (const node of [heading, message, cancel, confirm]) assert.equal(node.textContent, text);
    assert.equal(confirm.className, 'btn btn-danger ops-confirm-ok');
    assert.equal(confirm.focused, true);
    backdrop.events.click({target: {closest: selector => selector === '.ops-confirm-ok'}});
    assert.equal(await result, true);

    const defaultResult = ui.confirmAction();
    const [, defaultBackdrop] = body.children;
    const [defaultDialog] = defaultBackdrop.children;
    const [defaultHeading, defaultMessage, defaultActions] = defaultDialog.children;
    assert.equal(defaultHeading.textContent, 'Confirm action');
    assert.equal(defaultMessage.textContent, 'Continue?');
    assert.equal(defaultActions.children[0].textContent, 'Cancel');
    assert.equal(defaultActions.children[1].className, 'btn btn-primary ops-confirm-ok');
    defaultBackdrop.events.click({target: {closest: selector => selector === '.ops-confirm-cancel'}});
    assert.equal(await defaultResult, false);

    const keyboardResult = ui.confirmAction();
    keyboard.get('keydown')({key: 'Escape'});
    assert.equal(await keyboardResult, false);
});

test('shared formatters retain units and invalid-value fallbacks', () => {
    const ui = createCorsUI();
    assert.deepEqual([ui.formatDistance('n/a'), ui.formatDistance(50.2), ui.formatDistance(1234), ui.formatDistance(15000)],
        ['--', '50 m', '1.2 km', '15 km']);
    assert.deepEqual([ui.formatSpeed('n/a'), ui.formatSpeed(-1), ui.formatSpeed(86), ui.formatSpeed(1200), ui.formatSpeed(14_000),
        ui.formatSpeed(1_200_000), ui.formatSpeed(20_000_000)],
        ['0 bps', '0 bps', '86 bps', '1.2 kbps', '14 kbps', '1.20 Mbps', '20.0 Mbps']);
    const timestamp = '2026-12-19T01:00:00Z';
    const date = new Date(timestamp);
    assert.deepEqual([ui.formatTime(), ui.formatTime('invalid'), ui.formatTime(date), ui.formatTime(timestamp)],
        ['--', 'invalid', date.toLocaleString(), date.toLocaleString()]);
});
