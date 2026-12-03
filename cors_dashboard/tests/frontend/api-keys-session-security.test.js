const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/api-keys.js');

class Element {
    constructor(tag = 'div') {
        Object.assign(this, {
            tagName: tag.toUpperCase(), children: [], cells: [], listeners: new Map(), attributes: {},
            dataset: {}, classNames: new Set(), value: '', textContent: '', hidden: false,
            disabled: false, checked: false, defaultChecked: false, open: false,
        });
        this.classList = {
            add: (...names) => names.forEach(name => this.classNames.add(name)),
            remove: (...names) => names.forEach(name => this.classNames.delete(name)),
            toggle: (name, force) => force === undefined
                ? (this.classNames.has(name) ? this.classNames.delete(name) : this.classNames.add(name))
                : (force ? this.classNames.add(name) : this.classNames.delete(name)),
        };
    }
    addEventListener(name, handler) {
        if (!this.listeners.has(name)) this.listeners.set(name, []);
        this.listeners.get(name).push(handler);
    }
    async dispatchEvent(event) {
        event.preventDefault ||= function () { this.defaultPrevented = true; };
        for (const handler of this.listeners.get(event.type) || []) await handler(event);
        return !event.defaultPrevented;
    }
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.children.push(node); return node; }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; }
    focus() { this.focused = true; }
    select() { this.selected = true; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    get isConnected() { return true; }
    reset() {
        for (const input of this.querySelectorAll('input')) {
            input.value = '';
            input.checked = input.defaultChecked;
        }
    }
    insertRow() {
        const row = new Element('tr');
        row.insertCell = () => {
            const cell = new Element('td'); row.cells.push(cell); row.append(cell); return cell;
        };
        this.append(row);
        return row;
    }
    insertCell() { const cell = new Element('td'); this.cells.push(cell); this.append(cell); return cell; }
    querySelectorAll(selector) {
        const [tag, pseudo] = selector.split(':');
        const found = [];
        const visit = node => {
            for (const child of node.children || []) {
                const tagMatches = !tag || tag === '*' || child.tagName === tag.toUpperCase();
                const pseudoMatches = pseudo !== 'checked' || child.checked;
                if (tagMatches && pseudoMatches) found.push(child);
                visit(child);
            }
        };
        visit(this);
        return found;
    }
    querySelector(selector) {
        if (selector === '.ak-guide-body') return new Element('div');
        return this.querySelectorAll(selector)[0] || null;
    }
}

async function loadPage({role = 'admin', keys = [], passwordValid = true} = {}) {
    const elements = new Map();
    const get = id => {
        if (!elements.has(id)) elements.set(id, new Element(id.endsWith('dialog') ? 'dialog' : 'div'));
        return elements.get(id);
    };
    get('key-filter').value = 'all';
    const main = new Element('main'); main.hidden = true;
    const calls = [];
    const windowListeners = new Map();
    const documentListeners = new Map();
    const window = {
        location: {origin: 'http://localhost', replaced: [], replace(path) { this.replaced.push(path); }, reload() {}},
        confirm: () => true,
        addEventListener(name, handler) {
            if (!windowListeners.has(name)) windowListeners.set(name, []);
            windowListeners.get(name).push(handler);
        },
        async dispatchEvent(event) {
            for (const handler of windowListeners.get(event.type) || []) await handler(event);
        },
        ApiClient: {
            requireAuthenticatedPage: async () => ({role}),
            async apiFetch(url, options = {}) {
                calls.push({url, options});
                let status = 200, result = {};
                if (url === '/api/devices') result = [{serial: 'PI-1', name: 'Station One'}];
                else if (url === '/api/admin/api-keys') result = keys;
                else if (url.endsWith('/token') && options.method === 'POST') {
                    if (passwordValid) result = {token: 'test-api-key-value'};
                    else { status = 401; result = {detail: 'Invalid password'}; }
                }
                return {status, ok: status >= 200 && status < 300, json: async () => result};
            },
        },
        CorsUI: {showToast() {}},
    };
    const document = {
        hidden: false,
        getElementById: get,
        querySelector: selector => selector === 'main' ? main : null,
        createElement: tag => new Element(tag),
        createTextNode: text => Object.assign(new Element('#text'), {textContent: text}),
        addEventListener(name, handler) {
            if (!documentListeners.has(name)) documentListeners.set(name, []);
            documentListeners.get(name).push(handler);
        },
        dispatchEvent: async event => {
            for (const handler of documentListeners.get(event.type) || []) await handler(event);
        },
    };
    const clipboard = [];
    const context = vm.createContext({
        window, document, navigator: {clipboard: {writeText: async value => clipboard.push(value)}},
        setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
        Event: class { constructor(type) { this.type = type; } },
        console: {error() {}},
    });
    vm.runInContext(fs.readFileSync(sourcePath, 'utf8'), context, {filename: sourcePath});
    await document.dispatchEvent({type: 'DOMContentLoaded'});
    return {window, document, elements, get, main, calls, clipboard};
}

const savedKey = {
    id: 'key-1', name: 'Integration', expires_at: 0, revoked_at: null, has_saved_token: true,
    all_stations: false, station_serials: ['PI-1'], data_fields: ['name'], edit_config: true,
};

test('saved API keys require admin reauthentication, reveal briefly, and clear on page hide', async () => {
    const app = await loadPage({keys: [savedKey]});
    assert.equal(app.main.hidden, false);
    const keyInput = app.get('keys-body').querySelector('input');
    assert.ok(keyInput);
    assert.equal(keyInput.value, '');
    assert.equal(keyInput.readOnly, true);

    const reveal = app.get('keys-body').querySelector('details');
    const copy = reveal.querySelectorAll('button').find(button => button.textContent === 'Sao chép');
    assert.ok(copy);
    assert.equal(copy.disabled, true);
    reveal.open = true;
    await reveal.dispatchEvent({type: 'toggle'});
    assert.equal(app.get('reveal-dialog').open, true);
    assert.equal(app.get('reveal-key-name').textContent, 'Integration');

    const password = app.get('reveal-password');
    password.value = 'admin-password';
    await app.get('reveal-form').dispatchEvent({type: 'submit'});
    assert.equal(password.value, '');
    assert.equal(keyInput.value, 'test-api-key-value');
    assert.equal(keyInput.type, 'text');
    assert.equal(copy.disabled, false);
    assert.ok(app.calls.some(call => call.url.endsWith('/token')
        && call.options.method === 'POST' && call.options.body === '{"password":"admin-password"}'));

    app.document.hidden = true;
    await app.document.dispatchEvent({type: 'visibilitychange'});
    assert.equal(keyInput.value, '');
    assert.equal(copy.disabled, true);
    assert.equal(reveal.open, false);
});

test('wrong reauthentication keeps the API key hidden and reports the failure', async () => {
    const app = await loadPage({keys: [savedKey], passwordValid: false});
    const reveal = app.get('keys-body').querySelector('details');
    reveal.open = true;
    await reveal.dispatchEvent({type: 'toggle'});
    app.get('reveal-password').value = 'wrong-password';
    await app.get('reveal-form').dispatchEvent({type: 'submit'});
    assert.equal(app.get('keys-body').querySelector('input').value, '');
    assert.equal(app.get('reveal-error').textContent, 'Invalid password');
    assert.equal(app.get('reveal-password').focused, true);
});

test('non-admin sessions cannot open or retain the sensitive API key page', async () => {
    const app = await loadPage({role: 'coordinator', keys: [savedKey]});
    assert.equal(app.main.hidden, true);
    assert.deepEqual(app.window.location.replaced, ['/']);
});
