const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/satellite-sky-view.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function evaluateFunction(name, nextName, context) {
    const start = source.indexOf(`function ${name}(`);
    const end = source.indexOf(`function ${nextName}(`, start);
    const lineOffset = source.slice(0, start).split('\n').length - 1;
    const code = `${'\n'.repeat(lineOffset)}${source.slice(start, end)}`;
    vm.runInNewContext(code, context, { filename: 'satellite-sky-view-extract.js' });
}

test('satellite PRN normalization rejects non-finite and HTML-like values', () => {
    const context = {};
    evaluateFunction('getSatelliteSystemFromPrn', 'getNormalizedPrn', context);
    evaluateFunction('getSatelliteSystem', 'getSatelliteSystemFromPrn', context);
    evaluateFunction('getNormalizedPrn', 'getSatelliteKey', context);

    assert.equal(context.getNormalizedPrn({ prn: '<img src=x onerror=alert(1)>' }), '—');
    assert.equal(context.getNormalizedPrn({ prn: Infinity }), '—');
    assert.equal(context.getNormalizedPrn({ prn: 'G01' }), '1');
});
