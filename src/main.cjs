const { app } = require('electron');
const path = require('node:path');

const profile =
  process.env.TARSCASE_PROFILE ||
  path.join(app.getPath('appData'), 'tarscase-studio');
const desktop = !!process.send && process.argv.includes('--tarscase-desktop');
// The host retains the original profile and its OS-encrypted credentials.
app.setPath('userData', desktop ? path.join(profile, 'desktop') : profile);
app.setAppUserModelId('dev.simpledavid.tarscase.studio');
if (process.argv.includes('--maintenance')) {
  require('./maintenance.cjs').runCommand(
    process.argv.slice(process.argv.indexOf('--maintenance') + 1),
  );
  app.exit(process.exitCode || 0);
} else if (desktop) require('./desktop.cjs').startDesktop();
else require('./task-host.cjs');
