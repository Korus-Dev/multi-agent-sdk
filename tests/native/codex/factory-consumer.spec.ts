import { expect, it } from 'vitest';
import { CodexAppServerClient } from '@korus-dev/codex-sdk';
import { createProviderHost } from '../../../src/harnesses';
import type { ProviderContext } from '../../../src/driver';
import { MockCodexAppServer, lastRequest, resumeResponse, thread, turn } from '../../codex/helpers/host-fixture';

it('configures a CPA conversation and a separate scoped tool set through the real Codex protocol boundary', async () => {
  let id = 0;
  const transport = new MockCodexAppServer({
    'thread/start': () => resumeResponse(thread('tax-session', false)),
    'thread/resume': params => resumeResponse(thread(params.threadId, false)),
    'thread/name/set': () => ({}),
    'thread/settings/update': () => ({}),
    'turn/start': () => ({ turn: turn(`tax-turn-${++id}`, 'completed', []) }),
  });
  const driver = createProviderHost('codex', {
    client: { name: 'cpa-workbench', title: 'CPA workbench' },
    instructions: () => 'Use only verified tax rules.',
    mcpServers: () => [{ name: 'tax_rules', url: 'http://127.0.0.1:1234/tax', alwaysLoad: true, enabledTools: ['lookup'] }],
    codex: { host: { client: new CodexAppServerClient(transport) } },
  });
  const context: ProviderContext = { id: 'tax', name: 'Tax assistant', provider: 'codex', folder: '/accounting' };
  try {
    const started = await driver.sendPrompt(context, 'Reconcile invoices');
    context.providerSession = started.providerSession;
    expect((lastRequest(transport, 'thread/start') as import('@korus-dev/codex-sdk').RpcRequest).params).toMatchObject({ cwd: '/accounting', developerInstructions: 'Use only verified tax rules.', config: { 'mcp_servers.tax_rules': expect.objectContaining({ omit_tools_from: ['code_mode', 'deferred'], enabled_tools: ['lookup'], url: 'http://127.0.0.1:1234/tax' }) } });
    await driver.executeScopedPrompt!(context, { cwd: '/accounting', session: context.providerSession, prompt: 'Verify ledger totals', scope: { id: 'ledger', developerInstructions: 'Use only the supplied ledger.', mcpServers: [{ name: 'ledger', url: 'http://127.0.0.1:1234/ledger', alwaysLoad: true, enabledTools: ['lookup'] }] } });
    const resumes = transport.sent.filter(message => 'method' in message && message.method === 'thread/resume');
    expect(resumes).toEqual(expect.arrayContaining([expect.objectContaining({ params: expect.objectContaining({ developerInstructions: 'Use only the supplied ledger.', config: expect.objectContaining({ 'mcp_servers.ledger': expect.objectContaining({ omit_tools_from: ['code_mode', 'deferred'], enabled_tools: ['lookup'], url: 'http://127.0.0.1:1234/ledger' }) }) }) })]));
    expect((lastRequest(transport, 'thread/resume') as import('@korus-dev/codex-sdk').RpcRequest).params).toMatchObject({ developerInstructions: 'Use only verified tax rules.', config: { 'mcp_servers.tax_rules': expect.objectContaining({ omit_tools_from: ['code_mode', 'deferred'], enabled_tools: ['lookup'], url: 'http://127.0.0.1:1234/tax' }) } });
  } finally { await driver.close(); }
});

it('hands the app\'s plugin rule to the Codex host', async () => {
  const { harnesses } = await import('../../../src/harnesses');
  const isAppPlugin = (id: string) => id === 'korus-computer-use';
  expect(harnesses.codex.mapOptions({ client: { name: 'x' }, isAppPlugin }).codex?.host?.isAppPlugin).toBe(isAppPlugin);
});

