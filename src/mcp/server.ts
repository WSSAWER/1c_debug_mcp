import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import { RdbgClient } from '../debug/rdbgClient';
import { AttachDebugUiResult, type DebugTargetId, type RDbgBaseRequest } from '../debug/rdbgTypes';
import { getExtensionVersionHash, getModuleInfoByPath } from '../debug/metadataProvider';
import { RDBG_AUTO_ATTACH_TARGET_TYPES, expandAutoAttachTypesForRdbg } from '../debug/debugTargetTypes';

type Session = { client: RdbgClient; base: RDbgBaseRequest; host: string; port: number; sourceRoot?: string; targets: Map<string, DebugTargetId>; events: unknown[]; callStacks: Map<string, unknown[]>; pollTimer?: NodeJS.Timeout; pollInFlight: boolean };
let active: Session | undefined;

const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });
function current(): Session {
  if (!active) throw new Error('No active RDBG session. Call connect_debugger first.');
  return active;
}
async function targets(s: Session): Promise<DebugTargetId[]> {
  const response = await s.client.getDbgTargets(s.base);
  const items = Array.isArray(response.id) ? response.id : response.id ? [response.id] : [];
  s.targets = new Map(items.filter(item => item.id).map(item => [item.id, item]));
  return items;
}

async function attachTargetIds(s: Session, targetIds: string[]) {
  const attached: string[] = [];
  const failed: Array<{ targetId: string; error: string }> = [];
  if (!targetIds.length) return { attached, failed };

  await s.client.clearBreakOnNextStatement(s.base);
  for (const id of targetIds) {
    try {
      await s.client.attachDetachDbgTargets(s.base, { attach: [id] });
      await s.client.startDBGTGT(s.base, id);
      const target = s.targets.get(id);
      if (target?.targetIDStr) await s.client.registerRemoteDebuggerRunTime(s.base, target.targetIDStr, true);
      attached.push(id);
    } catch (error) {
      failed.push({ targetId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { attached, failed };
}

function stopPolling(s: Session) {
  if (s.pollTimer) clearInterval(s.pollTimer);
  s.pollTimer = undefined;
}

async function withExclusiveRdbg<T>(s: Session, action: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (s.pollInFlight && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  if (s.pollInFlight) throw new Error('RDBG is still processing the previous request.');
  s.pollInFlight = true;
  try {
    return await action();
  } finally {
    s.pollInFlight = false;
  }
}

function captureCallStacks(s: Session, event: unknown) {
  if (!event || typeof event !== 'object') return;
  const formed = (event as { callStackFormed?: unknown }).callStackFormed;
  const items = Array.isArray(formed) ? formed : formed ? [formed] : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const { targetId, callStack } = item as { targetId?: unknown; callStack?: unknown };
    if (typeof targetId === 'string' && Array.isArray(callStack)) s.callStacks.set(targetId, callStack);
  }
}

function startPolling(s: Session) {
  stopPolling(s);
  s.pollTimer = setInterval(async () => {
    if (s.pollInFlight || active !== s) return;
    s.pollInFlight = true;
    try {
      const event = await s.client.pingDebugUIParams(s.base);
      if (event && Object.keys(event).length) {
        captureCallStacks(s, event);
        s.events.push(event);
        if (s.events.length > 100) s.events.splice(0, s.events.length - 100);
      }
    } catch {
      // A transient poll failure must not tear down the debugger UI session.
    } finally {
      s.pollInFlight = false;
    }
  }, 500);
  s.pollTimer.unref();
}

const server = new McpServer(
  { name: 'devtool1c-rdbg', version: '0.1.0' },
  { instructions: 'Network RDBG client for an already running 1C HTTP debug server. It never launches 1C, dbgs, ibcmd, or OneScript.' }
);

server.registerTool('check_debug_server', {
  description: 'Check an existing 1C HTTP debug server without registering a debugger UI.',
  inputSchema: { host: z.string().min(1), port: z.number().int().min(1).max(65535) }
}, async ({ host, port }) => {
  const client = new RdbgClient(host, port);
  await client.test();
  return result({ status: 'ok', endpoint: `http://${host}:${port}/e1crdbg` });
});

server.registerTool('connect_debugger', {
  description: 'Register this MCP as debugger UI for one infobase alias. Replaces any active MCP debug session but never stops 1C.',
  inputSchema: { host: z.string().min(1), port: z.number().int().min(1).max(65535), infoBaseAlias: z.string().min(1), sourceRoot: z.string().optional() }
}, async ({ host, port, infoBaseAlias, sourceRoot }) => {
  if (active) {
    try { stopPolling(active); await active.client.detachDebugUI(active.base); } finally { active = undefined; }
  }
  const client = new RdbgClient(host, port);
  await client.test();
  const base = { infoBaseAlias, idOfDebuggerUi: randomUUID() };
  const response = await client.attachDebugUI({ ...base, options: { foregroundAbility: true } });
  if (String(response.result).toLowerCase() !== AttachDebugUiResult.Registered) throw new Error(`RDBG attach failed: ${response.result}`);
  active = { client, base, host, port, sourceRoot, targets: new Map(), events: [], callStacks: new Map(), pollInFlight: false };
  await client.initSettings(base);
  await client.clearBreakOnNextStatement(base);
  await client.setAutoAttachSettings(base, { targetTypes: expandAutoAttachTypesForRdbg([...RDBG_AUTO_ATTACH_TARGET_TYPES]) });
  const currentTargets = await targets(active);
  const autoAttach = await attachTargetIds(active, currentTargets.flatMap(target => target.id ? [target.id] : []));
  await client.pingDebugUIParams(base).catch(() => null);
  startPolling(active);
  await new Promise(resolve => setTimeout(resolve, 750));
  return result({ status: 'connected', host, port, infoBaseAlias, debuggerUiId: base.idOfDebuggerUi, targets: await targets(active), autoAttach });
});

server.registerTool('disconnect_debugger', {
  description: 'Detach the MCP debugger UI without stopping 1C or dbgs.', inputSchema: {}
}, async () => {
  const s = current();
  stopPolling(s);
  const response = await s.client.detachDebugUI(s.base);
  active = undefined;
  return result({ status: 'disconnected', detached: response.result });
});

server.registerTool('list_debug_targets', {
  description: 'List current client, server, background-job and other RDBG targets.', inputSchema: {}
}, async () => result({ targets: await targets(current()) }));

server.registerTool('set_auto_attach', {
  description: 'Configure RDBG auto-attach target types. Typical values include Client, ManagedClient, Server, ServerEmulation, Job, JobFileMode, HTTPService and WebService.',
  inputSchema: { targetTypes: z.array(z.string().min(1)).min(1) }
}, async ({ targetTypes }) => {
  const s = current();
  await s.client.setAutoAttachSettings(s.base, { targetTypes: expandAutoAttachTypesForRdbg(targetTypes) });
  return result({ autoAttach: targetTypes });
});

server.registerTool('attach_targets', {
  description: 'Attach target IDs returned by list_debug_targets.', inputSchema: { targetIds: z.array(z.string().min(1)).min(1) }
}, async ({ targetIds }) => {
  const s = current();
  return result(await attachTargetIds(s, targetIds));
});

server.registerTool('detach_targets', {
  description: 'Detach targets without terminating their 1C processes.', inputSchema: { targetIds: z.array(z.string().min(1)).min(1) }
}, async ({ targetIds }) => { const s = current(); await s.client.attachDetachDbgTargets(s.base, { detach: targetIds }); return result({ detached: targetIds }); });

server.registerTool('poll_debug_events', {
  description: 'Poll target start/quit, breakpoint and step events.', inputSchema: {}
}, async () => {
  const s = current();
  const queued = s.events.splice(0);
  const immediate = await withExclusiveRdbg(s, () => s.client.pingDebugUIParams(s.base));
  captureCallStacks(s, immediate);
  return result({ queued, immediate: immediate ?? {} });
});

server.registerTool('get_call_stack', {
  description: 'Read the call stack of a stopped target.', inputSchema: { targetId: z.string().min(1) }
}, async ({ targetId }) => {
  const s = current();
  const eventStack = s.callStacks.get(targetId);
  if (eventStack) return result({ stack: eventStack, source: 'callStackFormed' });
  return result({ stack: await withExclusiveRdbg(s, () => s.client.getCallStack(s.base, { id: targetId })) });
});

server.registerTool('get_local_variables', {
  description: 'Read local variables at a stack level of a stopped target.', inputSchema: { targetId: z.string().min(1), stackLevel: z.number().int().min(0).default(0) }
}, async ({ targetId, stackLevel }) => {
  const s = current();
  return result(await withExclusiveRdbg(s, () => s.client.evalLocalVariables(s.base, { id: targetId }, stackLevel)));
});

server.registerTool('evaluate_expression', {
  description: 'Evaluate a 1C expression in a stopped target. Expressions may have side effects.',
  inputSchema: { targetId: z.string().min(1), expression: z.string().min(1), stackLevel: z.number().int().min(0).default(0) }
}, async ({ targetId, expression, stackLevel }) => {
  const s = current();
  return result(await withExclusiveRdbg(s, () => s.client.evalExpr(s.base, { id: targetId }, expression, stackLevel)));
});

server.registerTool('continue_or_step', {
  description: 'Continue, step over, step in, or step out in a stopped target.',
  inputSchema: { targetId: z.string().min(1), action: z.enum(['Continue', 'Step', 'StepIn', 'StepOut']) }
}, async ({ targetId, action }) => {
  const s = current();
  const response = await withExclusiveRdbg(s, () => s.client.step(s.base, { id: targetId }, action));
  s.callStacks.delete(targetId);
  return result(response);
});

server.registerTool('suspend_target', {
  description: 'Request a running target to stop on the next BSL instruction.', inputSchema: { targetId: z.string().min(1) }
}, async ({ targetId }) => {
  const s = current();
  const target = s.targets.get(targetId) ?? (await targets(s)).find(item => item.id === targetId);
  if (!target?.seanceId) throw new Error('Target has no RDBG seanceId.');
  await withExclusiveRdbg(s, async () => {
    const ping = await s.client.pingDBGTGT(s.base, targetId, target.seanceId!);
    await s.client.suspendRuntimeDebugTarget(s.base, targetId, target.seanceId!, ping.rteProcVersion);
  });
  return result({ suspended: targetId });
});

server.registerTool('set_breakpoints', {
  description: 'Set active breakpoints for one local BSL module. XML metadata under sourceRoot resolves RDBG object/property IDs.',
  inputSchema: { sourcePath: z.string().min(1), lines: z.array(z.number().int().min(1)), sourceRoot: z.string().optional() }
}, async ({ sourcePath, lines, sourceRoot }) => {
  const s = current();
  const root = sourceRoot ?? s.sourceRoot;
  if (!root) throw new Error('sourceRoot is required.');
  const module = getModuleInfoByPath(root, sourcePath);
  const extension = module.extension?.trim() ?? '';
  const version = extension ? getExtensionVersionHash(root, extension) : undefined;
  const response = await withExclusiveRdbg(s, () => s.client.setBreakpoints({
    ...s.base,
    bpWorkspace: [{
      extension,
      objectId: module.objectId,
      propertyId: module.propertyId,
      bslModuleType: module.bslModuleType,
      moduleIdString: module.moduleIdString || undefined,
      bpInfo: lines.map(line => ({ line, isActive: true })),
      ...(version && { version })
    }]
  }));
  return result({ sourcePath, lines, module, bpVersion: response.bpVersion });
});

server.registerTool('resolve_source_module', {
  description: 'Resolve a BSL path through exported 1C XML metadata to RDBG object/property identifiers.',
  inputSchema: { sourcePath: z.string().min(1), sourceRoot: z.string().optional() }
}, async ({ sourcePath, sourceRoot }) => {
  const root = sourceRoot ?? current().sourceRoot;
  if (!root) throw new Error('sourceRoot is required.');
  return result(getModuleInfoByPath(root, sourcePath));
});

async function main() { await server.connect(new StdioServerTransport()); console.error('DevTool1C RDBG MCP is running on stdio.'); }
process.once('SIGINT', async () => { if (active) { stopPolling(active); await active.client.detachDebugUI(active.base).catch(() => undefined); } process.exit(0); });
main().catch(error => { console.error(error); process.exit(1); });
