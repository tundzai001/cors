const assert = require('node:assert/strict');
const test = require('node:test');
const createI18n = require('../../src/js/i18n.js');
const { installBrowserGlobals } = require('./support/browser-globals.cjs');

const { api: i18n } = createI18n({}, {});

test('translation keeps network addresses and receiver identifiers intact in both languages', () => {
    for (const value of [
        'https://example.test/active/users',
        '/api/users/active?status=online',
        'station.online.vn:2101',
        'active+online@example.test',
        'MON-RF',
        'receiver_online_status',
    ]) {
        assert.equal(i18n.translate(`Status: Online · ${value}`, 'vi'),
            `Trạng thái: trực tuyến · ${value}`);
        assert.equal(i18n.translate(`Trạng thái: trực tuyến · ${value}`, 'en'),
            `Status: online · ${value}`);
    }
});

test('exact labels preserve trailing punctuation', () => {
    assert.equal(i18n.translate('Status?!', 'vi'), 'Trạng thái?!');
    assert.equal(i18n.translate('Trạng thái?!', 'en'), 'Status?!');
});

test('boot applies the saved language and keeps a single switcher through navbar changes', () => {
    const stored = new Map([['aitogy_language', 'vi']]);
    const frames = [], observers = [], alerts = [];
    const elements = new Map();
    const text = { nodeType: 3, nodeValue: 'RTK positioning' };
    function createElement() {
        const attributes = new Map();
        const classes = new Set();
        const events = new Map();
        return {
            dataset: {},
            nodeType: 1,
            getAttribute: name => attributes.get(name),
            setAttribute: (name, value) => attributes.set(name, value),
            getClientRects() { return [this]; },
            querySelectorAll: () => [],
            closest: () => null,
            classList: {
                contains: name => classes.has(name),
                add: name => classes.add(name),
                remove: name => classes.delete(name),
            },
            addEventListener: (event, callback) => events.set(event, callback),
            fire: event => events.get(event)(),
            appendChild(child) {
                elements.set(child.id, child);
                child.parentElement = this;
                child.nextElementSibling = null;
            },
            insertBefore(child, before) {
                this.appendChild(child);
                child.nextElementSibling = before;
            },
        };
    }
    const en = createElement(), vi = createElement();
    en.dataset.language = 'en';
    vi.dataset.language = 'vi';
    const root = createElement(), host = createElement(), navbar = createElement();
    const body = createElement(), head = createElement(), login = createElement();
    navbar.querySelector = () => host;
    host.querySelector = () => login;
    let navbarVisible = true;
    const document = {
        documentElement: root, head, body,
        getElementById: id => elements.get(id),
        querySelectorAll: selector => selector === '.landing-navbar' && navbarVisible ? [navbar] : [],
        createElement(tag) {
            const element = createElement();
            if (tag === 'div') element.querySelectorAll = () => [vi, en];
            return element;
        },
        createTreeWalker() {
            let done = false;
            return {nextNode() {
                if (done) return null;
                done = true;
                return text;
            }};
        },
    };
    root.setAttribute('aria-label', 'RTK positioning');
    const window = {
        alert: value => alerts.push(value),
        requestAnimationFrame: callback => frames.push(callback),
    };
    const restore = installBrowserGlobals({
        Node: {TEXT_NODE: 3, ELEMENT_NODE: 1},
        NodeFilter: {SHOW_TEXT: 4},
        MutationObserver: class Observer {
            constructor(callback) { observers.push(callback); }

            observe(root) { assert.equal(root, document.documentElement); }
        },
        getComputedStyle: () => ({display: 'block'}),
        localStorage: {
            getItem: name => stored.get(name),
            setItem: (name, value) => stored.set(name, value),
        },
    });
    try {
        const app = createI18n(window, document);
        app.init();
        const button = elements.get('app-language-switcher');
        assert.equal(root.lang, 'vi-VN');
        assert.equal(root.getAttribute('aria-label'), 'Định vị RTK');
        assert.equal(text.nodeValue, 'Định vị RTK');
        assert.equal(button.parentElement, host);
        assert.equal(button.nextElementSibling, login);
        assert.equal(vi.getAttribute('aria-pressed'), 'true');
        assert.equal(observers.length, 2);
        window.alert('RTK positioning');
        assert.deepEqual(alerts, ['Định vị RTK']);

        const editedLabel = createElement();
        editedLabel.setAttribute('aria-label', 'Status');
        const newText = { nodeType: 3, nodeValue: 'RTK positioning' };
        text.nodeValue = 'Status';
        observers[0]([
            { type: 'characterData', target: text },
            { type: 'attributes', target: editedLabel, attributeName: 'aria-label' },
            { type: 'childList', addedNodes: [newText] },
        ]);
        assert.equal(text.nodeValue, 'Trạng thái');
        assert.equal(editedLabel.getAttribute('aria-label'), 'Trạng thái');
        assert.equal(newText.nodeValue, 'Định vị RTK');
        text.nodeValue = 'RTK positioning';
        observers[0]([{ type: 'characterData', target: text }]);

        en.fire('click');
        assert.equal(stored.get('aitogy_language'), 'en');
        assert.equal(root.lang, 'en');
        assert.equal(root.getAttribute('aria-label'), 'RTK positioning');
        assert.equal(text.nodeValue, 'RTK positioning');
        assert.equal(en.getAttribute('aria-pressed'), 'true');

        navbarVisible = false;
        observers[1]();
        observers[1]();
        assert.equal(frames.length, 1);
        frames.shift()();
        assert.equal(button.parentElement, body);
        assert.equal(button.classList.contains('app-language-switcher-floating'), true);
        navbarVisible = true;
        observers[1]();
        frames.shift()();
        assert.equal(button.parentElement, host);
        assert.equal(button.classList.contains('app-language-switcher-floating'), false);
        assert.equal(elements.get('app-language-switcher'), button);
    } finally {
        restore();
    }
});
