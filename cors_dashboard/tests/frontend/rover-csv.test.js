const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../src/js/rovers-global.js'), 'utf8');
const helper = source.slice(source.indexOf('    function safeRoverCsvCell('), source.indexOf('    function exportSelectedRovers('));
const safeCell = vm.runInNewContext(`(${helper.trim()})`);

test('neutralizes spreadsheet formulas and escapes CSV quotes', () => {
    for (const value of ['=1+1', ' +1', '@formula', '-1', '\tvalue', '\rvalue']) {
        assert.ok(safeCell(value).startsWith('"\''), value);
    }
    assert.equal(safeCell('normal "value"'), '"normal ""value"""');
    assert.equal(safeCell(''), '""');
});
