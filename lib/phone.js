'use strict';
// Local USB iPhone discovery. Only Linux sysfs is needed for the host side of the bridge.

const fs = require('node:fs');

const SYSFS_USB = '/sys/bus/usb/devices';
const APPLE_VENDOR = '05ac';
const IPHONE_PRODUCTS = new Set(['12a8', '12ab']);

function formatUdid(serial) {
  const clean = String(serial || '').trim();
  if (/^[0-9A-Fa-f]{24}$/.test(clean)) {
    return `${clean.slice(0, 8).toUpperCase()}-${clean.slice(8).toUpperCase()}`;
  }
  return clean;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/** First attached Apple iPhone/iPad, or {present:false}. */
function detectPhone(root = SYSFS_USB) {
  let entries = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return { present: false, serial: '', udid: '', name: '' };
  }
  for (const entry of entries) {
    if (entry.includes(':')) continue;
    const base = `${root}/${entry}`;
    const vendor = readText(`${base}/idVendor`).toLowerCase();
    const productId = readText(`${base}/idProduct`).toLowerCase();
    if (vendor !== APPLE_VENDOR || !IPHONE_PRODUCTS.has(productId)) continue;
    const serial = readText(`${base}/serial`);
    if (!serial) continue;
    return {
      present: true,
      serial,
      udid: formatUdid(serial),
      name: readText(`${base}/product`) || 'iPhone',
      bus: readText(`${base}/busnum`),
      address: readText(`${base}/devnum`),
    };
  }
  return { present: false, serial: '', udid: '', name: '' };
}

module.exports = { detectPhone, formatUdid };
