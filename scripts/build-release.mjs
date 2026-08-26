import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const output = path.join(root, 'release-payload');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

await Promise.all([
  cp(path.join(root, 'dist', 'server.cjs'), path.join(output, 'server.cjs')),
  cp(path.join(root, 'dist', 'server.cjs.map'), path.join(output, 'server.cjs.map')),
  cp(path.join(root, 'README.md'), path.join(output, 'README.md')),
  cp(path.join(root, 'LICENSE'), path.join(output, 'LICENSE')),
]);

const profile = JSON.parse(await readFile(path.join(root, 'mcp.profile.json'), 'utf8'));
await writeFile(path.join(output, 'mcp.json'), `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
await writeFile(path.join(output, 'package.json'), `${JSON.stringify({
  name: '1c-debug-mcp-runtime',
  version: '0.1.0',
  private: true,
  description: 'Portable runtime payload for 1C Debug MCP',
  license: 'MIT',
  engines: { node: '>=20' },
  scripts: { start: 'node server.cjs' },
}, null, 2)}\n`, 'utf8');

console.log(`Release payload created: ${output}`);
