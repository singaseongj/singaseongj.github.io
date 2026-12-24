import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { hostOf, request } from '../src/data/requests.js';
import { unzip } from '../src/data/zip.js';
import { redactSecrets } from '../src/data/quotes.js';

const KEY = 'K'.repeat(40);
const URL_WITH_KEY = `https://opendart.fss.or.kr/api/list.json?crtfc_key=${KEY}&corp_code=00126380`;
const answers = list => {
  const asked = [];
  const fetchImpl = async (url, options) => {
    asked.push({ url, options });
    const next = list[Math.min(asked.length, list.length) - 1];
    if (next instanceof Error) throw next;
    return next();
  };
  return { asked, fetchImpl };
};
const reply = (body, status = 200) => () => new Response(body, { status });

test('request returns the body in the shape that was asked for', async () => {
  const get = (body, as) => request(URL_WITH_KEY, { as, fetchImpl: answers([reply(body)]).fetchImpl });
  assert.deepEqual(await get('{"status":"000"}'), { status: '000' });
  assert.equal(await get('가나', 'text'), '가나');
  assert.deepEqual(await get('PK', 'buffer'), Buffer.from('PK'));
});

test('request tries again after a network error, 429 and 5xx, and not after another refusal', async () => {
  const flaky = answers([new TypeError(`fetch failed for ${URL_WITH_KEY}`), reply('busy', 503), reply('{"ok":1}')]);
  assert.deepEqual(await request(URL_WITH_KEY, { fetchImpl: flaky.fetchImpl, waitMs: 1 }), { ok: 1 });
  assert.equal(flaky.asked.length, 3);
  const refused = answers([reply('no', 403)]);
  await assert.rejects(request(URL_WITH_KEY, { fetchImpl: refused.fetchImpl, waitMs: 1 }), { message: 'opendart.fss.or.kr: HTTP 403', status: 403 });
  assert.equal(refused.asked.length, 1);
});

test('no message of request holds the address, the key or the answer', async () => {
  const cases = [
    [new TypeError(`fetch failed for ${URL_WITH_KEY}`)],
    [Object.assign(new Error(`timeout ${URL_WITH_KEY}`), { name: 'TimeoutError' })],
    [reply(`echo ${KEY}`, 500)],
    [reply(`echo ${KEY}`, 401)],
    [reply(`<html>${KEY}</html>`)],
  ];
  for (const list of cases) {
    const err = await request(URL_WITH_KEY, { fetchImpl: answers(list).fetchImpl, waitMs: 1, tries: 2 }).then(() => null, e => e);
    assert.ok(err instanceof Error);
    assert.ok(!`${err.stack}${JSON.stringify(err)}${String(err.cause ?? '')}`.includes(KEY), err.message);
    assert.match(err.message, /^opendart\.fss\.or\.kr: /);
  }
  assert.equal(hostOf('no address'), '');
});

test('redactSecrets hides the key of OpenDART and the one in the path of the Bank of Korea', () => {
  const ecos = `https://ecos.bok.or.kr/api/StatisticSearch/${KEY}/json/kr/1/100/817Y002/D/20261201/20261224/010200000`;
  const text = redactSecrets(`failed: ${URL_WITH_KEY} and ${ecos}`);
  assert.ok(!text.includes(KEY));
  assert.ok(text.includes('crtfc_key=REDACTED&corp_code=00126380'));
  assert.ok(text.includes('/api/StatisticSearch/REDACTED/json/kr/1/100/817Y002/'));
});

// A ZIP archive as OpenDART and the stock lists are packed: sizes in the directory, zeros in the local header. `extra` is the
// number of bytes that both headers have after the name, as those of the stock lists do.
function zipOf(files, { comment = '', flags = 0, extra = 0 } = {}) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const { name, data, method = 8, date = 0x5d98, time = 0x3c62 } of files) {
    const nameBytes = Buffer.from(name);
    const packed = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(extra, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(time, 12);
    entry.writeUInt16LE(date, 14);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt16LE(extra, 30);
    entry.writeUInt16LE(extra, 32); // a comment of the same length
    entry.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, Buffer.alloc(extra, 'x'), packed);
    directory.push(entry, nameBytes, Buffer.alloc(2 * extra, 'x'));
    offset += 30 + nameBytes.length + extra + packed.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([...parts, list, end, Buffer.from(comment)]);
}

test('unzip reads stored and deflated entries and their time', () => {
  const text = Buffer.from('가나다 '.repeat(5000));
  const files = unzip(zipOf([{ name: 'CORPCODE.xml', data: text }, { name: 'a.txt', data: Buffer.from('hi'), method: 0 }], { comment: 'PK' }));
  assert.deepEqual(files.map(file => file.name), ['CORPCODE.xml', 'a.txt']);
  assert.ok(files[0].data.equals(text));
  assert.equal(files[1].data.toString(), 'hi');
  assert.equal(files[0].modified, '2026-12-24T07:35:04');
  const more = unzip(zipOf([{ name: 'a.txt', data: Buffer.from('first') }, { name: 'b.txt', data: Buffer.from('second') }], { extra: 28 }));
  assert.deepEqual(more.map(({ name, data }) => [name, data.toString()]), [['a.txt', 'first'], ['b.txt', 'second']]);
});

test('unzip refuses what it cannot read', () => {
  const good = zipOf([{ name: 'a', data: Buffer.from('text'.repeat(100)) }]);
  assert.throws(() => unzip(Buffer.from('<result><status>010</status></result>')), /not a ZIP archive/);
  assert.throws(() => unzip(Buffer.alloc(0)), /not a ZIP archive/);
  assert.throws(() => unzip(good, { maxBytes: 100 }), /too large/);
  assert.throws(() => unzip(zipOf([{ name: 'a', data: Buffer.from('x') }], { flags: 1 })), /encrypted/);
  assert.throws(() => unzip(zipOf([{ name: 'a', data: Buffer.from('x'), method: 0 }].map(file => ({ ...file, method: 12 })))), /unknown ZIP method|broken/);
});

test('unzip refuses an entry that was damaged on the way, also when its size is still right', () => {
  const text = Buffer.from('N'.repeat(50));
  const damaged = zipOf([{ name: 'a', data: text, method: 0 }]);
  damaged[31 + 20] = 'Y'.charCodeAt(0); // one letter of the content, which begins after the 30 bytes of the header and the name
  assert.throws(() => unzip(damaged), /ZIP entry is damaged/);
  // No flipped bit of a packed entry gives another text.
  const packed = zipOf([{ name: 'a', data: Buffer.from(Array.from({ length: 400 }, (_, i) => (i % 7 ? 'N' : String(i))).join('')) }]);
  const [{ data }] = unzip(packed);
  for (let bit = 0; bit < packed.length * 8; bit += 1) {
    const copy = Buffer.from(packed);
    copy[bit >> 3] ^= 1 << (bit % 8);
    let files = [];
    try { files = unzip(copy); } catch { continue; }
    for (const file of files) assert.ok(file.data.equals(data), `bit ${bit}`);
  }
});
