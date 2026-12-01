const fs = require('node:fs'),
  path = require('node:path');
const file = (n) => path.join(process.env.QA_ROOT, n);
function reply() {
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
  fs.readFileSync(0, 'utf8');
  reply();
}
