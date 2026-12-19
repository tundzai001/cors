// Shared notification contract: all callers use the same position and lifetime.
const assert = require('node:assert/strict');
const createCorsUI = require('../cors_dashboard/src/js/ops-ui.js');
const elements = new Map();
function element(tagName) {
    return {
        tagName, children: [], listeners: {}, dataset: {}, style: {},
        setAttribute() {},
        appendChild(child) {
            if (child.parentElement) child.parentElement.children.splice(child.parentElement.children.indexOf(child), 1);
            this.children.push(child); child.parentElement = this;
            if (child.id) elements.set(child.id, child);
        },
        addEventListener(name, callback) { this.listeners[name] = callback; },
        remove() { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); },
    };
}
const body = element('BODY');
const dialog = element('DIALOG');
let openDialog = null;
const shown = [];
const document = {
    body, getElementById: id => elements.get(id),
    createElement: tagName => element(tagName.toUpperCase()), querySelector: () => openDialog,
};
const bootstrap = { Toast: class {
    constructor(node, options) { shown.push({ node, options }); }
    show() { this.visible = true; }
}};
const corsUI = createCorsUI(document, () => bootstrap);
const legacyContainer = element('DIV');
legacyContainer.id = 'toast-container'; legacyContainer.className = 'bottom-0'; body.appendChild(legacyContainer);
const message = 'Máy A & B <đang chờ>';
for (const type of ['success', 'danger', 'warning', 'info']) corsUI.showToast(type, message);
assert(shown.every(({ options }) => options.delay === 5000));
assert(legacyContainer.className.includes('top-0') && legacyContainer.className.includes('end-0'));
assert(!legacyContainer.className.includes('bottom-0'));
assert(shown.every(({ node }) => node.children[0].children[0].textContent === message));
shown[0].node.listeners['hidden.bs.toast']();
assert.equal(legacyContainer.children.length, 3, 'dismissed notifications are removed');
openDialog = dialog;
corsUI.showToast('success', 'Saved');
assert.equal(legacyContainer.parentElement, dialog, 'native dialog notifications stay in the top layer');
dialog.listeners.close();
assert.equal(legacyContainer.parentElement, body);
console.log('PASS: shared 5-second lifetime, top-right placement, escaped messages, dismissal cleanup, native dialog visibility');
