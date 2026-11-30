const fs = require('node:fs');
const path = require('node:path');
const MAX_BYTES = 16 * 1024 * 1024;
function extension(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpeg';
  if (
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'webp';
  throw Error('请粘贴 PNG、JPEG 或 WebP 图片。');
}
function validate(images) {
  if (!Array.isArray(images) || images.length > 4)
    throw Error('每条消息最多附加 4 张图片。');
  if (!images.length) return [];
  let total = 0;
  return images.map((image, index) => {
    if (
      !(image instanceof Uint8Array) ||
      !image.byteLength ||
      (total += image.byteLength) > MAX_BYTES
    )
      throw Error('每条消息的图片总大小不能超过 16 MiB。');
    const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
    return { bytes, name: String(index + 1) + '.' + extension(bytes) };
  });
}
function save(data, run, images) {
  const items = validate(images);
  if (!items.length) return [];
  const dir = path.join(data, 'images', run);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  const written = [];
  try {
    for (const item of items) {
      const file = path.join(dir, item.name);
      written.push(file);
      fs.writeFileSync(file, item.bytes, { flag: 'wx' });
    }
    return written;
  } catch (e) {
    for (const file of written) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
    throw e;
  }
}
function paths(data, run) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(run)) return [];
  const dir = path.join(data, 'images', run);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .sort()
    .filter((name) => /^[1-4]\.(png|jpeg|webp)$/.test(name))
    .map((name) => path.join(dir, name));
}
function read(data, run) {
  return paths(data, run).map((file) => ({
    mime: 'image/' + path.extname(file).slice(1),
    bytes: fs.readFileSync(file),
  }));
}
function remove(data, run) {
  const files = paths(data, run);
  for (const file of files) fs.unlinkSync(file);
  if (files.length) fs.rmdirSync(path.dirname(files[0]));
}
module.exports = { validate, save, read, paths, remove };
