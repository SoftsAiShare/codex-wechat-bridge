import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

// Coordinates and status colors match DrawIcon in windows/Tray.cs.
const colors = { green: [19, 146, 91], amber: [213, 132, 21], grey: [103, 116, 126] };
function stroke(x, y, dx, dy) {
  const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy)));
  return (x - t * dx) ** 2 + (y - t * dy) ** 2 <= 2.5 ** 2;
}
function white(x, y) {
  const bubble = ((x - 32) / 22) ** 2 + ((y - 30.5) / 17.5) ** 2 <= 1;
  const tail = (x - 17) * 15 >= (53 - y) * 2 && (x - 17) * 11 <= (53 - y) * 17 &&
    (y - 38) * 15 >= (x - 19) * 4;
  return (bubble || tail) && !stroke(x - 22, y - 24, 7, 7) &&
    !stroke(x - 29, y - 31, -7, 6) && !stroke(x - 35, y - 37, 7, 0);
}

export function renderIcon(size, color = 'green') {
  const rgb = colors[color];
  const samples = size <= 64 ? 8 : size <= 256 ? 4 : 2;
  const step = 64 / (size * samples);
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let visible = 0, light = 0;
    for (let j = 0; j < samples; j++) for (let i = 0; i < samples; i++) {
      const u = (x * samples + i + 0.5) * step, v = (y * samples + j + 0.5) * step;
      if ((u - 32) ** 2 + (v - 32) ** 2 > 31 ** 2) continue;
      visible++;
      if (white(u, v)) light++;
    }
    if (!visible) continue;
    const index = 4 * (y * size + x);
    for (let c = 0; c < 3; c++) data[index + c] = Math.round(rgb[c] + (255 - rgb[c]) * light / visible);
    data[index + 3] = Math.round(255 * visible / (samples * samples));
  }
  return { width: size, height: size, data };
}

// Older Win32 consumers need DIBs for small sizes. The 256px entry uses PNG.
function bitmap({ width: n, data }) {
  const maskStride = Math.ceil(n / 32) * 4;
  const dib = Buffer.alloc(40 + data.length + n * maskStride);
  dib.writeUInt32LE(40);
  dib.writeUInt32LE(n, 4);
  dib.writeUInt32LE(n * 2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  dib.writeUInt32LE(data.length, 20);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const from = 4 * ((n - y - 1) * n + x), to = 40 + 4 * (y * n + x);
    dib[to] = data[from + 2]; dib[to + 1] = data[from + 1];
    dib[to + 2] = data[from]; dib[to + 3] = data[from + 3];
    if (!data[from + 3]) dib[40 + data.length + y * maskStride + (x >> 3)] |= 128 >> (x % 8);
  }
  return dib;
}

export function windowsIcon() {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  const images = sizes.map((size, i) => {
    const entry = 6 + i * 16;
    const icon = renderIcon(size);
    const bytes = size === 256 ? PNG.sync.write(icon) : bitmap(icon);
    header[entry] = header[entry + 1] = size % 256;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(bytes.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += bytes.length;
    return bytes;
  });
  return Buffer.concat([header, ...images]);
}

export function writeIcons(platform, dir) {
  mkdirSync(dir, { recursive: true });
  const save = (name, bytes) => writeFileSync(join(dir, name), bytes);
  if (platform === 'win32') return save('bridge.ico', windowsIcon());
  if (platform === 'darwin') {
    mkdirSync(join(dir, 'Bridge.iconset'), { recursive: true });
    for (const n of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
      save(`Bridge.iconset/icon_${n}x${n}${scale === 2 ? '@2x' : ''}.png`, PNG.sync.write(renderIcon(n * scale)));
    }
    for (const color of Object.keys(colors)) save('tray-' + color + '.png', PNG.sync.write(renderIcon(64, color)));
  } else if (platform === 'linux') {
    save('bridge.png', PNG.sync.write(renderIcon(512)));
    for (const color of Object.keys(colors)) {
      const { data } = renderIcon(32, color);
      for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3];
        data.copyWithin(i + 1, i, i + 3);
        data[i] = alpha;
      }
      save('tray-' + color + '.argb', data);
    }
  } else throw new Error('Unsupported icon format');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeIcons(process.argv[2], process.argv[3]);
}
