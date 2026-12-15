'use strict';
// Host-side cache of Xcode's iOS DeviceSupport symbol dumps. A dump is one
// tar.gz named after the Xcode folder (for example "iPhone12,1 26.6.1 (23G83)").

const fs = require('node:fs');
const path = require('node:path');

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._(),+-]{0,127}$/;
const SUFFIX = '.tar.gz';

function validName(name) {
  return typeof name === 'string' && NAME.test(name);
}

class DeviceSupportCache {
  constructor(directory) {
    this.directory = directory;
  }

  ensure() {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }

  fileFor(name) {
    if (!validName(name)) throw new Error('invalid DeviceSupport name');
    return path.join(this.directory, `${name}${SUFFIX}`);
  }

  has(name) {
    if (!validName(name)) return false;
    try {
      return fs.statSync(this.fileFor(name)).isFile();
    } catch {
      return false;
    }
  }

  list() {
    let names = [];
    try {
      names = fs.readdirSync(this.directory);
    } catch {
      return [];
    }
    const entries = [];
    for (const file of names) {
      if (!file.endsWith(SUFFIX)) continue;
      const name = file.slice(0, -SUFFIX.length);
      if (!validName(name)) continue;
      try {
        const stat = fs.statSync(path.join(this.directory, file));
        if (!stat.isFile()) continue;
        entries.push({
          name,
          path: path.join(this.directory, file),
          bytes: stat.size,
          savedAt: stat.mtime.toISOString(),
        });
      } catch {
        // Removed while listing.
      }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
  }

  summary() {
    const entries = this.list().map((entry) => ({
      name: entry.name,
      bytes: entry.bytes,
      savedAt: entry.savedAt,
    }));
    return {
      entries,
      count: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    };
  }

  /** Move a completed download into the cache. */
  commit(name, temporary) {
    this.ensure();
    const target = this.fileFor(name);
    fs.renameSync(temporary, target);
    const stat = fs.statSync(target);
    return { name, path: target, bytes: stat.size, savedAt: stat.mtime.toISOString() };
  }

  clear() {
    for (const entry of this.list()) {
      try {
        fs.unlinkSync(entry.path);
      } catch {
        // Already gone.
      }
    }
  }
}

module.exports = { DeviceSupportCache, validName };
