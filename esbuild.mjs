import { build } from 'esbuild';

await build({
  entryPoints: ['src/mcp/server.ts'],
  outfile: 'dist/server.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  legalComments: 'external',
});
