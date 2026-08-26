import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const expectedTools = [
  'check_debug_server', 'connect_debugger', 'disconnect_debugger',
  'list_debug_targets', 'set_auto_attach', 'attach_targets', 'detach_targets',
  'poll_debug_events', 'get_call_stack', 'get_local_variables',
  'evaluate_expression', 'continue_or_step', 'suspend_target',
  'set_breakpoints', 'resolve_source_module',
];

const client = new Client({ name: '1c-debug-mcp-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/server.cjs'],
  cwd: process.cwd(),
  stderr: 'pipe',
});

try {
  await client.connect(transport);
  const response = await client.listTools();
  const actual = response.tools.map(tool => tool.name);
  const missing = expectedTools.filter(name => !actual.includes(name));
  if (missing.length) throw new Error(`Missing tools: ${missing.join(', ')}`);
  console.log(JSON.stringify({ status: 'ok', toolCount: actual.length, tools: actual }, null, 2));
} finally {
  await client.close();
}
