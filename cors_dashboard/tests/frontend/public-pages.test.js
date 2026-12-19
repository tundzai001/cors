const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const themePath = path.resolve(__dirname, '../../src/js/app-theme.js');
const source = fs.readFileSync(themePath, 'utf8');

function loadTheme({ saved, storageBlocked, reducedMotion = false, withTransition = false } = {}) {
    const toggled = [];
    const stored = [];
    const classes = new Set();
    const documentListeners = new Map();
    const mediaListeners = new Map();
    const timers = new Map();
    let timer = 0;
    const root = {
        dataset: {},
        classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
    };
    const systemDark = {
        matches: false,
        addEventListener: (type, listener) => mediaListeners.set(type, listener),
    };
    const document = {
        documentElement: root,
        addEventListener: (type, listener) => documentListeners.set(type, listener),
    };
    if (withTransition) {
        document.startViewTransition = update => {
            update();
            toggled.push('transition');
            return { skipTransition: () => toggled.push('skip') };
        };
    }
    vm.runInNewContext(source, {
        document,
        matchMedia: query => query === '(prefers-color-scheme: dark)' ? systemDark : { matches: reducedMotion },
        localStorage: {
            getItem(key) {
                assert.equal(key, 'aitogy_theme');
                if (storageBlocked) throw new Error('storage disabled');
                return saved;
            },
            setItem(key, value) {
                if (storageBlocked) throw new Error('storage disabled');
                stored.push([key, value]);
            },
        },
        setTimeout(callback, delay) {
            assert.equal(delay, 240);
            timers.set(++timer, callback);
            return timer;
        },
        clearTimeout: id => timers.delete(id),
    }, { filename: themePath });
    const button = { closest: () => ({ hidePopover: () => toggled.push('popover') }) };
    return {
        root, classes, stored, toggled, timers,
        changeSystem(dark) { systemDark.matches = dark; mediaListeners.get('change')(); },
        click(target = button) {
            documentListeners.get('click')({ target: { closest: () => target } });
        },
    };
}

test('theme follows the system until a user picks a mode and persists the choice', () => {
    const app = loadTheme();
    assert.equal(app.root.dataset.bsTheme, 'light');
    app.click(null);
    assert.deepEqual(app.stored, []);
    app.changeSystem(true);
    assert.equal(app.root.dataset.bsTheme, 'dark');
    app.click();
    app.changeSystem(true);
    assert.equal(app.root.dataset.bsTheme, 'light');
    assert.deepEqual(app.stored, [['aitogy_theme', 'light']]);
    assert.ok(app.classes.has('app-theme-changing'));
    app.click();
    assert.equal(app.timers.size, 1);
    app.timers.values().next().value();
    assert.ok(!app.classes.has('app-theme-changing'));
    assert.deepEqual(app.toggled, ['popover', 'popover']);
});

test('saved theme survives system changes and view transitions skip the prior animation', () => {
    const app = loadTheme({ saved: 'dark', withTransition: true });
    app.changeSystem(false);
    assert.equal(app.root.dataset.bsTheme, 'dark');
    app.click({ closest: () => null });
    app.click({ closest: () => null });
    assert.deepEqual(app.toggled, ['transition', 'skip', 'transition']);
    assert.deepEqual(app.stored, [['aitogy_theme', 'light'], ['aitogy_theme', 'dark']]);
    assert.equal(app.root.dataset.bsTheme, 'dark');
});

test('theme works without storage and honors reduced motion', () => {
    const app = loadTheme({ storageBlocked: true, reducedMotion: true, withTransition: true });
    app.click({ closest: () => null });
    assert.equal(app.root.dataset.bsTheme, 'dark');
    assert.deepEqual(app.toggled, []);
    assert.equal(app.timers.size, 0);
});

test('shared public navigation renders the active route and preserves role-gated dashboard links', () => {
    assert.doesNotThrow(() => require('../../../scripts/coordinate_navigation_selftest.js'));
});
