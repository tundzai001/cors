'use strict';

// Install test-provided browser objects while loading classic scripts via Node.
function installBrowserGlobals(bindings) {
    const previous = new Map();
    const restore = () => {
        for (const [key, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
        previous.clear();
    };
    try {
        for (const [key, value] of Object.entries(bindings)) {
            previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
            Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
        }
    } catch (error) {
        restore();
        throw error;
    }
    return restore;
}

module.exports = { installBrowserGlobals };
