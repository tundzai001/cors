const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../src/js/coordinate-angles.js');

function loadAngles() {
    const window = {};
    vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), {window}, {filename: sourcePath});
    return window.CorsCoordinateAngles;
}

test('coordinate angle parser accepts decimal, DMS, packed DMS, and direction prefixes', () => {
    const angles = loadAngles();
    assert.equal(angles.parse('−22,5 S', 'lat'), -22.5);
    assert.equal(angles.parse('E 105.25', 'lon'), 105.25);
    assert.equal(angles.parse('22°20′40.1″N', 'lat', 'dms'), 22 + 20 / 60 + 40.1 / 3600);
    assert.equal(angles.parse('-105 30 0', 'lon', 'dms'), -(105 + 30 / 60));
    assert.equal(angles.parse('222040.1', 'lat', 'packed_dms'), 22 + 20 / 60 + 40.1 / 3600);
    assert.equal(angles.parse('1053000', 'lon', 'packed_dms'), 105.5);
});

test('coordinate angle parser rejects invalid axes, signs, syntax, and ranges', () => {
    const angles = loadAngles();
    assert.throws(() => angles.parse('1', 'alt'), /Trục tọa độ/);
    assert.throws(() => angles.parse('N 1 N', 'lat'), /hướng N\/S\/E\/W một lần/);
    assert.throws(() => angles.parse('E 1', 'lat'), /Vĩ độ dùng N hoặc S/);
    assert.throws(() => angles.parse('-1 N', 'lat'), /mâu thuẫn/);
    assert.throws(() => angles.parse('bad', 'lat'), /độ thập phân/);
    assert.throws(() => angles.parse('1 2', 'lat', 'dms'), /Nhập DMS/);
    assert.throws(() => angles.parse('1234567', 'lat', 'packed_dms'), /quá nhiều chữ số/);
    assert.throws(() => angles.parse('1', 'lat', 'invalid'), /Định dạng góc/);
    assert.throws(() => angles.parse('1 60 0', 'lat', 'dms'), /Phút và giây/);
    assert.throws(() => angles.parse('91', 'lat'), /Vĩ độ phải/);
    assert.throws(() => angles.parse('1e999', 'lon'), /Kinh độ phải/);
});

test('coordinate angle formatting and paired DMS input preserve axis direction', () => {
    const angles = loadAngles();
    assert.equal(angles.format('-22.5', 'lat'), '-22.5');
    assert.equal(angles.format('-22.5', 'lat', 'dms'), '22°30′0″S');
    assert.equal(angles.format('105.5', 'lon', 'dms'), '105°30′0″E');
    assert.equal(angles.format('-105.5', 'lon', 'packed_dms'), '-1053000');
    assert.throws(() => angles.format('1', 'lat', 'invalid'), /Định dạng góc/);
    assert.deepEqual(JSON.parse(JSON.stringify(angles.parsePair('105°30′0″E, 22°20′40″N'))), {
        lat: 22 + 20 / 60 + 40 / 3600,
        lon: 105.5,
    });
    assert.equal(angles.parsePair('not coordinates'), null);
    assert.equal(angles.parsePair('22°20′40″N 105°30′0″E extra'), null);
    assert.throws(() => angles.parsePair('22°20′40″N 23°20′40″N'), /cần một vĩ độ N\/S/);
});
