const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const pattern = new RegExp('^tarscase://conversation/(' + uuid + ')(?:[?]device=([a-f0-9]{64}))?$', 'i');

function sessionLink(task, device) {
  const url = 'tarscase://conversation/' + task + (device ? '?device=' + device : '');
  parseSessionLink(url);
  return url;
}
function parseSessionLink(url) {
  const match = typeof url === 'string' && pattern.exec(url);
  if (!match) throw Error('会话链接无效。');
  return { task: match[1].toLowerCase(), device: match[2]?.toLowerCase() };
}
function launchLink(args) {
  return args.find(arg => pattern.test(arg));
}
module.exports = { sessionLink, parseSessionLink, launchLink };
