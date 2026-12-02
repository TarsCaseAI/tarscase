const fs = require('node:fs'),
  path = require('node:path');
const file = (n) => path.join(process.env.QA_ROOT, n);
function reply(input) {
  if (input.includes('QA wait for stop')) {
    fs.writeFileSync(file('running-for-stop'), '1');
    setTimeout(() => process.exit(1), 30000);
    return;
  }
  if (process.env.QA_ROLE === 'A')
    fs.appendFileSync(file('local-effects'), '1');
  else {
    fs.appendFileSync(file('effects'), 'once');
    if (!process.env.TARSCASE_PEER_ASAR) fs.writeFileSync('peer.txt', 'remote file\n');
  }
  const option = flag => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null;
  const session = option('--resume') || require('node:crypto').randomUUID();
  console.log(JSON.stringify({ type: 'result', session_id: session, result: 'QA task completed · ' + option('--model') }));
}
if (process.argv.includes('--permission-prompt-tool')) {
  require('node:readline')
    .createInterface({ input: process.stdin })
    .once('line', reply);
} else {
  reply(fs.readFileSync(0, 'utf8'));
}
