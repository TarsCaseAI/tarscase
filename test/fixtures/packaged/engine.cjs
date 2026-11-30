const fs = require('node:fs'),
  path = require('node:path');
const file = (n) => path.join(process.env.QA_ROOT, n);
function reply() {
  if (process.env.QA_ROLE === 'A')
    fs.appendFileSync(file('local-effects'), '1');
  else fs.appendFileSync(file('effects'), 'once');
  console.log(JSON.stringify({ type: 'result', result: 'QA task completed' }));
}
if (process.argv.includes('--permission-prompt-tool')) {
  require('node:readline')
    .createInterface({ input: process.stdin })
    .once('line', reply);
} else {
  fs.readFileSync(0, 'utf8');
  reply();
}
