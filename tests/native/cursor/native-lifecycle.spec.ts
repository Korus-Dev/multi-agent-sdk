import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExecutionObservation } from '../../../src/contracts/usage';
import type { ProviderContext, ProviderEvent } from '../../../src/driver';
import { createHarness } from '../../../src';
import { sessionMcpServer } from '../../../src/acp/mcp-bridge';
import { CursorHost } from '../../../src/providers/cursor/host';
import { installCursorFixture } from './fixture';

let root: string, host: CursorHost, agent: ProviderContext;
let enabled: boolean, servers: ReturnType<typeof sessionMcpServer>[], events: ProviderEvent[];
const file = (name: string) => path.join(root, name);
const put = (name: string, data: unknown = {}) => writeFile(file(name), JSON.stringify(data));
const lines = async (name: string) => (await readFile(file(name), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const wire = () => lines('wire.jsonl');
const cli = () => lines('cli.jsonl');
const authEvents = () => events.filter(event => event.type === 'provider.authenticationChanged');
const completed = () => events.filter(e => e.type === 'cursor.conversationEventReceived' && e.payload.event.type === 'turn.completed');
const finished = (count: number) => vi.waitFor(() => expect(completed()).toHaveLength(count), { interval: 10 });
const prompted = (count: number) => vi.waitFor(async () => expect((await wire()).filter(c => c.method === 'session/prompt')).toHaveLength(count));

beforeEach(async () => {
  root = await installCursorFixture();
  vi.stubEnv('CURSOR_AUTH_TOKEN', 'fixture');
  vi.stubEnv('CURSOR_CONFIG_DIR', '/wrong-home');
  agent = { id: 'agent', provider: 'cursor', folder: root };
  enabled = false;
  servers = [];
  events = [];
  host = new CursorHost({
    stateDirectory: () => root, sessionOptions: { client: { name: 'fixture' } },
    steeringFallbackEnabled: () => enabled, trustedMcpServerName: 'korus', trustedMcpServerNames: ['selected'],
    mcpServers: (_, content) => content?.some(part => part.type === 'mention' && part.id === 'tool')
      ? [sessionMcpServer('http://localhost/selected', 'selected')] : servers,
  });
  host.onEvent(event => events.push(event));
});
afterEach(async () => {
  await host.close();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('publishes only safe CLI account details, clears them on expiry and detects external sign-in', async () => {
  const status = { isAuthenticated: true, userInfo: { email: 'a@example.test', teamName: 'Team', userId: 42 }, authInfo: { accessToken: 'private' } };
  await put('status.json', status);
  const check = () => host.authenticate({ action: 'check' });
  const result = await check();
  const home = file('.cursor');
  expect(result).toStrictEqual({ kind: 'cursor', connected: true, state: {
    loggedIn: true, supported: true, version: '2026.10.22-27dcf5f', homePath: home,
    account: { type: 'subscription', email: 'a@example.test' }, team: 'Team',
  } });
  expect(authEvents().map(event => event.payload)).toEqual([result]);
  expect(await cli()).toEqual([['--version'], ['status', '--format', 'json']].map(args => ({ args, home, credentials: false, browser: '1' })));
  await put('status.json', { ...status, isAuthenticated: false });
  expect((await check()).state).toStrictEqual({ loggedIn: false, supported: true, homePath: home, version: result.state.version });
  await put('status.json', { ...status, userInfo: { email: 'b@example.test', teamName: 'Other' } });
  expect((await check()).state).toMatchObject({ account: { email: 'b@example.test' }, team: 'Other' });
  expect((await host.authenticate({ action: 'logout' })).connected).toBe(false);
  expect((await cli()).some(call => call.args.includes('login'))).toBe(false);
});

it('confines login and logout to the selected private CLI home', async () => {
  const home = file('private/.cursor');
  await mkdir(home, { recursive: true });
  await put('status.json', { isAuthenticated: true });
  const harness = createHarness('cursor', { client: { name: 'private' }, home });
  try {
    expect((await harness.authenticate({ action: 'check' })).connected).toBe(false);
    expect((await harness.authenticate({ action: 'login' })).connected).toBe(true);
    expect((await harness.authenticate({ action: 'logout' })).connected).toBe(false);
    expect((await cli()).every(c => c.home === home && c.childHome === path.dirname(home))).toBe(true);
    expect(JSON.parse(await readFile(file('status.json'), 'utf8'))).toEqual({ isAuthenticated: true });
  } finally { await harness.close(); }
});

it('keeps malformed native status private and publishes no account', async () => {
  await writeFile(file('status.json'), 'https://private.invalid/token');
  const error = await host.authenticate({ action: 'check' }).catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toMatch(/private|token|https:/);
  expect(authEvents()).toEqual([]);
});

it.each([false, true])('cancels login and rechecks retained credentials (connected=%s)', async connected => {
  await put('status.json', { isAuthenticated: connected });
  await put('hold-login');
  const login = host.authenticate({ action: 'login' }).catch(error => error);
  await vi.waitFor(async () => expect((await cli()).at(-1)?.args).toEqual(['login']));
  expect((await cli()).at(-1)?.browser).toBeUndefined();
  await expect(host.authenticate({ action: 'check' })).rejects.toThrow(/progress/);
  await expect(host.authenticate({ action: 'cancel' })).resolves.toMatchObject({ connected });
  expect(await login).toBeInstanceOf(Error);
  expect(authEvents().map(event => event.payload.connected)).toEqual([connected]);
  await rm(file('hold-login'));
  await expect(host.authenticate({ action: 'login' })).resolves.toMatchObject({ connected: true });
});

it('supersedes an outstanding Grok status check with login without publishing stale sign-out', async () => {
  await writeFile(file('version'), 'grok 2.0.21 [unified]');
  await put('status.json', { isAuthenticated: false });
  await put('hold-status');
  const check = host.authenticate({ action: 'check' }).catch(error => error);
  await vi.waitFor(async () => expect((await cli()).at(-1)?.args).toEqual(['--no-auto-update', 'status', '--format', 'json']));
  await expect(host.authenticate({ action: 'login' })).resolves.toMatchObject({ connected: true });
  expect(await check).toBeInstanceOf(Error);
  expect(authEvents().map(event => event.payload.connected)).toEqual([true]);
  expect((await cli()).at(-2)?.args).toEqual(['--no-auto-update', 'login']);
});

async function start() {
  enabled = true;
  const first = await host.sendPrompt(agent, 'wait');
  agent.providerSession = first.providerSession;
  await prompted(1);
  return first;
}

it('cancels and drains the running turn before steering with attachments and settings in its session', async () => {
  expect(host.steerPrompt).toBeUndefined();
  enabled = true;
  await expect(host.steerPrompt!(agent, 'early')).rejects.toThrow(/saved running session/);
  const first = await start();
  expect(host.getRuntimeStatus().capabilities.steerPrompt).toBe(true);
  agent.folder = path.dirname(root);
  await expect(host.steerPrompt!(agent, 'elsewhere')).rejects.toThrow(/workspace/);
  agent.folder = root;
  await writeFile(file('note.txt'), 'attachment text');
  const next = await host.steerPrompt!(agent, 'revise', {
    attachments: [{ type: 'file', path: file('note.txt') }], selection: { model: 'composer-2.5' }, planMode: true,
  });
  await finished(2);
  expect(next.providerSession).toEqual(first.providerSession);
  expect(next.turnId).not.toBe(first.turnId);
  const calls = await wire();
  expect(calls.filter(c => ['session/new','session/prompt','session/cancel','session/list','session/set_config_option'].includes(c.method))
    .map(c => c.params.configId ?? c.method)).toEqual(['session/new','session/prompt','session/cancel','session/list','model','mode','session/prompt']);
  const id = first.providerSession.conversationId;
  expect(calls.filter(c => c.method === 'session/set_config_option').map(c => c.params)).toEqual([
    { sessionId: id, configId: 'model', value: 'composer-2.5' }, { sessionId: id, configId: 'mode', value: 'plan' },
  ]);
  expect(calls.filter(c => c.method === 'session/prompt')[1].params).toMatchObject({
    sessionId: id, prompt: [{ text: 'revise' }, { resource: { text: 'attachment text' } }],
  });
  await host.loadConversation(agent);
  const frame = events.filter(e => e.type === 'cursor.conversationSnapshotChanged').at(-1)!;
  expect(frame.payload.snapshot.turns.map(t => t.status)).toEqual(['interrupted', 'completed']);
  expect(JSON.stringify(frame.payload.snapshot.messages)).toContain('note.txt');
  expect(JSON.stringify(frame.payload.snapshot.messages)).not.toContain('LATE');
  enabled = false;
  expect(host.getRuntimeStatus().capabilities.steerPrompt).toBe(false);
});

it.each([
  ['fence','opt-out'], ['fence','session'], ['fence','workspace'], ['fence','release'], ['fence','account'], ['fence','close'],
  ['config','opt-out'], ['config','release'],
])('refuses to resend after %s is held and %s changes', async (gate, change) => {
  await start();
  await put('hold-' + gate);
  const pending = host.steerPrompt!(agent, 'correction', { selection: { model: 'composer-2.5' } }).catch(error => error);
  await vi.waitFor(async () => expect((await wire()).some(c => c.fixture === gate + '-held')).toBe(true));
  await expect(host.steerPrompt!(agent, 'competing')).rejects.toThrow(/operation/);
  if (change === 'opt-out') enabled = false;
  if (change === 'session') agent.providerSession = { kind: 'cursor', conversationId: 'other' };
  if (change === 'workspace') agent.folder = path.dirname(root);
  if (change === 'release') await host.releaseConversation(agent.id);
  if (change === 'close') await host.close();
  if (change === 'account') {
    await put('status.json', { isAuthenticated: false });
    await host.authenticate({ action: 'check' });
  }
  await put('release-' + gate);
  expect(await pending).toBeInstanceOf(Error);
  expect((await wire()).filter(c => c.method === 'session/prompt' || c.method === 'session/new').map(c => c.method))
    .toEqual(['session/new', 'session/prompt']);
  if (change === 'opt-out' && gate === 'fence') {
    enabled = true;
    await rm(file('hold-fence'));
    await host.sendPrompt(agent, 'wait');
    await prompted(2);
    await host.steerPrompt!(agent, 'retry');
    await finished(3);
  }
});

it('follows a Quick Chat replacement through the public run and preserves its own MCP endpoints', async () => {
  const harness = createHarness('cursor', {
    client: { name: 'workbench' }, stateDirectory: () => root, cursor: { steeringFallback: () => enabled },
    mcpServers: ({ id }) => ['notes', 'files'].map(name => ({ name, url: `http://localhost/${name}/${id}` })),
  });
  try {
    const quick = harness.open({ id: 'quick', folder: null });
    const other = harness.open({ id: 'other', folder: root });
    expect(harness.getCapabilities(quick).steerPrompt).toBe(false);
    enabled = true;
    expect(harness.getCapabilities(quick).steerPrompt).toBe(true);
    const run = harness.run(quick, 'wait');
    const first = await run.admission;
    await prompted(1);
    const next = await run.steer('finish');
    expect(next.turnId).not.toEqual(first.turnId);
    await expect(run.result).resolves.toMatchObject({ turnId: next.turnId, status: 'completed' });
    await harness.run(other, 'hello').result;
    const opened = (await wire()).filter(c => c.method === 'session/new');
    expect(opened.map(c => c.params.mcpServers)).toMatchObject(['quick', 'other'].map(id =>
      ['notes', 'files'].map(name => ({ name, env: [{ name: 'HARNESS_ACP_MCP_URL', value: `http://localhost/${name}/${id}` }] }))));
  } finally { await harness.close(); }
});

it.each(['complete', 'unknown model'])('keeps a scoped execution bound across successive steers: %s', async outcome => {
  enabled = true;
  const scope = { id: 'review', developerInstructions: 'Only review', mcpServers: [{ name: 'notes', url: 'http://localhost/notes' }] };
  const task = host.executeScopedPrompt(agent, { cwd: root, prompt: 'wait', scope });
  const settled = task.catch(error => error);
  await prompted(1);
  const id = (await wire()).find(c => c.method === 'session/prompt').params.sessionId;
  agent.providerSession = { kind: 'cursor', conversationId: id };
  await host.steerPrompt!(agent, 'wait');
  await prompted(2);
  if (outcome === 'unknown model') {
    await expect(host.steerPrompt!(agent, 'finish', { selection: { model: 'missing' } })).rejects.toThrow(/model/i);
    expect(await settled).toMatchObject({ message: expect.stringMatching(/model/i) });
    await expect(host.executeScopedPrompt(agent, { cwd: root, prompt: 'retry', session: agent.providerSession, scope }))
      .resolves.toMatchObject({ session: agent.providerSession });
  } else {
    await host.steerPrompt!(agent, 'finish');
    await expect(task).resolves.toMatchObject({ text: 'Hello Cursor', session: agent.providerSession });
  }
  const calls = await wire();
  expect(calls.filter(c => c.method === 'session/new').map(c => c.params.mcpServers)).toMatchObject([[{ name: 'notes' }]]);
  const prompts = calls.filter(c => c.method === 'session/prompt');
  expect(prompts.map(c => c.params.sessionId)).toEqual([id, id, id]);
  for (const call of prompts) expect(call.params.prompt[0].text).toContain('Only review');
});

it('loads a saved session with scoped tools and the selected model without changing the parent', async () => {
  await put('rich-models');
  await put('mcp-permission.json');
  agent.providerDefaults = { kind: 'cursor', model: 'fixture-beta', reasoningEffort: 'xhigh' };
  const { providerSession } = await host.sendPrompt(agent, 'hello');
  await finished(1);
  const child = { ...agent, id: 'review' };
  const scope = { id: 'review', mcpServers: [{ name: 'korus', url: 'http://localhost/review' }] };
  const scoped = (prompt: string) => host.executeScopedPrompt(child, { cwd: root, session: providerSession, prompt, scope });
  await expect(scoped('mcp-permission')).resolves.toMatchObject({ session: providerSession });
  expect(await permissionReplies()).toEqual(['native-mcp-once']);
  const native = scoped('permission');
  await vi.waitFor(() => expect(requests()).toHaveLength(1));
  await host.respondToAgentRequest({ agentId: child.id, id: requests()[0]!.id, outcome: { kind: 'decision', decision: 'deny' } });
  await native;
  await expect(host.disposeScopedSession(child, { kind: 'cursor', conversationId: 'stale' })).rejects.toThrow(/changed/);
  await host.disposeScopedSession(child, providerSession);
  await host.sendPrompt({ ...agent, providerSession }, 'back');
  await finished(4);
  const calls = await wire();
  expect(calls.filter(c => c.method === 'session/load').map(c => c.params)).toMatchObject([{
    sessionId: providerSession.conversationId, mcpServers: [{ name: 'korus', env: [{ name: 'HARNESS_ACP_MCP_URL', value: 'http://localhost/review' }] }],
  }]);
  expect(calls.filter(c => c.fixture === 'prompt-admission')).toMatchObject(
    Array(4).fill({ model: 'fixture-beta', thoughts: { reasoning_effort: 'xhigh' } }));
});

it.each(['wait', 'quota'])('rejects a scoped %s turn without disconnecting the account', async prompt => {
  const task = host.executeScopedPrompt(agent, { cwd: root, prompt, scope: { id: 'review' } });
  const rejected = expect(task).rejects.toThrow(prompt === 'wait' ? /interrupted/ : /usage limit/i);
  if (prompt === 'wait') {
    await prompted(1);
    await host.interrupt(agent);
  }
  await rejected;
  expect(authEvents().some(event => !event.payload.connected)).toBe(false);
});

it('reopens a dead catalog child, attaches before the first turn and resumes after transport loss', async () => {
  await put('exit-after-catalog');
  await host.listModels(agent);
  await vi.waitFor(() => expect(host.getRuntimeStatus().status).toBe('error'));
  expect(events.some(e => e.type === 'agent.conversationAttached')).toBe(false);
  await rm(file('exit-after-catalog'));
  const first = await host.sendPrompt(agent, 'eof');
  await finished(1);
  const attached = events.findIndex(e => e.type === 'agent.conversationAttached' && e.conversationId === first.providerSession.conversationId);
  expect(attached).toBeGreaterThanOrEqual(0);
  expect(events.findIndex(e => e.type === 'cursor.conversationEventReceived' && e.payload.event.type === 'turn.started')).toBeGreaterThan(attached);
  agent.providerSession = first.providerSession;
  expect((await host.sendPrompt(agent, 'retry')).providerSession).toEqual(first.providerSession);
  await finished(2);
  expect((await wire()).filter(c => ['session/new', 'session/load'].includes(c.method)).map(c => c.method))
    .toEqual(['session/new', 'session/new', 'session/load']);
  expect(authEvents().every(e => e.payload.connected)).toBe(true);
});

it('retains the execution model at admission and keeps quota failure retryable on the same transport', async () => {
  const usage: ExecutionObservation[] = [];
  host.onUsage(event => usage.push(event));
  const first = await host.sendPrompt(agent, 'performance', { selection: { model: 'composer-2.5' } });
  agent.providerSession = first.providerSession;
  await finished(1);
  await host.sendPrompt(agent, 'quota');
  await finished(2);
  expect(host.getRuntimeStatus().status).toBe('running');
  expect(authEvents().some(e => !e.payload.connected)).toBe(false);
  expect(events).toContainEqual(expect.objectContaining({ type: 'agent.statusChanged',
    payload: { type: 'error', message: expect.stringMatching(/usage limit/i) } }));
  expect(JSON.stringify(events)).not.toContain('private.invalid');
  await host.sendPrompt(agent, 'wait');
  await prompted(3);
  await host.releaseConversation(agent.id);
  expect(usage.map(e => [e.phase, e.model, e.tokens ?? null])).toEqual([
    ['started', 'composer-2.5', null], ['completed', 'composer-2.5', null],
    ['started', 'auto', null], ['failed', 'auto', null],
    ['started', 'auto', null], ['interrupted', 'auto', null],
  ]);
  expect((await wire()).filter(c => c.method === 'initialize')).toHaveLength(1);
});

const counts = (n: number) => ({ totalTokens: 4*n, inputTokens: n, outputTokens: n, cachedReadTokens: n, cachedWriteTokens: n, thoughtTokens: n });

it('attributes only per-turn ACP deltas including zero usage, priming again after resume and counter reset', async () => {
  const usage: ExecutionObservation[] = [];
  host.onUsage(event => usage.push(event));
  const turns: string[] = [];
  for (const n of [1, 2, 2, 4, 5, 1, 2]) {
    if (turns.length === 3) {
      await host.releaseConversation(agent.id);
      await host.resumeConversation(agent, { ref: { provider: 'cursor', folder: root, conversationId: agent.providerSession!.conversationId }, storageState: 'active' });
    }
    await put('usage-response.json', { result: { usage: counts(n), stopReason: turns.length === 2 ? 'cancelled' : 'end_turn' } });
    const sent = await host.sendPrompt(agent, 'usage');
    agent.providerSession = sent.providerSession;
    turns.push(sent.turnId);
    await finished(turns.length);
  }
  const samples = usage.filter(e => e.phase === 'usage');
  expect(samples.map(e => e.turnId)).toEqual([turns[0], turns[1], turns[2], turns[4], turns[6]]);
  expect(samples.map(e => e.tokens)).toEqual([1,1,0,1,1].map(n => ({
    total: 4*n, input: 3*n, output: n, cacheRead: n, cacheWrite: n, reasoning: n,
  })));
  expect(samples.every(e => e.requestCoverage === 'partial' && e.sessionId === agent.providerSession?.conversationId)).toBe(true);
  expect(usage.filter(e => e.phase !== 'usage').map(e => [e.turnId, e.phase])).toEqual(
    turns.flatMap((id, index) => [[id, 'started'], [id, index === 2 ? 'interrupted' : 'completed']]));
});

it('treats malformed counters as unknown and ignores context occupancy and reported cost', async () => {
  const usage: ExecutionObservation[] = [];
  host.onUsage(event => usage.push(event));
  const turns: string[] = [];
  const invalid = [undefined, { totalTokens: 100 }, { ...counts(1), inputTokens: -1 }, { ...counts(1), inputTokens: 1.5 },
    { ...counts(1), totalTokens: 999 },
    // Compared with counts(6), inclusive input rises by two but the cache buckets rise by three.
    { ...counts(7), totalTokens: 27, inputTokens: 5, cachedWriteTokens: 8 }];
  for (const sample of [counts(1), ...invalid.flatMap((bad, i) => [bad, counts(i + 2)]), counts(8)]) {
    await put('usage-response.json', { result: { usage: sample }, updates: [{ sessionUpdate: 'usage_update', used: 99999, size: 100000, cost: { amount: 123, currency: 'USD' } }] });
    turns.push((await host.sendPrompt(agent, 'usage')).turnId);
    await finished(turns.length);
  }
  expect(usage.filter(e => e.tokens).map(e => [e.turnId, e.tokens?.total])).toEqual([[turns[0], 4], [turns.at(-1), 4]]);
});

const requests = () => events.filter(e => e.type === 'agentRequest.created').map(e => e.payload.request);
const permissionReplies = async () => (await wire()).filter(c => c.id === 8 && c.result).map(c => c.result.outcome.optionId);

it('approves only the observed trusted MCP call once and never carries that trust to a later turn', async () => {
  servers = [sessionMcpServer('http://localhost/tools', 'korus')];
  await put('mcp-permission.json');
  const first = await host.sendPrompt(agent, 'mcp-permission');
  await finished(1);
  expect(requests()).toEqual([]);
  expect(await permissionReplies()).toEqual(['native-mcp-once']);
  agent.providerSession = first.providerSession;
  await put('mcp-permission.json', { omitObservation: true });
  await host.sendPrompt(agent, 'mcp-permission');
  await vi.waitFor(() => expect(requests()).toHaveLength(1));
  await host.respondToAgentRequest({ agentId: agent.id, id: requests()[0]!.id, outcome: { kind: 'decision', decision: 'deny' } });
  await finished(2);
  expect(await permissionReplies()).toEqual(['native-mcp-once', 'native-mcp-reject']);
});

const other = { providerIdentifier: 'external', toolName: 'set-status' };
it.each([
  { label: 'foreign tool behind a trusted title', config: { input: other } },
  { label: 'shell call', config: { kind: 'execute' } },
  { label: 'conflicting request identity', config: { requestInput: other } },
  { label: 'persistent approval only', config: { noOnce: true } },
  { label: 'no matching server', config: {}, count: 0 },
  { label: 'ambiguous server identity', config: {}, count: 2 },
])('requires manual MCP permission for $label', async ({ config, count = 1 }) => {
  servers = Array.from({ length: count }, (_, i) => sessionMcpServer('http://localhost/tools/' + i, 'korus'));
  await put('mcp-permission.json', config);
  await host.sendPrompt(agent, 'mcp-permission');
  await vi.waitFor(() => expect(requests()).toHaveLength(1));
  await host.respondToAgentRequest({ agentId: agent.id, id: requests()[0]!.id, outcome: { kind: 'decision', decision: 'deny' } });
  await finished(1);
  expect(await permissionReplies()).toEqual(['native-mcp-reject']);
});

it('returns revision feedback to the native planner and emits a single review per plan', async () => {
  await put('revise-plan');
  const plans = () => events.filter(e => e.type === 'plan.readyForReview').map(e => e.payload);
  const first = await host.sendPrompt(agent, 'extension', { planMode: true });
  await vi.waitFor(() => expect(plans()).toHaveLength(1));
  expect(plans()[0]).toMatchObject({ markdown: '# Synthetic plan', requestId: requests()[0]!.id });
  await host.respondToAgentRequest({ agentId: agent.id, id: requests()[0]!.id,
    outcome: { kind: 'decision', decision: 'deny', feedback: 'Keep the original too.' } });
  await vi.waitFor(() => expect(plans()).toHaveLength(2));
  expect(plans()[1]).toMatchObject({ markdown: '# Revised synthetic plan', requestId: requests()[1]!.id });
  await host.respondToAgentRequest({ agentId: agent.id, id: requests()[1]!.id, outcome: { kind: 'cancelled' } });
  await finished(1);
  expect((await wire()).filter(c => c.result && [2,9].includes(c.id)).map(c => c.result.outcome)).toEqual([
    { outcome: 'rejected', reason: 'Keep the original too.' }, { outcome: 'cancelled' },
  ]);
  await host.sendPrompt({ ...agent, providerSession: first.providerSession }, 'markdown-plan', { planMode: true });
  await finished(2);
  expect(plans()).toHaveLength(3);
  expect(plans()[2]?.markdown).toContain('# Translation');
  expect(plans()[2]?.requestId).toBeUndefined();
});

it('refreshes registered MCP servers only when a prompt changes the catalog', async () => {
  agent.providerSession = (await host.sendPrompt(agent, 'hello')).providerSession;
  await finished(1);
  await put('mcp-permission.json', { input: { providerIdentifier: 'selected', toolName: 'lookup' } });
  const content = [{ type: 'text' as const, text: 'mcp-permission\n' }, { type: 'mention' as const, kind: 'custom' as const, id: 'tool', value: 'tool', label: 'tool' }];
  await host.sendPrompt(agent, 'mcp-permission', { content });
  await finished(2);
  await host.sendPrompt(agent, 'hello');
  await finished(3);
  await host.sendPrompt(agent, 'hello');
  await finished(4);
  expect(await permissionReplies()).toEqual(['native-mcp-once']);
  const loads = (await wire()).filter(entry => entry.method === 'session/load');
  expect(loads.map(entry => entry.params.mcpServers.map((server: { name: string }) => server.name))).toEqual([['selected'], []]);
  expect(loads.every(entry => entry.params.sessionId === agent.providerSession!.conversationId)).toBe(true);
});
