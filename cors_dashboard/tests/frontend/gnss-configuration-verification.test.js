const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const names = ['getMsmMessage', 'formatPortEnabledState', 'formatPortValue', 'formatPortBaud',
    'formatLogPeriod', 'formatExpectedLogPeriod', 'verificationResultText', 'verificationResultClass',
    'verificationAdvice', 'verificationGroups', 'verificationGroupStatus'];
const sourcePath = path.resolve(__dirname, '../../src/js/forms/gnss-configuration.js');
const source = fs.readFileSync(sourcePath, 'utf8');
let h;
test.before(() => {
    const lines = Array(source.split('\n').length).fill('');
    for (const name of names) {
        const start = source.search(new RegExp(`\\b(?:const|function)\\s+${name}\\s*(?:=|\\()`));
        assert.notEqual(start, -1, `source helper ${name} exists`);
        const next = source.slice(start + 1).search(/\n(?=(?:export\s+)?(?:function|const|let|class)\s)/);
        assert.notEqual(next, -1, `source helper ${name} has a following top-level declaration`);
        const line = source.slice(0, start).split('\n').length - 1;
        source.slice(start, start + 1 + next).trimEnd().split('\n')
            .forEach((content, offset) => { lines[line + offset] = content; });
    }
    lines.push(`window.__gnssConfigurationTestHelpers = {${names.join(',')}};`);
    const context = vm.createContext({window: {}, GNSS_CONSTELLATIONS: [
        ['gps', 'GPS', '1074', '1077', '1019'], ['glo', 'GLONASS', '1084', '1087', '1020'],
        ['gal', 'Galileo', '1094', '1097', '1045'], ['bds', 'BeiDou', '1124', '1127', '1042'],
        ['qzss', 'QZSS', '1114', '1117', '1044'],
    ]});
    vm.runInContext(lines.join('\n'), context, {filename: sourcePath});
    h = context.window.__gnssConfigurationTestHelpers;
});

test('GNSS verification copy distinguishes unsupported, stale, failed, and matched results', () => {
    assert.equal(h.verificationResultText(true, false, 'match'), 'Thiết bị ngoại tuyến. Kết quả là lần xác minh gần nhất.');
    assert.equal(h.verificationResultText(false, true, 'match'), 'Kết quả là lần đọc trước. Xác minh lại để cập nhật.');
    assert.equal(h.verificationResultText(false, false, 'match'), 'Cấu hình đang chạy khớp.');
    assert.equal(h.verificationResultText(false, false, 'mismatch'), 'Cấu hình chưa khớp.');
    assert.equal(h.verificationResultClass(false, false, 'match'), 'text-success-emphasis');
    assert.equal(h.verificationResultClass(true, false, 'match'), 'text-warning');
    assert.match(h.verificationAdvice(false, false), /Cập nhật agent/);
    assert.match(h.verificationAdvice(true, false), /Fixed LLA/);
    assert.match(h.verificationAdvice(true, true), /Không thay đổi cấu hình chip/);
});

test('GNSS readback helpers format port states, rates, and receiver comparison groups', () => {
    assert.equal(h.formatPortEnabledState(null, false), 'Chưa đọc được');
    assert.equal(h.formatPortEnabledState(1, true), 'Bật');
    assert.equal(h.formatPortEnabledState(0, true), 'Tắt');
    assert.equal(h.formatPortEnabledState(4, true), '4');
    assert.equal(h.formatPortValue(1, true, String), 'Bật');
    assert.equal(h.formatPortValue(0, true, String), 'Tắt');
    assert.equal(h.formatPortValue(3, false, String), 'Chưa đọc được');
    assert.equal(h.formatPortValue(3, true, String), '3');
    assert.equal(h.formatPortBaud('COM2', 115200), '—');
    assert.equal(h.formatPortBaud('UART1', null), 'Chưa đọc được');
    assert.equal(h.formatPortBaud('UART1', 115200), '115200 bps');
    assert.equal(h.formatLogPeriod(null), 'Không có trong danh sách');
    assert.equal(h.formatLogPeriod({period: null}), 'Một lần');
    assert.equal(h.formatLogPeriod({period: 2}), '2 giây');
    assert.equal(h.formatExpectedLogPeriod(true, false), '1 giây');
    assert.equal(h.formatExpectedLogPeriod(false, true), 'Không bật');
    assert.equal(h.formatExpectedLogPeriod(false, false), 'Không đối chiếu');
    assert.equal(h.getMsmMessage('both', '1074', '1077'), '1074+1077');
    assert.equal(h.getMsmMessage('7', '1074', '1077'), '1077');
    assert.equal(h.getMsmMessage('4', '1074', '1077'), '1074');
    assert.equal(h.verificationGroups('Ublox').length, 4);
    assert.equal(h.verificationGroups('Unicorecomm').length, 3);
    assert.equal(h.verificationGroupStatus({checked: 2, unread: 0, mismatched: 0}).label, 'Khớp');
    assert.equal(h.verificationGroupStatus({checked: 2, unread: 1, mismatched: 1}).label, 'Chưa đọc được');
    assert.equal(h.verificationGroupStatus({checked: 2, unread: 0, mismatched: 1}).label, 'Sai (1/2)');
});
