const assert = require('node:assert/strict');
const createApiClient = require('../cors_dashboard/src/js/api-client.js');
const cases = require('./fixtures/session-devices.json');

async function checkDevice(item) {
    const window = { addEventListener() {}, crypto: globalThis.crypto };
    const api = createApiClient({
        window,
        document: { addEventListener() {} },
        localStorage: { getItem: () => null, setItem() {} },
        sessionStorage: { getItem: () => null },
        navigator: {
            userAgent: item.ua,
            maxTouchPoints: item.maxTouchPoints || 0,
            userAgentData: { brands: item.brave ? [{ brand:'Brave' }] : [] },
        },
        setTimeout: callback => queueMicrotask(callback),
        clearTimeout() {},
        setInterval: () => 0,
    });
    assert.equal((await api.getClientMeta()).device_name, item.expected, item.ua);
}

async function run() {
    for (const item of cases) await checkDevice(item);
    console.log(`PASS: ${cases.length} mobile/desktop OS and browser labels`);
}
run().catch(error => { console.error(error); process.exitCode = 1; });
