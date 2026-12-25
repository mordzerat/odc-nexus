#!/usr/bin/env node
/**
 * zip.cjs — Minimal ZIP archive writer (Node.js standard library only) used by
 * package.cjs to turn each built artifact folder into one distributable file.
 *
 * Writes classic (non-ZIP64) archives: every entry and the whole archive must
 * stay under 4 GiB, which a ~360 MB Electron app folder does. Entries are
 * deflated (or stored when deflate does not shrink them) and carry Unix mode
 * bits in the external attributes so executables stay executable when the
 * archive is extracted with `unzip` on Linux.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const LIMIT = 0xffffffff;

/**
 * @sps zip.crc32
 * @what Compute the CRC-32 (IEEE) of a buffer, using zlib.crc32 when the
 * running Node.js has it and a table-driven fallback otherwise.
 * @params {Buffer} buf - Bytes to checksum.
 * @sideEffects Builds and caches the fallback lookup table on first use.
 * @returns {number} Unsigned 32-bit CRC.
 */
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!crc32.table) {
    crc32.table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc32.table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = crc32.table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @sps zip.dosDateTime
 * @what Encode a Date as the MS-DOS time and date words ZIP headers use
 * (2-second resolution, years clamped to 1980..2107).
 * @params {Date} d - Timestamp to encode.
 * @sideEffects none
 * @returns {{time: number, date: number}} DOS time and date words.
 */
function dosDateTime(d) {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * @sps zip.listEntries
 * @what Walk a directory and list every file and folder below it as archive
 * entries with forward-slash names prefixed by the folder's own name, sorted
 * so the archive layout is deterministic.
 * @params {string} rootDir - Folder to archive.
 * @sideEffects Reads the directory tree (no writes).
 * @returns {Array<{name: string, full: string, dir: boolean}>} Entries, parents before children.
 */
function listEntries(rootDir) {
  const base = path.basename(rootDir);
  const out = [{ name: base + '/', full: rootDir, dir: true }];
  // @sps zip.listEntries.walk
  // @what Recursively append the entries below one directory.
  // @params {string} dir - Absolute directory path.
  // @params {string} rel - Its archive-relative name (with trailing slash).
  // @sideEffects Pushes onto the enclosing `out` list; reads the directory.
  const walk = (dir, rel) => {
    const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        out.push({ name: rel + it.name + '/', full, dir: true });
        walk(full, rel + it.name + '/');
      } else if (it.isFile()) {
        out.push({ name: rel + it.name, full, dir: false });
      }
    }
  };
  walk(rootDir, base + '/');
  return out;
}

/**
 * @sps zip.unixMode
 * @what Decide the Unix permission bits an entry gets: folders and Linux
 * executables (extension-less files, shared objects, the Electron helpers)
 * 0755, everything else 0644. Windows artifacts carry 0644 files.
 * @params {string} name - Archive entry name.
 * @params {boolean} dir - Whether the entry is a folder.
 * @params {string} platform - Target platform of the artifact (win32 | linux).
 * @sideEffects none
 * @returns {number} Permission bits (without the file-type bits).
 */
function unixMode(name, dir, platform) {
  if (dir) return 0o755;
  if (platform !== 'linux') return 0o644;
  const leaf = name.slice(name.lastIndexOf('/') + 1);
  if (/\.so(\.\d+)*$/.test(leaf)) return 0o755;
  if (leaf === 'chrome-sandbox' || leaf === 'chrome_crashpad_handler') return 0o755;
  if (!leaf.includes('.') && !name.includes('/resources/')) return 0o755;
  return 0o644;
}

/**
 * @sps zip.writeZip
 * @what Archive a folder into a ZIP file: deflate each file (store when that
 * does not shrink it), write local headers, the central directory, and the
 * end record, then rename the temporary file into place.
 * @params {string} srcDir - Folder to archive; its own name becomes the top-level entry.
 * @params {string} outFile - Destination .zip path (overwritten).
 * @params {{platform?: string, mtime?: Date}} [opts] - Target platform for Unix modes; fixed timestamp for every entry (default: each file's mtime).
 * @sideEffects Reads every file below srcDir; writes outFile (via outFile + '.tmp').
 * @returns {{entries: number, bytes: number}} Entry count and archive size.
 * @throws {Error} When an entry or the archive would exceed the non-ZIP64 4 GiB limits.
 */
