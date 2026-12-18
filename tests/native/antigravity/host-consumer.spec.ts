import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createProviderHost } from '../../../src/harnesses';
import { createHarness, type Harness, type HarnessEvent, type McpToolCall } from '../../../src';
import { AntigravityHost } from '../../../src/providers/antigravity/host';
import { antigravityModels } from '../../../src/providers/antigravity/catalog';
import type { ProviderContext, ProviderDriver, ProviderEvent } from '../../../src/driver';
import { writeAntigravityRuntimeFixture } from './session-fixture';

it('projects native tool titles and presents identified MCP calls through the public harness', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antigravity-tool-reporting-'));
  const command = 'git log -n 30 --format="%h %ai %s" --stat';
  const file = '../../provider-home/tool-schema.json';
  const result = { count: 2 };
  const semanticCalls = [
    { name: 'search_directory', kind: 'search', title: 'Search fixtures', action: 'search', target: 'retry', rawInput: { Query: 'retry' } },
    { name: 'list_directory', kind: 'other', title: 'List fixtures', action: 'list', target: 'fixtures', rawInput: { Path: 'fixtures' } },
    { name: 'create_file', kind: 'edit', title: 'Run create_file', action: 'create', target: '/fixtures/new.ts', locations: [{ path: '/fixtures/new.ts' }] },
    { name: 'edit_file', kind: 'edit', title: 'Run edit_file', action: 'edit', target: '/fixtures/report.md', locations: [{ path: '/fixtures/report.md' }] },
    { name: 'delete_file', kind: 'delete', title: 'Delete fixtures/old.ts', action: 'delete', target: 'fixtures/old.ts' },
    { name: 'move_file', kind: 'move', title: 'Run move_file', action: 'move', target: 'old.ts → new.ts', rawInput: { Source: 'old.ts', Destination: 'new.ts' } },
    { name: 'search_web', kind: 'search', title: 'Search the web', action: 'search', target: 'retry', rawInput: { Query: 'retry' }, projectedKind: 'webSearch' },
    { name: 'read_url_content', kind: 'fetch', title: 'Run read_url_content', action: 'fetch', target: 'https://example.invalid', rawInput: { Url: 'https://example.invalid' } },
    { name: 'manage_subagents', kind: 'other', title: 'Run manage_subagents', action: 'manage_agents' },
    { name: 'send_message', kind: 'other', title: 'Run send_message', action: 'message', rawInput: { Recipient: 'agent-id', Message: 'Hi' } },
    { name: 'thinking', kind: 'think', title: 'Thinking', action: 'think' },
    { name: 'change_mode', kind: 'switch_mode', title: 'Switch to Plan', action: 'switch_mode', target: 'Plan' },
  ];
  const updates = [
    { sessionUpdate: 'tool_call', toolCallId: 'shell', title: command, kind: 'execute', status: 'pending', rawInput: { CommandLine: command } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed', rawInput: null },
    { sessionUpdate: 'tool_call', toolCallId: 'search', title: 'Search **/*.ts for ToolPart', kind: 'search', status: 'completed' },
    { sessionUpdate: 'tool_call', toolCallId: 'show', title: 'git show HEAD:src/tool.ts', kind: 'execute', status: 'completed' },
    { sessionUpdate: 'tool_call', toolCallId: 'read', title: `File ${file}`, kind: 'other', status: 'in_progress' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'read', kind: 'other', status: 'completed' },
    { sessionUpdate: 'tool_call', toolCallId: 'mcp', title: 'Run mcp workspace inspect', kind: 'other', status: 'pending',
      _meta: { is_mcp_tool_call: true, mcp: { server: 'workspace', tool: 'inspect' } }, rawInput: { arguments: { path: 'src/tool.ts' } } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'mcp', kind: 'other', status: 'completed', rawInput: null, rawOutput: result },
    { sessionUpdate: 'tool_call', toolCallId: 'direct', title: 'Run mcp_workspace_set-status', kind: 'other', status: 'in_progress',
      rawInput: { toolSummary: 'Set activity status' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'direct', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Status updated' } }] },
    { sessionUpdate: 'tool_call', toolCallId: 'fallback', title: 'Run mcp_cache_refresh-all', kind: 'execute', status: 'in_progress',
      name: 'mcp_cache_refresh-all' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'fallback', status: 'completed' },
    { sessionUpdate: 'tool_call', toolCallId: 'unresolved-mcp', name: 'mcp_profile_lookup', title: 'Run mcp_profile_lookup', kind: 'other', status: 'in_progress' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'unresolved-mcp', title: 'Run mcp_profile_lookup', kind: 'other', status: 'failed' },
    ...semanticCalls.flatMap(({ action, target, projectedKind, ...call }) => [
      { ...call, sessionUpdate: 'tool_call', toolCallId: call.name, status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', toolCallId: call.name, kind: call.kind, status: 'failed' },
    ]),
  ];
  const calls: McpToolCall[] = [];
  const presentToolCall = (call: McpToolCall) => {
    calls.push(call);
    if (call.tool === 'set-status') return call.state === 'completed' ? 'Set activity status' : 'Setting activity status';
    if (call.server !== 'workspace') return undefined;
    return call.state === 'completed' ? 'Inspected tool.ts' : 'Inspecting tool.ts';
  };
  let harness: Harness | undefined;
  try {
    await writeAntigravityRuntimeFixture(root);
    await writeFile(path.join(root, 'usage-fixture.json'), JSON.stringify({
      configuration: { models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model', name: 'Fixture model' }] } },
      updates, completion: { stopReason: 'end_turn' }, lateUpdate: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } },
    }));
    harness = createHarness('antigravity', { client: { name: 'tool-reporting' }, presentToolCall,
      mcpServers: () => [{ name: 'workspace', url: 'http://127.0.0.1:1/mcp' }, { name: 'cache', url: 'http://127.0.0.1:2/mcp' }],
      home: path.join(root, 'home'), antigravity: { command: path.join(root, 'runtime') } });
    const session = harness.open({ id: 'tool-reporting', folder: root });
    const activity: HarnessEvent[] = [];
    harness.onEvent(event => activity.push(event));
    const run = harness.run(session, 'usage-fixture:tools');
    const { messages } = await run.result;
    const tools = messages.flatMap(message => message.parts).filter(part => part.type === 'tool');
    expect(tools.slice(0, 7)).toMatchObject([
      { id: 'shell', kind: 'command', title: command, status: 'completed', input: { CommandLine: command } },
      { id: 'search', kind: 'search', status: 'completed' },
      { id: 'show', kind: 'command', status: 'completed' },
      { id: 'read', kind: 'read', status: 'completed', input: { path: file } },
      { id: 'mcp', kind: 'mcp', status: 'completed', metadata: { server: 'workspace', tool: 'inspect', displayTitle: 'Inspected tool.ts' } },
      { id: 'direct', kind: 'mcp', status: 'completed', metadata: { server: 'workspace', tool: 'set-status', displayTitle: 'Set activity status' } },
      { id: 'fallback', kind: 'mcp', title: 'cache.refresh-all', status: 'completed', metadata: { server: 'cache', tool: 'refresh-all' } },
    ]);
    expect(tools.find(tool => tool.id === 'fallback')?.metadata?.displayTitle).toBeUndefined();
    const unresolved = tools.find(tool => tool.id === 'unresolved-mcp');
    expect(unresolved).toMatchObject({ kind: 'mcp', status: 'failed', title: 'profile_lookup' });
    expect(unresolved?.metadata?.displayTitle).toBeUndefined();
    expect(unresolved?.metadata?.server).toBeUndefined();
    expect(JSON.parse(unresolved!.statusText!)).toMatchObject({ action: 'mcp', phase: 'failed' });
    const liveParts = activity.filter(event => event.type === 'session.changed')
      .flatMap(event => event.state.messages.flatMap(message => message.parts));
    for (const { name, action, target, projectedKind = undefined } of semanticCalls) {
      const tool = tools.find(part => part.id === name)!;
      expect(tool.metadata?.displayTitle).toBeUndefined();
      expect(JSON.parse(tool.statusText!)).toMatchObject({ action, phase: 'failed', ...(target ? { params: { target } } : {}) });
      if (projectedKind) expect(tool.kind).toBe(projectedKind);
      expect(liveParts.some(part => part.type === 'tool' && part.id === name && part.status === 'running'
        && part.statusText && JSON.parse(part.statusText).action === action)).toBe(true);
    }
    for (const [id, action, target] of [['shell', 'run', command], ['show', 'run', 'git show HEAD:src/tool.ts'], ['read', 'read', file]]) {
      const tool = tools.find(part => part.id === id)!;
      expect(tool.metadata?.displayTitle).toBeUndefined();
      expect(JSON.parse(tool.statusText!)).toMatchObject({ action, phase: 'completed', params: { target } });
      if (id === 'show') continue;
      expect(liveParts.some(part => part.type === 'tool' && part.id === id && part.status === 'running'
        && part.statusText && JSON.parse(part.statusText).phase === 'running')).toBe(true);
    }
    const turnId = activity.find(event => event.type === 'turn.started')?.turnId;
    expect(turnId).toBeTruthy();
    for (const call of calls) expect(call).toMatchObject({ agentId: 'tool-reporting', turnId });
    expect(calls.map(({ agentId, turnId, ...call }) => call)).toEqual([
      { server: 'workspace', tool: 'inspect', input: { path: 'src/tool.ts' }, state: 'running' },
      { server: 'workspace', tool: 'inspect', input: { path: 'src/tool.ts' }, state: 'completed', result },
      { server: 'workspace', tool: 'set-status', input: { toolSummary: 'Set activity status' }, state: 'running' },
      { server: 'workspace', tool: 'set-status', input: { toolSummary: 'Set activity status' }, state: 'completed', result: 'Status updated' },
      { server: 'cache', tool: 'refresh-all', input: undefined, state: 'running' },
      { server: 'cache', tool: 'refresh-all', input: undefined, state: 'completed' },
    ]);
    expect(activity).toContainEqual(expect.objectContaining({ type: 'tool.updated', tool: { id: 'mcp', kind: 'mcp', status: 'completed' } }));
  } finally { await harness?.close(); await rm(root, { recursive: true, force: true }); }
});

it('omits registered MCP schema reads from live activity and restored history while preserving other file operations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antigravity-schemas-'));
  const home = path.join(root, 'custom-home');
  const mcp = path.join(home, 'antigravity-cli', 'mcp');
  const schema = path.join(mcp, 'workspace', 'set-status.json');
  const read = (toolCallId: string, Path: string) => ({
    sessionUpdate: 'tool_call', toolCallId, name: 'read_file', kind: 'other', title: `File ${Path}`, rawInput: { Path }, status: 'completed',
  });
  const updates = [
    { ...read('discovery', schema), status: 'in_progress' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'discovery', status: 'completed' },
    read('second', path.join(mcp, 'workspace', 'finish_turn.json')),
    read('project', path.join(root, 'antigravity-cli', 'mcp', 'workspace', 'set-status.json')),
    read('unknown', path.join(mcp, 'other', 'set-status.json')),
    read('nested', path.join(mcp, 'workspace', 'docs', 'set-status.json')),
    read('relative', 'set-status.json'),
    { ...read('title-only', schema), rawInput: undefined, status: 'in_progress' },
    { ...read('title-only', schema), sessionUpdate: 'tool_call_update' },
    { ...read('write', schema), name: 'edit_file', kind: 'edit' },
    { ...read('failed', schema), status: 'in_progress' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'failed', status: 'failed', rawOutput: 'Access denied' },
    { sessionUpdate: 'tool_call', toolCallId: 'actual-call', kind: 'other', name: 'mcp_workspace_set-status', title: 'Run mcp_workspace_set-status', status: 'completed' },
  ];
  let harness: Harness | undefined;
  try {
    await writeAntigravityRuntimeFixture(root);
    await writeFile(path.join(root, 'usage-fixture.json'), JSON.stringify({
      configuration: {}, updates, completion: { stopReason: 'end_turn' }, lateUpdate: { sessionUpdate: 'usage_update', used: 1, size: 2 },
    }));
    harness = createHarness('antigravity', { client: { name: 'schema-test' }, home,
      mcpServers: () => [{ name: 'workspace', url: 'http://127.0.0.1:1/mcp' }], antigravity: { command: path.join(root, 'runtime') } });
    const context = { id: 'agent', folder: root };
    const session = harness.open(context);
    const activity: HarnessEvent[] = [];
    harness.onEvent(event => activity.push(event));
    const { messages } = await harness.run(session, 'usage-fixture:files').result;
    const tools = messages.flatMap(message => message.parts).filter(part => part.type === 'tool');
    expect(tools.map(tool => tool.id)).toEqual(['project', 'unknown', 'nested', 'relative', 'title-only', 'write', 'failed', 'actual-call']);
    expect(tools.find(tool => tool.id === 'title-only')?.status).toBe('completed');
    expect(tools.at(-2)).toMatchObject({ kind: 'read', status: 'failed', input: { path: schema }, output: 'Access denied' });
    expect(tools.at(-1)).toMatchObject({ kind: 'mcp', metadata: { server: 'workspace', tool: 'set-status' } });
    expect(activity.filter(event => event.type === 'tool.updated').map(event => event.tool.id)).not.toContain('discovery');
    const saved = harness.getSessionData(session);
    await harness.release(session);
    const restored = harness.restoreSession(context, saved);
    expect(await harness.loadConversation(restored)).toBe(true);
    const history = harness.readSession(restored).messages.flatMap(message => message.parts).filter(part => part.type === 'tool');
    expect(history.filter(part => part.id !== 'replay-id')).toEqual(tools);
  } finally { await harness?.close(); await rm(root, { recursive: true, force: true }); }
});

