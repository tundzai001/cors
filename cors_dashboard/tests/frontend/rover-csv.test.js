const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/rovers-global.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const start = source.indexOf('    function safeRoverCsvCell(');
const end = source.indexOf('    function formatDuration(', start);
const lineOffset = source.slice(0, start).split('\n').length - 1;
const helper = `${'\n'.repeat(lineOffset)}(${source.slice(start, end).trim()})`;
const safeCell = vm.runInNewContext(helper, {}, { filename: 'rover-csv-extract.js' });

test('neutralizes spreadsheet formulas and escapes CSV quotes', () => {
    for (const value of ['=1+1', ' +1', '@formula', '-1', '\tvalue', '\rvalue']) {
        assert.ok(safeCell(value).startsWith('"\''), value);
    }
    assert.equal(safeCell('normal "value"'), '"normal ""value"""');
    assert.equal(safeCell(''), '""');
});
