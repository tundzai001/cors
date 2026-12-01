const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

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

test('toast escapes HTML in mountpoint and device messages', () => {
    const injected = '<img src=x onerror=alert(1)>';
    const body = { tagName: 'BODY', appendChild() {} };
    const container = { parentElement: body, style: {}, appendChild(element) { this.element = element; } };
    const toastElement = { setAttribute() {}, addEventListener() {} };
    const context = {
        document: {
            getElementById: () => container,
            querySelector: () => null,
            createElement: () => toastElement,
            body,
        },
        getToastContainer: () => container,
        bootstrap: { Toast: class { show() {} } },
    };
    const file = load('../../src/js/ops-ui.js');
    evaluate(file, context, 'escapeHtml', 'showToast');
    evaluate(file, context, 'showToast', 'confirmAction');
    context.showToast('danger', injected);

    assert.ok(toastElement.innerHTML.includes('&lt;img'));
    assert.ok(!toastElement.innerHTML.includes('<img'));
});

test('confirmation dialog escapes station text and button labels', async () => {
    const injected = '<img src=x onerror=alert(1)>';
    let clickHandler;
    const backdrop = {
        innerHTML: '',
        className: '',
        addEventListener(type, handler) { if (type === 'click') clickHandler = handler; },
        querySelector() { return { focus() {} }; },
        remove() {},
    };
    const context = {
        document: {
            createElement: () => backdrop,
            addEventListener() {},
            removeEventListener() {},
            body: { appendChild() {}, contains: () => true },
        },
    };
    const file = load('../../src/js/ops-ui.js');
    evaluate(file, context, 'escapeHtml', 'showToast');
    const start = file.source.indexOf('function confirmAction(');
    const end = file.source.indexOf('window.CorsUI =', start);
    const lineOffset = file.source.slice(0, start).split('\n').length - 1;
    vm.runInNewContext(`${'\n'.repeat(lineOffset)}${file.source.slice(start, end)}`, context, {
        filename: file.filename,
    });
    const result = context.confirmAction({title: injected, message: injected, confirmText: injected});
    assert.ok(backdrop.innerHTML.includes('&lt;img'));
    assert.ok(!backdrop.innerHTML.includes('<img'));
    clickHandler({target: {closest: selector => selector === '.ops-confirm-cancel'}});
    assert.equal(await result, false);
});
