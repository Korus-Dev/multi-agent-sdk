import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ExecutionObservation } from '../../../src/contracts/usage';
import { createProviderHost } from '../../../src/harnesses';
import { ClaudeAgentSdkTransport } from '../../../src/providers/claude/agent-sdk-transport';
import { ClaudeHost } from '../../../src/providers/claude/host';
import type { ProviderContext, ProviderDriver, ProviderEvent } from '../../../src/driver';
import { createQueryHarness } from './sdk-query-fixture';

it('includes Claude cache reads and writes exactly once in completed input usage', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'claude-usage-'));
  const harness = createQueryHarness();
  const host = new ClaudeHost(new ClaudeAgentSdkTransport({ createQuery: harness.createQuery }), undefined, { homeDir: root });
  const completed: ExecutionObservation[] = [];
  host.onUsage(event => { if (event.phase === 'completed') completed.push(event); });
  try {
    const sending = host.sendPrompt({ id: 'agent', provider: 'claude', folder: root }, 'Review');
    await vi.waitFor(() => expect(harness.inputs).toHaveLength(1));
    harness.emit({ type: 'system', subtype: 'init', session_id: 's' });
    await sending;
    harness.emit({ type: 'result', subtype: 'success', session_id: 's', is_error: false, usage: {
      input_tokens: 1000, cache_read_input_tokens: 6000, cache_creation_input_tokens: 3000, output_tokens: 1000,
    } });
    await vi.waitFor(() => expect(completed).toHaveLength(1));
    expect(completed[0]!.tokens).toMatchObject({ input: 10000, output: 1000, total: 11000, cacheRead: 6000, cacheWrite: 3000 });
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});

it('keeps CPA instructions and MCP scopes caller-owned through the unified Claude host', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harness-claude-cpa-'));
  const harness = createQueryHarness();
  const transport = new ClaudeAgentSdkTransport({ createQuery: harness.createQuery, client: { name: 'CPA workbench' } });
  const host: ProviderDriver<ProviderContext, ProviderEvent> = createProviderHost('claude', {
    client: { name: 'CPA workbench' }, instructions: () => 'Use the supplied accounting rules.',
    trustedMcpServerName: 'tax_rules', trustedMcpServerNames: ['core'],
    mcpServers: (_, content) => [
      { name: 'core', url: content?.some(part => part.type === 'mention') ? 'http://localhost/selected' : 'http://localhost/core', alwaysLoad: true },
      { name: 'tax_rules', url: 'http://127.0.0.1:1234/tax', enabledTools: ['lookup'] },
      { name: 'tax_rules_external', url: 'http://127.0.0.1:1234/external', alwaysLoad: true },
    ],
    claude: { transport, host: { homeDir: root } },
  });
  const context: ProviderContext = { id: 'tax-assistant', provider: 'claude', folder: root, name: 'Tax assistant' };
  const events: ProviderEvent[] = [];
  host.onEvent(event => events.push(event));
  const complete = (text: string, index?: number) => {
    if (index !== undefined) harness.emit({ type: 'system', subtype: 'init', session_id: 'cpa-session' }, index);
    harness.emit({ type: 'assistant', uuid: `native-${text}`, session_id: 'cpa-session', message: { content: [{ type: 'text', text }] } }, index);
    harness.emit({ type: 'result', subtype: 'success', session_id: 'cpa-session', is_error: false }, index);
  };
  try {
    const sending = host.sendPrompt(context, 'Reconcile this invoice', { content: [
      { type: 'mention', kind: 'custom', id: 'invoice', label: 'Reconcile this invoice', value: 'invoice' },
    ] });
    await vi.waitFor(() => expect(harness.inputs).toHaveLength(1));
    expect(harness.options[0]).toMatchObject({ mcpServers: {
      core: { type: 'http', url: 'http://localhost/selected', alwaysLoad: true },
      tax_rules: { type: 'http', url: 'http://127.0.0.1:1234/tax' },
      tax_rules_external: { type: 'http', url: 'http://127.0.0.1:1234/external', alwaysLoad: true },
    }, systemPrompt: { append: 'Use the supplied accounting rules.' } });
    expect(harness.options[0]!.mcpServers!.tax_rules).not.toHaveProperty('alwaysLoad');
    harness.emit({ type: 'system', subtype: 'init', session_id: 'cpa-session' });
    context.providerSession = (await sending).providerSession;
    const lookup = (server: string) => harness.options[0]!.canUseTool!(`mcp__${server}__lookup`, {}, {
      signal: new AbortController().signal, toolUseID: server, requestId: server,
    });
    const direct = lookup('core');
    const trusted = lookup('tax_rules');
    expect(events.some(event => event.type === 'agentRequest.created')).toBe(false);
    await expect(direct).resolves.toMatchObject({ behavior: 'allow' });
    await expect(trusted).resolves.toMatchObject({ behavior: 'allow' });
    const external = lookup('tax_rules_external');
    expect(events.filter(event => event.type === 'agentRequest.created')).toMatchObject([
      { agentId: context.id, payload: { request: { id: 'tax_rules_external' } } },
    ]);
    await host.respondToAgentRequest({ agentId: context.id, id: 'tax_rules_external', outcome: { kind: 'decision', decision: 'deny' } });
    await expect(external).resolves.toMatchObject({ behavior: 'deny' });
    complete('Invoice reconciled.');
    await vi.waitFor(() => expect(events.some(event => event.type === 'agent.statusChanged' && event.payload.type === 'idle')).toBe(true));
    const scoped = host.executeScopedPrompt!(context, { cwd: root, prompt: 'Verify ledger totals', session: context.providerSession,
      scope: { id: 'ledger-verification', mcpServers: [{ name: 'ledger', url: 'http://127.0.0.1:1234/ledger', alwaysLoad: true, approval: 'auto', enabledTools: ['lookup'] }] },
    });
    await vi.waitFor(() => expect(harness.inputs).toHaveLength(2));
    const index = harness.options.length - 1;
    expect(harness.options[index]).toMatchObject({ mcpServers: { ledger: { type: 'http', url: 'http://127.0.0.1:1234/ledger', alwaysLoad: true } } });
    await expect(harness.options[index]!.canUseTool!('mcp__ledger__lookup', { invoice: 42 }, { signal: new AbortController().signal, toolUseID: 'ledger-lookup', requestId: 'ledger-lookup' })).resolves.toMatchObject({ behavior: 'allow', updatedInput: { invoice: 42 } });
    expect(harness.options[index]!.mcpServers).not.toHaveProperty('tax_rules');
    complete('Ledger verified.', index);
    await expect(scoped).resolves.toMatchObject({ text: 'Ledger verified.', session: { kind: 'claude', conversationId: 'cpa-session' } });
    expect(host.getCapabilities(context)).not.toHaveProperty('codeReview');
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
});