function writeZip(srcDir, outFile, opts = {}) {
  const platform = opts.platform || process.platform;
  const tmp = outFile + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  const central = [];
  let offset = 0;
  // @sps zip.writeZip.put
  // @what Append a buffer to the archive and advance the running offset.
  // @params {Buffer} buf - Bytes to write.
  // @sideEffects Writes to the open archive file descriptor.
  const put = (buf) => { fs.writeSync(fd, buf); offset += buf.length; };
  try {
    const entries = listEntries(srcDir);
    for (const e of entries) {
      const nameBuf = Buffer.from(e.name, 'utf8');
      const stat = fs.statSync(e.full);
      const { time, date } = dosDateTime(opts.mtime || stat.mtime);
      let data = Buffer.alloc(0);
      let method = 0;
      let crc = 0;
      let size = 0;
      if (!e.dir) {
        const raw = fs.readFileSync(e.full);
        if (raw.length >= LIMIT) throw new Error('zip: entry too large for a non-ZIP64 archive: ' + e.name);
        crc = crc32(raw);
        size = raw.length;
        const deflated = zlib.deflateRawSync(raw, { level: 9 });
        if (deflated.length < raw.length) { data = deflated; method = 8; } else { data = raw; }
      }
      if (offset >= LIMIT) throw new Error('zip: archive exceeds the non-ZIP64 4 GiB limit');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      const headerOffset = offset;
      put(local); put(nameBuf); if (data.length) put(data);
      const mode = (e.dir ? 0o040000 : 0o100000) | unixMode(e.name, e.dir, platform);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, spec 2.0
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(method, 10);
      cen.writeUInt16LE(time, 12);
      cen.writeUInt16LE(date, 14);
      cen.writeUInt32LE(crc, 16);
      cen.writeUInt32LE(data.length, 20);
      cen.writeUInt32LE(size, 24);
      cen.writeUInt16LE(nameBuf.length, 28);
      cen.writeUInt32LE(((mode << 16) | (e.dir ? 0x10 : 0)) >>> 0, 38);
      cen.writeUInt32LE(headerOffset, 42);
      central.push(Buffer.concat([cen, nameBuf]));
    }
    if (entries.length > 0xffff) throw new Error('zip: too many entries for a non-ZIP64 archive');
    const cdStart = offset;
    for (const c of central) put(c);
    const cdSize = offset - cdStart;
    if (offset >= LIMIT) throw new Error('zip: archive exceeds the non-ZIP64 4 GiB limit');
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(cdStart, 16);
    put(end);
    fs.closeSync(fd);
    fs.renameSync(tmp, outFile);
    return { entries: entries.length, bytes: offset };
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

/**
 * @sps zip.readZip
 * @what Parse a ZIP written by writeZip (or any classic, non-ZIP64 archive
 * without data descriptors) and return each entry's name, mode, and inflated
 * bytes, verifying every CRC. Used by the unit suite and to self-check a fresh
 * archive before it is checksummed.
 * @params {string} file - Archive path.
 * @sideEffects Reads the archive file.
 * @returns {Array<{name: string, mode: number, data: Buffer}>} Entries in central-directory order.
 * @throws {Error} When the end record is missing or a CRC does not match.
 */
function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const attr = buf.readUInt32LE(p + 38);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(lho + 26);
    const lExtraLen = buf.readUInt16LE(lho + 28);
    const start = lho + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    if (crc32(data) !== crc) throw new Error('zip: CRC mismatch for ' + name);
    out.push({ name, mode: (attr >>> 16) & 0o7777, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

module.exports = { crc32, dosDateTime, listEntries, unixMode, writeZip, readZip };
