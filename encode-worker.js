'use strict';
// Prepares one frame for the switcher off the main thread: PNG -> pre-multiplied RGBA -> 10-bit YUVA -> RLE.
// The result is what atem-connection would build itself inside uploadClip().
const { parentPort } = require('worker_threads');
const fs = require('fs');
const { createHash } = require('crypto');
const { PNG } = require('pngjs');
const { convertRGBAToYUV422 } = require('atem-connection/dist/lib/converters/rgbaToYuv422');
const { encodeRLE } = require('atem-connection/dist/lib/converters/rle');

parentPort.on('message', ({ id, file, w, h }) => {
  try {
    const png = PNG.sync.read(fs.readFileSync(file));
    if (png.width !== w || png.height !== h) throw new Error(`frame size ${png.width}x${png.height} ≠ ${w}x${h}`);
    const d = png.data;
    // pre-multiply fill by key so the DSK can run in Pre Multiplied mode
    for (let p = 0; p < d.length; p += 4) {
      const a = d[p + 3];
      if (a === 255) continue;
      if (a === 0) { d[p] = d[p + 1] = d[p + 2] = 0; continue; }
      d[p] = (d[p] * a + 127) / 255 | 0;
      d[p + 1] = (d[p + 1] * a + 127) / 255 | 0;
      d[p + 2] = (d[p + 2] * a + 127) / 255 | 0;
    }
    const raw = convertRGBAToYUV422(w, h, d);
    const data = new Uint8Array(encodeRLE(raw)); // own copy, so it can be handed over without copying again
    const hash = createHash('md5').update(raw).digest('base64');
    parentPort.postMessage({ id, data, rawDataLength: raw.length, hash }, [data.buffer]);
  } catch (e) {
    parentPort.postMessage({ id, error: String(e && e.message || e) });
  }
});
