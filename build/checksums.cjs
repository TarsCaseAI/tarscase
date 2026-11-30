const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

const dist = path.join(__dirname, '../dist');
const names = [`tarscase-${version}-x64-setup.exe`, 'tarscase-machine-directory.zip'];
const sums = names.map(name => {
  const hash = createHash('sha256').update(readFileSync(path.join(dist, name))).digest('hex');
  return `${hash}  ${name}`;
});
writeFileSync(path.join(dist, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
