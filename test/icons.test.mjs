import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { renderIcon, windowsIcon, writeIcons } from '../scripts/icons.mjs';

test('Windows icon contains small DIBs and a high-resolution PNG with tray colors', () => {
  const icon = windowsIcon();
  const sizes = [];
  for (let i = 0; i < icon.readUInt16LE(4); i++) {
    const pos = 6 + i * 16;
    const n = icon[pos] || 256;
    sizes.push(n);
    const offset = icon.readUInt32LE(pos + 12);
    const bytes = icon.subarray(offset, offset + icon.readUInt32LE(pos + 8));
    if (n === 256) {
      assert.deepEqual(PNG.sync.read(bytes).data, renderIcon(n).data);
    } else {
      assert.equal(bytes.readUInt32LE(4), n);
      assert.equal(bytes.readUInt32LE(8), n * 2);
      assert.equal(bytes.readUInt16LE(14), 32);
    }
  }
  assert.deepEqual(sizes, [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]);
  const { data } = renderIcon(64);
  const pixel = (x, y) => [...data.subarray((64 * y + x) * 4, (64 * y + x + 1) * 4)];
  assert.equal(pixel(0, 0)[3], 0);
  assert.deepEqual(pixel(32, 6), [19, 146, 91, 255]);
  assert.deepEqual(pixel(32, 19), [255, 255, 255, 255]);
  assert.deepEqual(pixel(39, 37), [19, 146, 91, 255]);
});

test('desktop and indicator graphics share a source across macOS and Ubuntu', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-icons-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  writeIcons('darwin', dir);
  writeIcons('linux', dir);
  const read = file => readFile(join(dir, file));
  assert.deepEqual(await read('bridge.png'), await read('Bridge.iconset/icon_512x512.png'));
  assert.deepEqual(await read('tray-green.png'), await read('Bridge.iconset/icon_32x32@2x.png'));
  for (const color of ['green', 'grey', 'amber']) {
    const argb = await read('tray-' + color + '.argb');
    assert.equal(argb.length, 4096);
    const { data } = renderIcon(32, color);
    for (let i = 0; i < data.length; i += 4) {
      assert.equal(argb.readUInt32BE(i), data[i + 3] * 0x1000000 + data.readUIntBE(i, 3));
    }
  }
});