it('reports subagent invocations as parent operations and restores their tool rows on replay', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antigravity-subagent-reporting-'));
  const rawInput = { Role: 'Test investigator', TypeName: 'research', Model: 'inherit', Workspace: 'inherit', Prompt: 'Summarize the failures' };
  const invocation = { sessionUpdate: 'tool_call', toolCallId: 'delegate-1', kind: 'other', name: 'invoke_subagent', title: 'Run invoke_subagent', rawInput };
  const replay = { ...invocation, status: 'completed' };
  let harness: Harness | undefined;
  try {
    await writeAntigravityRuntimeFixture(root);
    const fixture = {
      configuration: { models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model', name: 'Fixture model' }] } },
      updates: [
        { ...invocation, status: 'in_progress' },
        { sessionUpdate: 'tool_call_update', toolCallId: 'delegate-1', kind: 'other', status: 'completed' },
        { sessionUpdate: 'tool_call_update', toolCallId: 'delegate-1', status: 'completed' },
        { ...invocation, toolCallId: 'delegate-2', rawInput: undefined, status: 'failed' },
        { ...invocation, toolCallId: 'unrelated', name: 'other_tool', status: 'completed' },
      ],
      completion: { stopReason: 'end_turn' },
      lateUpdate: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } },
    };
    const fixturePath = path.join(root, 'usage-fixture.json');
    await writeFile(fixturePath, JSON.stringify(fixture));
    harness = createHarness('antigravity', { client: { name: 'delegation-test' },
      home: path.join(root, 'home'), antigravity: { command: path.join(root, 'runtime') } });
    const session = harness.open({ id: 'parent', folder: root });
    const activity: HarnessEvent[] = [];
    harness.onEvent(event => activity.push(event));
    const { messages, turnId } = await harness.run(session, 'usage-fixture:delegation').result;
    const row = { id: 'delegate-1', kind: 'subagent', status: 'completed', input: rawInput,
      metadata: { displayTitle: 'Delegated to Test investigator' } };
    expect(messages.flatMap(message => message.parts).filter(part => part.type === 'tool')).toMatchObject([
      row, { id: 'delegate-2', kind: 'subagent', status: 'failed', metadata: { displayTitle: 'Could not delegate to a subagent' } },
      { id: 'unrelated', kind: 'other' },
    ]);
    const liveParts = activity.filter(event => event.type === 'session.changed').flatMap(event => event.state.messages.flatMap(message => message.parts));
    expect(liveParts).toContainEqual(expect.objectContaining({ ...row, status: 'running', metadata: { displayTitle: 'Delegating to Test investigator' } }));
    const operations = activity.filter(event => event.type === 'subagent.operationChanged');
    expect(operations.map(event => event.payload.operation)).toMatchObject([
      { id: 'delegate-1', kind: 'spawnAgent', lifecycle: 'started', status: 'inProgress', turnId, receiverConversationIds: [] },
      { id: 'delegate-1', kind: 'spawnAgent', lifecycle: 'completed', status: 'completed', turnId, receiverConversationIds: [] },
      { id: 'delegate-2', kind: 'spawnAgent', lifecycle: 'completed', status: 'failed', turnId, receiverConversationIds: [] },
    ]);
    expect(operations.map(event => event.payload.agentStates)).toEqual([{}, {}, {}]);
    expect(harness.getCapabilities(session).subagentTranscripts).toBe('inline');
    const saved = harness.getSessionData(session);
    await harness.release(session);
    await writeFile(fixturePath, JSON.stringify({ ...fixture, updates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Delegate an investigation.' } }, replay,
    ] }));
    const restored = harness.restoreSession({ id: 'parent', folder: root }, saved);
    expect(await harness.loadConversation(restored)).toBe(true);
    expect(harness.readSession(restored).messages.flatMap(message => message.parts)).toContainEqual(expect.objectContaining(row));
    expect(activity.filter(event => event.type === 'subagent.operationChanged')).toHaveLength(3);
  } finally { await harness?.close(); await rm(root, { recursive: true, force: true }); }
});

