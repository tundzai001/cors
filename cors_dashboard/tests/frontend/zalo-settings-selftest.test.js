const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../../..');

test('Zalo settings regression self-test', () => {
    const result = spawnSync(process.execPath, ['scripts/zalo_settings_selftest.js'], {
        cwd: root,
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});
