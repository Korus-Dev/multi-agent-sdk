import { describe, expect, it, vi } from 'vitest';
import type { v2 } from '@korus-dev/codex-sdk';
import { connectHost, deferred, listedTurn, resumeResponse, testGoal, thread, turn } from './helpers/host-fixture';
import { accountReadDefaults, agentMessageDefaults } from './helpers/protocol-defaults';

const noSelection = { autoSelectFirstConversation: false };

describe('Codex conversation lifecycle', () => {
  it('applies model defaults and keeps the new thread’s extension context for resume', async () => {
    const { host, transport, events } = await connectHost({
      'thread/start': () => resumeResponse(thread('new', false)),
      'thread/settings/update': () => ({}),
      'permissionProfile/list': () => ({ data: [{ id: ':workspace', description: null, allowed: true }], nextCursor: null }),
    }, {
      ...noSelection, loadingStrategy: 'eager', conversationDefaults: { model: 'gpt-mini', reasoningEffort: 'high' },
      extensions: [{
        configureConversation: ({ operation, extensionContext }) => ({
          baseInstructions: operation + '-' + extensionContext, developerInstructions: 'Review', config: { review: true },
        }),
        dynamicTools: [{ name: 'lookup', description: 'Lookup', inputSchema: {}, execute: () => 'ok' }],
      }],
    });
    await host.updateConversationSettings({ planMode: true });
    await expect(host.createConversation({ approvalPreset: 'full-access' })).rejects.toThrow(/full-access/);
    await expect(host.createConversation({ serviceTier: 'missing' })).rejects.toThrow(/missing/);
    expect(transport.requests('thread/start')).toHaveLength(0);

    const created = await host.createConversation({
      cwd: '/new', threadSource: 'app', serviceTier: 'priority',
    }, { extensionContext: 'tenant' });
    expect(transport.lastRequest('thread/start')?.params).toMatchObject({
      cwd: '/new', threadSource: 'app', serviceName: 'codex_app_sdk', model: 'gpt-mini-runtime', serviceTier: 'priority',
      approvalPolicy: 'on-request', permissions: ':workspace', baseInstructions: 'start-tenant',
      developerInstructions: 'Review', config: { review: true }, dynamicTools: [{ name: 'lookup' }],
    });
    expect(transport.lastRequest('thread/settings/update')?.params).toStrictEqual({
      threadId: 'new', effort: 'high', collaborationMode: {
        mode: 'plan', settings: { model: 'gpt-mini-runtime', reasoning_effort: 'high', developer_instructions: null },
      },
    });
    expect(created).toMatchObject({
      activeConversationId: 'new', messages: [], selectedModelId: 'gpt-mini', selectedReasoningEffort: 'high',
      selectedServiceTier: 'priority', approvalPreset: 'ask-for-approval', conversations: [{ id: 'new' }, { id: 'thread-existing' }],
    });
    expect(events.filter(e => e.type === 'conversation.selected')).toMatchObject([{ origin: 'action', payload: { conversationId: 'new' } }]);
    expect(events.filter(e => e.type === 'conversation.permissionsChanged')).toMatchObject([{ conversationId: 'new' }]);

    await host.selectConversation('new');
    expect(transport.lastRequest('thread/resume')?.params).toStrictEqual({
      threadId: 'new', cwd: '/new', excludeTurns: true, initialTurnsPage: { limit: 5, sortDirection: 'desc', itemsView: 'full' },
      baseInstructions: 'resume-tenant', developerInstructions: 'Review', config: { review: true },
    });
    expect(transport.requests('thread/turns/list')).toHaveLength(0);
    expect(host.getSnapshot().historyState).toMatchObject({ loadingStrategy: 'eager', fullyLoaded: true, hasOlder: false });
  });

  it.each([
    [{ approvalMode: 'never' }, 'read-only'],
    [{ permissionMode: 'full-access' }, 'danger-full-access'],
  ] as const)('honors explicit policy %o without inventing a model or inheriting a preset', async (policy, sandbox) => {
    const { host, transport } = await connectHost({
      'model/list': () => ({ data: [], nextCursor: null }),
      'thread/start': () => resumeResponse(thread('new', false)),
    }, { ...noSelection, cwd: '/default' });
    await host.createConversation(policy);
    expect(transport.lastRequest('thread/start')?.params).toStrictEqual({
      cwd: '/default', serviceName: 'codex_app_sdk', serviceTier: null, approvalPolicy: 'never', sandbox,
    });
    expect(transport.requests('thread/settings/update')).toHaveLength(0);
    expect(host.getSnapshot().selectedModelId).toBeNull();
  });

  it('keeps the selected tier unless the caller explicitly clears it', async () => {
    const { host, transport } = await connectHost({
      'thread/start': () => resumeResponse(thread('new', false)),
      'thread/settings/update': () => ({}),
    }, noSelection);
    await host.updateConversationSettings({ serviceTier: 'priority' });
    await host.createConversation();
    await host.createConversation({ serviceTier: null });
    expect(transport.requests('thread/start').map(r => r.params.serviceTier)).toEqual(['priority', null]);
  });

  it('shares a failed load, isolates diagnostic failures and retries with an explicit folder', async () => {
    const pending = deferred<v2.ThreadResumeResponse>();
    const diagnostics: string[] = [];
    const observerError = new Error('observer failed');
    const onListenerError = vi.fn(() => { throw new Error('error sink failed'); });
    let fail = true;
    const { host, transport, events } = await connectHost({
      'thread/resume': ({ threadId }) => fail ? pending.promise : resumeResponse(thread(threadId, true)),
    }, {
      ...noSelection, onListenerError,
      onDiagnostic: record => {
        if (record.layer === 'codex-sdk') { diagnostics.push(record.stage); throw observerError; }
      },
    });
    const chat = host.conversation('shared');
    const loads = Promise.allSettled([chat.load(), chat.load()]);
    await vi.waitFor(() => expect(transport.requests('thread/resume')).toHaveLength(1));
    pending.reject(new Error('offline'));
    expect(await loads).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
    expect(chat.getSnapshot()).toMatchObject({ historyLoading: false, error: 'offline' });
    expect(diagnostics).toContain('resume.failed');
    expect(onListenerError).toHaveBeenCalledWith(observerError);
    fail = false;
    await chat.load();
    await chat.load();
    await chat.load({ cwd: '/override' });
    expect(transport.requests('thread/resume').map(r => r.params.cwd)).toEqual([undefined, undefined, '/override']);
    expect(chat.getSnapshot()).toMatchObject({ historyLoading: false, error: null });
    expect(host.getSnapshot().activeConversationId).toBeNull();
    expect(events.filter(e => e.type === 'conversation.historyReplaced').map(e => e.payload.reason)).toEqual(['load', 'load']);
  });

  it.each(['forget', 'account switch', 'reconnect'])('keeps a replacement load independent after %s', async reset => {
    const gates = [deferred<void>(), deferred<void>()];
    const folders: (string | undefined)[] = [];
    let account: v2.Account = { type: 'apiKey' };
    const { host, transport } = await connectHost({
      'account/read': () => ({ account, ...accountReadDefaults }),
    }, {
      ...noSelection, extensions: [{ configureConversation: async ({ cwd }) => {
        const index = folders.push(cwd) - 1;
        await gates[index]?.promise;
        return {};
      } }],
    });
    // Pause before the RPC so that even a disconnect cannot settle the old load.
    const first = host.conversation('shared').load({ cwd: '/old' });
    await vi.waitFor(() => expect(folders).toHaveLength(1));
    if (reset === 'forget') host.forgetConversation('shared');
    if (reset === 'account switch') {
      account = { type: 'chatgpt', workspaceName: null, email: 'next@example.test', planType: 'plus' };
      await host.refreshAccount();
    }
    if (reset === 'reconnect') {
      transport.fail(new Error('offline'));
      await host.connect();
    }
    const chat = host.conversation('shared');
    const replacement = chat.load();
    await vi.waitFor(() => expect(folders).toHaveLength(2));
    gates[0]!.resolve();
    await first;
    const concurrent = chat.load({ cwd: '/different' });
    gates[1]!.resolve();
    await Promise.all([replacement, concurrent]);
    expect(folders).toEqual(['/old', reset === 'reconnect' ? '/old' : undefined]);
    expect(transport.requests('thread/resume')).toHaveLength(2);
  });

  it('keeps paginated turns editable after creation, resume and a full history refresh', async () => {
    const { host, transport, events } = await connectHost({
      'thread/start': () => resumeResponse(thread('new', false)),
      'thread/settings/update': () => ({}),
      'turn/start': () => ({ turn: turn('sent', 'completed', []) }),
      'thread/read': ({ threadId }) => ({ readState: null, thread: thread(threadId, false) }),
      'thread/revert': ({ threadId }) => ({ thread: thread(threadId, false), turnsBackwardsCursor: null, itemsBackwardsCursor: null }),
    }, noSelection);
    await expect(host.readConversationHistory()).rejects.toThrow(/active conversation/);
    await host.createConversation();
    await host.sendMessage('First');
    await host.deleteTurn('sent');
    await host.selectConversation('resumed');
    await host.deleteTurn('turn-history');
    expect(host.getSnapshot().messages).toEqual([]);

    const history = await host.readConversationHistory();
    expect(transport.lastRequest('thread/read')?.params).toStrictEqual({ threadId: 'resumed', includeTurns: false });
    expect(history).toMatchObject({ conversationId: 'resumed', messages: [{ role: 'user' }, { role: 'assistant' }] });
    expect(host.getSnapshot()).toMatchObject({
      historyLoading: false, messages: history.messages, historyState: { hasOlder: false, fullyLoaded: true },
    });
    expect(events.filter(e => e.type === 'conversation.historyReplaced').at(-1)).toMatchObject({
      origin: 'action', conversationId: 'resumed', payload: { reason: 'resync', messages: history.messages },
    });
    await host.deleteTurn('turn-history');
    expect(transport.requests('thread/revert').map(r => r.params)).toStrictEqual([
      { threadId: 'new', beforeTurnId: 'sent' },
      { threadId: 'resumed', beforeTurnId: 'turn-history' },
      { threadId: 'resumed', beforeTurnId: 'turn-history' },
    ]);
  });

  it('isolates background reads and rejects mismatched thread identities even if goal lookup fails', async () => {
    const { host } = await connectHost({
      'thread/resume': ({ threadId }) => resumeResponse(thread(threadId === 'bad-resume' ? 'wrong' : threadId, true)),
      'thread/goal/get': () => { throw new Error('unsupported'); },
      'thread/read': ({ threadId }) => ({ readState: null, thread: thread(threadId === 'bad-read' ? 'wrong' : threadId, false) }),
    });
    const before = host.getSnapshot();
    const history = await host.conversation('background').readHistory();
    expect(history.messages[0]?.metadata?.conversationId).toBe('background');
    for (const id of ['bad-read', 'bad-resume']) {
      const chat = host.conversation(id);
      await expect(chat.readHistory()).rejects.toThrow(/wrong/);
      expect(chat.getSnapshot()).toMatchObject({ historyLoading: false, error: expect.stringContaining(id) });
    }
    expect(host.getSnapshot()).toMatchObject({
      activeConversationId: before.activeConversationId, messages: before.messages, error: null, goal: null,
    });
  });

  it('falls back to a separate first page and reads live history without resuming the thread again', async () => {
    const goal = testGoal({ threadId: 'live' });
    const { host, transport, events } = await connectHost({
      'thread/goal/get': () => ({ goal }),
      'thread/resume': () => {
        const response = resumeResponse({ ...thread('live', false), status: { type: 'active', activeFlags: [] } });
        // Legacy servers supplied only the thread-level cwd.
        Reflect.deleteProperty(response, 'cwd');
        return { ...response, initialTurnsPage: null };
      },
      'thread/turns/list': () => ({
        data: [turn('now', 'inProgress', []), ...thread('live', true).turns.map(listedTurn)], nextCursor: 'older', backwardsCursor: null,
      }),
    }, noSelection);
    const chat = host.conversation('live');
    await chat.load({ cwd: '/requested' });
    await host.selectConversation('live');
    expect(transport.requests('thread/resume')).toHaveLength(1);
    expect(transport.requests('thread/turns/list').map(r => r.params)).toStrictEqual([
      { threadId: 'live', cursor: null, limit: 5, sortDirection: 'desc', itemsView: 'full' },
    ]);
    expect(chat.getSnapshot()).toMatchObject({
      goal, busy: true, activeTurnId: 'now', turnIds: ['turn-history', 'now'],
      historyState: { hasOlder: true, fullyLoaded: false, loadingStrategy: 'lazy' },
    });
    expect(events.find(e => e.type === 'conversation.permissionsChanged')?.payload.cwd).toBe('/tmp/project');
    const history = await chat.readHistory();
    expect(transport.requests('thread/read')).toHaveLength(0);
    expect(history.messages).toEqual(chat.getSnapshot().messages);
    history.messages.splice(0);
    expect(chat.getSnapshot().messages.length).toBeGreaterThan(0);
  });

  it('merges a live compaction marker at its historical position without losing the streaming state', async () => {
    const resume = deferred<v2.ThreadResumeResponse>();
    const { host, transport } = await connectHost({ 'thread/resume': () => resume.promise }, noSelection);
    const chat = host.conversation('chat');
    const loading = chat.load();
    await vi.waitFor(() => expect(transport.requests('thread/resume')).toHaveLength(1));
    const marker = { type: 'contextCompaction', id: 'marker' } as const;
    transport.emitNotification('item/started', { threadId: 'chat', turnId: 't', startedAtMs: 1, item: marker });
    const agent = (id: string): v2.ThreadItem => ({
      type: 'agentMessage', id, text: id, phase: null, ...agentMessageDefaults,
    });
    resume.resolve(resumeResponse({
      ...thread('chat', false), status: { type: 'active', activeFlags: [] },
      turns: [turn('t', 'inProgress', [agent('before'), marker, agent('after')])],
    }));
    await loading;
    expect(chat.getSnapshot().messages).toMatchObject([
      { parts: [{ text: 'before' }] }, { kind: 'compaction', status: 'streaming' }, { parts: [{ text: 'after' }] },
    ]);
  });
});
