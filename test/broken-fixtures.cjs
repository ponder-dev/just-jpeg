// Damaged files the structure does not show: everything is where the file says,
// and only the decoder can tell.
const zlib = require('node:zlib');

/** A grey 64x64 TIFF packed with deflate; `keep` cuts its packed picture short. */
function zipTiff(keep = 1) {
  const whole = zlib.deflateSync(Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7919) % 251)));
  const data = whole.subarray(0, Math.floor(whole.length * keep));
  const tags = [[256, 64], [257, 64], [258, 8], [259, 8], [262, 1], [273, 8], [278, 64], [279, data.length]];
  const head = Buffer.from([0x49, 0x49, 42, 0, 0, 0, 0, 0]);
  head.writeUInt32LE(8 + data.length, 4);
  const ifd = Buffer.alloc(2 + tags.length * 12 + 4);
  ifd.writeUInt16LE(tags.length, 0);
  tags.forEach(([tag, value], i) => {
    ifd.writeUInt16LE(tag, 2 + i * 12);
    ifd.writeUInt16LE(4, 4 + i * 12);
    ifd.writeUInt32LE(1, 6 + i * 12);
    ifd.writeUInt32LE(value, 10 + i * 12);
  });
  return Buffer.concat([head, data, ifd]);
}

module.exports = { zipTiff };