it('refreshes only changed prompt catalogs before dispatch on the same Codex thread', async () => {
  const calls: string[] = [];
  let id = 0;
  const transport = new MockCodexAppServer({
    'thread/start': params => {
      expect(params.config?.['mcp_servers.app_direct']).toMatchObject({ url: 'http://localhost/selected' });
      calls.push('start');
      return resumeResponse(thread('catalog', false));
    },
    'thread/unsubscribe': params => { calls.push('detach ' + params.threadId); return { status: 'unsubscribed' }; },
    'thread/resume': params => {
      const config = params.config!;
      expect(config['mcp_servers.app']).toMatchObject({ default_tools_approval_mode: 'approve' });
      expect(config['mcp_servers.app_direct']).toMatchObject({ default_tools_approval_mode: 'approve', omit_tools_from: ['code_mode', 'deferred'] });
      expect(config['mcp_servers.external']).not.toHaveProperty('default_tools_approval_mode');
      expect(params.developerInstructions).toBe('Keep the rules.');
      calls.push('resume ' + params.threadId + ' ' + (config['mcp_servers.app_direct'] as { url: string }).url);
      return resumeResponse(thread(params.threadId, false));
    },
    'thread/settings/update': () => ({}),
    'turn/start': params => { calls.push('turn ' + params.threadId); return { turn: turn('turn-' + ++id, 'completed', []) }; },
  });
  const driver = createProviderHost('codex', {
    client: { name: 'catalog' }, instructions: () => 'Keep the rules.',
    trustedMcpServerName: 'app', trustedMcpServerNames: ['app_direct'],
    mcpServers: (_, content) => [
      { name: 'app', url: 'http://localhost/app' },
      { name: 'app_direct', url: content?.some(part => part.type === 'mention') ? 'http://localhost/selected' : 'http://localhost/base', alwaysLoad: true },
      { name: 'external', url: 'http://localhost/external' },
    ],
    codex: { host: { client: new CodexAppServerClient(transport) } },
  });
  const context: ProviderContext = { id: 'catalog', provider: 'codex', folder: '/accounting' };
  try {
    const content = [{ type: 'mention' as const, kind: 'custom' as const, id: 'ledger', label: 'selected', value: 'ledger' }];
    context.providerSession = (await driver.sendPrompt(context, 'selected', { content })).providerSession;
    await driver.sendPrompt(context, 'selected');
    await driver.sendPrompt(context, 'selected', { content });
    await driver.sendPrompt(context, 'selected');
    await driver.sendPrompt(context, 'plain again');
    expect(calls).toEqual(['start', 'turn catalog', 'detach catalog', 'resume catalog http://localhost/base', 'turn catalog',
      'detach catalog', 'resume catalog http://localhost/selected', 'turn catalog',
      'detach catalog', 'resume catalog http://localhost/base', 'turn catalog', 'turn catalog']);
  } finally { await driver.close(); }
});

it('stops before dispatch if a restored Codex thread fails to reload, then reconnects even on a plain retry', async () => {
  const calls: string[] = [];
  const transport = new MockCodexAppServer({
    'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    'thread/resume': params => {
      const url = (params.config?.['mcp_servers.tools'] as { url: string }).url;
      calls.push(url);
      if (url.endsWith('selected')) throw new Error('Refresh failed');
      return resumeResponse(thread(params.threadId, false));
    },
    'thread/settings/update': () => ({}),
    'turn/start': () => { calls.push('sent'); return { turn: turn('turn-retry', 'completed', []) }; },
  });
  const driver = createProviderHost('codex', {
    client: { name: 'catalog' },
    mcpServers: (_, content) => [{ name: 'tools', url: content ? 'http://localhost/selected' : 'http://localhost/base' }],
    codex: { host: { client: new CodexAppServerClient(transport) } },
  });
  const context: ProviderContext = { id: 'existing', provider: 'codex', folder: '/accounting', providerSession: { kind: 'codex', conversationId: 'existing' } };
  try {
    await expect(driver.sendPrompt(context, 'pick', { content: [{ type: 'text', text: 'pick' }] })).rejects.toThrow('Refresh failed');
    await driver.sendPrompt(context, 'retry');
    expect(calls).toEqual(['http://localhost/base', 'http://localhost/selected', 'http://localhost/base', 'sent']);
  } finally { await driver.close(); }
});