it('runs a caller-owned Antigravity client and selects utility models without product tiers', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harness-antigravity-cpa-'));
  let host: ProviderDriver<ProviderContext, ProviderEvent> | undefined;
  try {
    await writeAntigravityRuntimeFixture(root);
    await writeFile(path.join(root, 'harness'), '', { mode: 0o700 });
    const runtime = { command: path.join(root, 'runtime'), args: [] };
    const home = path.join(root, 'native-home');
    host = createProviderHost('antigravity', { client: { name: 'cpa-workbench', title: 'Accounting workbench', metadataDirectory: 'accounting-sessions' }, stateDirectory: () => root, antigravity: { home: () => home, resolveRuntime: () => runtime,
      runtimeOptions: () => ({ runtime, home }),
    } });
    const context: ProviderContext = { id: 'tax-assistant', provider: 'antigravity', folder: root, providerDefaults: { kind: 'antigravity', model: 'opaque-oss-id', permission: 'accept-edits' } };
    const events: ProviderEvent[] = [];
    host.onEvent(event => events.push(event));
    const started = await host.sendPrompt(context, 'Check invoices');
    context.providerSession = started.providerSession;
    await expect.poll(() => events.some(event => event.type === 'agent.statusChanged' && event.payload.type === 'idle')).toBe(true);
    // The conversation reports the model and permission it runs with, as every harness does.
    expect(events).toContainEqual(expect.objectContaining({ type: 'conversation.settingsUpdated', agentId: 'tax-assistant', payload: { settings: { model: 'opaque-oss-id', permission: 'accept-edits' } } }));
    const initialization = JSON.parse(await readFile(path.join(root, 'fixture-initialize.json'), 'utf8'));
    expect(initialization.clientInfo).toStrictEqual({ name: 'cpa-workbench', title: 'Accounting workbench', version: '1' });
    const attached = events.filter(event => event.type === 'antigravity.conversationSnapshotChanged').length;
    const result = await host.generateText!(context, { cwd: root, prompt: 'Summarize invoice categories', selectModel: models => ({ model: models.find(model => model.model === 'opaque-oss-id')!.model }) });
    expect(result.text.trim().length).toBeGreaterThan(0);
    expect(events.filter(event => event.type === 'antigravity.conversationSnapshotChanged')).toHaveLength(attached);
    expect(host.getCapabilities(context)).not.toHaveProperty('codeReview');
  } finally { await host?.close(); await rm(root, { recursive: true, force: true }); }
});

