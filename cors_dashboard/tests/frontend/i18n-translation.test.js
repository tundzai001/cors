const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/i18n.js');
const window = {};
vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), {
    window,
    document: { readyState: 'loading', addEventListener() {} },
}, { filename: sourcePath });

test('translation keeps network addresses and receiver identifiers intact in both languages', () => {
    for (const value of [
        'https://example.test/active/users',
        '/api/users/active?status=online',
        'station.online.vn:2101',
        'active+online@example.test',
        'MON-RF',
        'receiver_online_status',
    ]) {
        assert.equal(window.AppI18n.translate(`Status: Online · ${value}`, 'vi'),
            `Trạng thái: trực tuyến · ${value}`);
        assert.equal(window.AppI18n.translate(`Trạng thái: trực tuyến · ${value}`, 'en'),
            `Status: online · ${value}`);
    }
});

test('exact labels preserve trailing punctuation', () => {
    assert.equal(window.AppI18n.translate('Status?!', 'vi'), 'Trạng thái?!');
    assert.equal(window.AppI18n.translate('Trạng thái?!', 'en'), 'Status?!');
});
