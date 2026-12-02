const { Transform } = require('node:stream');

// Count bytes before readline or the ACP SDK can accumulate an unterminated record.
function boundedEngineOutput(stdout) {
  const maxLine = 16 * 1024 * 1024;
  let bytes = 0;
  const output = new Transform({
    transform(chunk, encoding, callback) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        bytes += (newline < 0 ? chunk.length : newline) - start;
        if (bytes > maxLine) return callback(Error('引擎单行输出超过 16 MiB。'));
        if (newline < 0) break;
        bytes = 0;
        start = newline + 1;
      }
      callback(null, chunk);
    },
  });
  stdout.once('error', error => output.destroy(error));
  output.once('error', () => stdout.destroy());
  return stdout.pipe(output);
}

module.exports = { boundedEngineOutput };