it('applies caller instructions and execution selection to a scoped Antigravity turn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harness-antigravity-scope-'));
  await writeAntigravityRuntimeFixture(root);
  await writeFile(path.join(root, 'harness'), '');
  const runtime = { command: path.join(root, 'runtime'), args: [] };
  const home = path.join(root, 'native-home');
  const host = new AntigravityHost({ home: () => home, stateDirectory: () => root, resolveRuntime: () => runtime, runtimeOptions: () => ({ runtime, home }) });
  try {
    await host.executeScopedPrompt({ id: 'tax', provider: 'antigravity', folder: root }, { cwd: root, prompt: 'Verify totals', scope: { id: 'ledger', mcpServers: [], developerInstructions: 'Use only the supplied ledger.' }, options: { selection: { model: 'opaque-oss-id' } } });
    expect(JSON.parse(await readFile(path.join(root, 'fixture-prompt.json'), 'utf8'))[0].text).toContain('Use only the supplied ledger.');
    expect(JSON.parse(await readFile(path.join(root, 'fixture-model.json'), 'utf8'))).toMatchObject({ configId: 'model', value: 'opaque-oss-id' });
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});

it('leaves an active Antigravity turn intact when another scope is requested', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harness-antigravity-busy-'));
  await writeAntigravityRuntimeFixture(root);
  await writeFile(path.join(root, 'harness'), '');
  const runtime = { command: path.join(root, 'runtime'), args: [] };
  const home = path.join(root, 'native-home');
  const host = new AntigravityHost({ home: () => home, stateDirectory: () => root, resolveRuntime: () => runtime, runtimeOptions: () => ({ runtime, home }) });
  const context: ProviderContext = { id: 'tax', provider: 'antigravity', folder: root };
  try {
    const started = await host.sendPrompt(context, 'wait');
    context.providerSession = started.providerSession;
    const before = await readFile(path.join(root, 'fixture-session.json'), 'utf8');
    await expect(host.executeScopedPrompt(context, { cwd: root, prompt: 'Audit', session: context.providerSession, scope: { id: 'audit', mcpServers: [] } })).rejects.toThrow(/active|busy|running|during a turn/i);
    expect(await readFile(path.join(root, 'fixture-session.json'), 'utf8')).toBe(before);
    await host.interrupt(context, started.turnId);
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});

