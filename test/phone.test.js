'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectPhone, formatUdid } = require('../lib/phone');

function fakeDevice(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, value] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), value);
}

test('detectPhone matches an Apple iPhone and formats its UDID', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-ci-phone-'));
  try {
    fakeDevice(root, '1-1', {
      idVendor: '05ac\n', idProduct: '12a8\n', serial: '0000803000064C3E0E46802E\n',
      product: 'iPhone\n', busnum: '1\n', devnum: '10\n',
    });
    fakeDevice(root, '1-2', {
      idVendor: '05ac\n', idProduct: '12ab\n', serial: '00008110000123456789ABCD\n',
      product: 'iPad\n',
    });
    const found = detectPhone(root);
    assert.equal(found.present, true);
    assert.equal(found.udid, '00008030-00064C3E0E46802E');
    assert.equal(found.name, 'iPhone');
    assert.equal(formatUdid('00008110000123456789ABCD'), '00008110-000123456789ABCD');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detectPhone ignores unrelated USB devices and missing sysfs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-ci-phone-'));
  try {
    fakeDevice(root, '1-1', { idVendor: '046d\n', idProduct: 'c099\n', serial: 'x\n' });
    assert.equal(detectPhone(root).present, false);
    assert.equal(detectPhone(path.join(root, 'nope')).present, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
