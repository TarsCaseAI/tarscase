// Run with electron build/icons.cjs after changing src/icon.svg.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.whenReady().then(async () => {
  const src = path.join(__dirname, '../src');
  const svg = fs.readFileSync(path.join(src, 'icon.svg')).toString('base64');
  const window = new BrowserWindow({ show: false });
  await window.loadURL('about:blank');
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256, 512];
  const images = await window.webContents.executeJavaScript(`(async () => {
    const img = new Image();
    img.src = "data:image/svg+xml;base64,${svg}";
    await img.decode();
    return ${JSON.stringify(sizes)}.map(size => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      canvas.getContext("2d").drawImage(img, 0, 0, size, size);
      return canvas.toDataURL("image/png").split(",")[1];
    });
  })()`);
  const buffers = images.map(image => Buffer.from(image, 'base64'));
  fs.writeFileSync(path.join(src, 'icon.png'), buffers.pop());
  const header = Buffer.alloc(6 + buffers.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(buffers.length, 4);
  let offset = header.length;
  buffers.forEach((png, i) => {
    const entry = 6 + 16 * i;
    header[entry] = header[entry + 1] = sizes[i] % 256;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  fs.writeFileSync(path.join(__dirname, 'icon.ico'), Buffer.concat([header, ...buffers]));
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