it('rejects structured output instead of adding wording of its own to the prompt', async () => {
  const { HarnessUnsupportedError } = await import('../../../src/errors');
  const host = new AntigravityHost({});
  try {
    await expect(host.generateText({ id: 'a', provider: 'antigravity', folder: '/tmp' }, { cwd: '/tmp', prompt: 'x', outputSchema: { type: 'object' } })).rejects.toBeInstanceOf(HarnessUnsupportedError);
  } finally { await host.close(); }
});

it('plans in the CLI\'s own plan mode, hands over the plan it wrote, and leaves the mode on the next turn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antigravity-plan-'));
  await writeAntigravityRuntimeFixture(root);
  const runtime = { command: path.join(root, 'runtime'), args: [] };
  const home = path.join(root, 'native-home');
  const host = new AntigravityHost({ home: () => home, stateDirectory: () => root, resolveRuntime: () => runtime, runtimeOptions: () => ({ runtime, home }) });
  await writeFile(path.join(root, 'usage-fixture.json'), JSON.stringify({ configuration: {
    models: { currentModelId: 'gemini-3.8-flash-high', availableModels: [{ modelId: 'gemini-3.8-flash-high' }, { modelId: 'gemini-3.8-flash-low' }] },
    configOptions: [{ id: 'model', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
      { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }],
  } }));
  const agent: ProviderContext = { id: 'planner', provider: 'antigravity', folder: root, providerDefaults: { kind: 'antigravity', permission: 'accept-edits', reasoningEffort: 'low' } };
  const events: ProviderEvent[] = [];
  host.onEvent(event => events.push(event));
  try {
    const planned = await host.sendPrompt(agent, 'Plan the change', { planMode: true });
    agent.providerSession = planned.providerSession;
    await expect.poll(() => events.find(event => event.type === 'agentRequest.created')).toBeTruthy();
    const request = (events.find(event => event.type === 'agentRequest.created')!.payload as { request: { id: string } }).request;
    await host.respondToAgentRequest({ id: request.id, agentId: agent.id, outcome: { kind: 'answered', answers: { interaction_plan: { answers: ['Minimal'] } } } });
    await expect.poll(() => events.find(event => event.type === 'plan.readyForReview')?.payload).toEqual({ markdown: '# Native plan\n\n1. Make the scoped change.\n2. Verify it.' });
    // The thinking level reaches the CLI as its own setting.
    expect(JSON.parse(await readFile(path.join(root, 'fixture-model.json'), 'utf8'))).toMatchObject({ configId: 'thought_level', value: 'low' });
    await host.sendPrompt(agent, 'Now do it');
    expect((await readFile(path.join(root, 'fixture-modes'), 'utf8')).trim().split('\n')).toEqual(['plan', 'accept-edits']);
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});

