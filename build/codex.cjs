const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const adapter = path.join(root, 'node_modules/tarscase-codex-acp-source');
const core = path.join(
  root,
  'node_modules/tarscase-acp-core-source/src/index.ts',
);

// Keep auto review in ordinary chats read-only, the same sandbox as manual review.
const readOnlyAuto = {
  name: 'tarscase-read-only-auto-review',
  setup(build) {
    build.onLoad({ filter: /[\\/]AgentMode\.ts$/ }, ({ path: source }) => {
      const text = fs.readFileSync(source, 'utf8');
      const anchor = '            AgentMode.ReadOnly,';
      if (!text.includes(anchor))
        throw Error('The pinned Codex permission modes changed.');
      return {
        loader: 'ts',
        contents: text.replace(
          anchor,
          anchor +
            `
            new AgentMode("read-only-auto-review", "Read-only (auto review)", "Read-only chat with automatic approval review.",
                "auto_review", "on-request", "auto_review", AgentMode.ReadOnly.sandboxPolicy, "read-only"),`,
        ),
      };
    });
  },
};

esbuild
  .build({
    entryPoints: [path.join(adapter, 'src/index.ts')],
    outfile: path.join(__dirname, 'codex-adapter.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['@openai/codex'],
    alias: { 'acp-extension-core': core },
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url); delete process.env.ELECTRON_RUN_AS_NODE;",
    },
    plugins: [readOnlyAuto],
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
