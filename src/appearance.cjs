const fs = require('node:fs');
const themes = new Set(['system', 'light', 'dark']);

function loadTheme(file) {
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    if (themes.has(value)) return value;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('无法读取外观设置', error.code);
  }
  return 'system';
}

function saveTheme(file, value) {
  if (!themes.has(value)) throw Error('无效的外观设置。');
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, value, 'utf8');
  fs.renameSync(temp, file);
}

module.exports = { loadTheme, saveTheme };