it('offers each model once, with the thinking levels the CLI lists for it', () => {
  const level = (value: string) => ({ value, name: value[0]!.toUpperCase() + value.slice(1) });
  expect(antigravityModels({
    models: { currentModelId: 'gemini-3.8-flash-high', availableModels: ['gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'gpt-oss-120b-medium'].map(modelId => ({ modelId, name: modelId })) },
    configOptions: [
      { id: 'model', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }, { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' }] },
      { id: 'thought_level', currentValue: 'high', options: [level('low'), level('medium'), level('high')] },
    ],
  })).toStrictEqual([
    { id: 'gemini-3.8-flash', model: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', isDefault: true, defaultReasoningEffort: 'high',
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Low' }, { reasoningEffort: 'high', description: 'High' }] },
    { id: 'gpt-oss-120b-medium', model: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)', isDefault: false },
  ]);
});

it('applies the thinking level a generation asks for, where the model offers it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antigravity-generation-'));
  await writeAntigravityRuntimeFixture(root);
  const runtime = { command: path.join(root, 'runtime'), args: [] };
  const home = path.join(root, 'native-home');
  await writeFile(path.join(root, 'usage-fixture.json'), JSON.stringify({ configuration: {
    models: { currentModelId: 'gemini-high', availableModels: [{ modelId: 'gemini-high' }, { modelId: 'gemini-low' }, { modelId: 'plain' }] },
    configOptions: [{ id: 'model', currentValue: 'gemini', options: [{ value: 'gemini', name: 'Gemini' }, { value: 'plain', name: 'Plain' }] },
      { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }],
  } }));
  const host = new AntigravityHost({ home: () => home, stateDirectory: () => root, resolveRuntime: () => runtime, runtimeOptions: () => ({ runtime, home }) });
  const agent: ProviderContext = { id: 'writer', provider: 'antigravity', folder: root };
  const configured = async () => JSON.parse(await readFile(path.join(root, 'fixture-config.jsonl'), 'utf8').then(text => `[${text.trim().split('\n').join(',')}]`, () => '[]')) as Array<{ configId: string; value: string }>;
  try {
    await host.generateText!(agent, { cwd: root, prompt: 'Summarize', selection: { model: 'gemini', reasoningEffort: 'low' } });
    expect((await configured()).map(call => [call.configId, call.value])).toStrictEqual([['model', 'gemini'], ['thought_level', 'low']]);
    // A level the model does not offer cannot be honoured, and saying nothing would hide that.
    await expect(host.generateText!(agent, { cwd: root, prompt: 'Summarize', selection: { model: 'gemini', reasoningEffort: 'max' } })).rejects.toThrow('Antigravity does not offer this thinking level for the selected model.');
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});

it('opens a conversation with the saved model and thinking level, then leaves them to the conversation while it stays open', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antigravity-saved-'));
  await writeAntigravityRuntimeFixture(root);
  const runtime = { command: path.join(root, 'runtime'), args: [] };
  const home = path.join(root, 'native-home');
  await writeFile(path.join(root, 'usage-fixture.json'), JSON.stringify({ configuration: {
    models: { currentModelId: 'gemini-high', availableModels: [{ modelId: 'gemini-high' }, { modelId: 'gemini-low' }] },
    configOptions: [{ id: 'model', currentValue: 'gemini', options: [{ value: 'gemini', name: 'Gemini' }] },
      { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }],
  } }));
  const host = new AntigravityHost({ home: () => home, stateDirectory: () => root, resolveRuntime: () => runtime, runtimeOptions: () => ({ runtime, home }) });
  const agent: ProviderContext = { id: 'saved', provider: 'antigravity', folder: root, providerDefaults: { kind: 'antigravity', model: 'gemini', reasoningEffort: 'low' } };
  const events: ProviderEvent[] = [];
  host.onEvent(event => events.push(event));
  const configured = async () => JSON.parse(await readFile(path.join(root, 'fixture-config.jsonl'), 'utf8').then(text => `[${text.trim().split('\n').join(',')}]`, () => '[]')) as Array<{ configId: string; value: string }>;
  const completed = () => events.filter(event => event.type === 'antigravity.conversationEventReceived' && (event.payload as { event: { type: string } }).event.type === 'turn.completed').length;
  try {
    agent.providerSession = (await host.sendPrompt(agent, 'First')).providerSession;
    await expect.poll(completed).toBe(1);
    expect((await configured()).map(call => [call.configId, call.value])).toStrictEqual([['model', 'gemini'], ['thought_level', 'low']]);
    await host.sendPrompt(agent, 'Second');
    await expect.poll(completed).toBe(2);
    expect(await configured()).toHaveLength(2);
    await host.sendPrompt(agent, 'Third', { selection: { reasoningEffort: 'high' } });
    await expect.poll(completed).toBe(3);
    expect((await configured()).map(call => [call.configId, call.value]).slice(2)).toStrictEqual([['thought_level', 'high']]);
    // A conversation opened again starts from the saved settings once more.
    await host.releaseConversation(agent.id);
    await host.sendPrompt(agent, 'Fourth');
    await expect.poll(completed).toBe(4);
    expect((await configured()).map(call => [call.configId, call.value]).slice(3)).toStrictEqual([['model', 'gemini'], ['thought_level', 'low']]);
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});
