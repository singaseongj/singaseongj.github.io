// Reads the ZIP archives in which OpenDART sends its company list and Korea Investment & Securities its stock lists.
import { crc32, inflateRawSync } from 'node:zlib';

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

// "2026-12-24T07:35:04" from the date and time words of an entry. A ZIP archive names no time zone.
function dosTime(date, time) {
  const two = value => String(value).padStart(2, '0');
  const day = `${1980 + (date >> 9)}-${two((date >> 5) & 15)}-${two(date & 31)}`;
  return `${day}T${two(time >> 11)}:${two((time >> 5) & 63)}:${two((time & 31) * 2)}`;
}

/**
 * The files of a ZIP archive as [{ name, modified, data }], in the order of its directory. `modified` is the local
 * time that the archive gives. Throws when the buffer is not such an archive, an entry is damaged, encrypted or packed
 * in another way than stored or deflated, or the unpacked size passes maxBytes.
 */
export function unzip(buffer, { maxBytes = 100 * 1024 * 1024 } = {}) {
  // The end record is 22 bytes long and can be followed by a comment of up to 65,535 bytes.
  let end = buffer.length - 22;
  const lowest = Math.max(0, end - 0xffff);
  while (end >= lowest && buffer.readUInt32LE(end) !== END_OF_DIRECTORY) end -= 1;
  if (end < lowest || end < 0) throw new Error('not a ZIP archive');
  const files = [];
  let left = maxBytes;
  let at = buffer.readUInt32LE(end + 16);
  for (let count = buffer.readUInt16LE(end + 10); count > 0; count -= 1) {
    if (buffer.readUInt32LE(at) !== DIRECTORY_ENTRY) throw new Error('broken ZIP directory');
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const modified = dosTime(buffer.readUInt16LE(at + 14), buffer.readUInt16LE(at + 12));
    const checksum = buffer.readUInt32LE(at + 16);
    const packedSize = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    if (flags & 1) throw new Error('encrypted ZIP entry');
    if (size > left) throw new Error('ZIP archive is too large');
    if (buffer.readUInt32LE(local) !== LOCAL_HEADER) throw new Error('broken ZIP entry');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const packed = buffer.subarray(start, start + packedSize);
    if (packed.length !== packedSize) throw new Error('ZIP archive is cut off');
    let data;
    if (method === STORED) data = Buffer.from(packed);
    else if (method === DEFLATED) data = inflateRawSync(packed, { maxOutputLength: Math.max(1, size) });
    else throw new Error(`unknown ZIP method ${method}`);
    if (data.length !== size) throw new Error('ZIP entry has the wrong size');
    // A damaged entry can unpack to the right size with another letter in it, and one letter is a warning of the exchange.
    if (crc32(data) !== checksum) throw new Error('ZIP entry is damaged');
    left -= size;
    files.push({ name, modified, data });
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return files;
}
