import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CodexAppServerClient, type CodexRequestSettledInfo, type v2 } from '@korus-dev/codex-sdk';
import { CodexHost, type CodexHostOptions } from '../../src/providers/codex';
import type { HarnessDiagnostic } from '../../src/diagnostics';
import type { CodexEvent } from '../../src/internal';
import { configRequirements, MockCodexAppServer, deferred, pluginSummary, resumeResponse, testModel, thread, turn } from './helpers/host-fixture';
import { accountReadDefaults, accountUpdateDefaults } from './helpers/protocol-defaults';
import type { MockCodexAppServerHandlers } from './helpers/mock-codex-app-server';

function connection(
  handlers: MockCodexAppServerHandlers = {},
  options: Pick<CodexHostOptions, 'autoSelectFirstConversation' | 'cwd'> = {},
) {
  const transport = new MockCodexAppServer(handlers);
  const host = new CodexHost({ ...options, client: new CodexAppServerClient(transport) });
  onTestFinished(() => host.close());
  return { host, transport };
}

function threadList(...ids: string[]): v2.ThreadListResponse {
  return { data: ids.map(id => thread(id, false)), readStates: null, nextCursor: null, backwardsCursor: null };
}

describe('CodexHost', () => {
  it('validates the trusted top-level CODEX_HOME seam and rejects transport conflicts', () => {
    const client = new CodexAppServerClient(new MockCodexAppServer());
    expect(() => new CodexHost({ client, codexHome: 'relative/home' })).toThrow(
      'codexHome must be an absolute path',
    );
    expect(() => new CodexHost({ client, codexHome: '   ' })).toThrow('codexHome cannot be empty');
    expect(() => new CodexHost({
      client,
      codexHome: '/tmp/codex-a',
      transport: { codexHome: '/tmp/codex-b' },
    })).toThrow('codexHome conflicts with transport.codexHome');
    expect(() => new CodexHost({
      client,
      codexHome: '/tmp/codex-a',
      transport: { codexHome: '/tmp/codex-a' },
    })).not.toThrow();
  });

  it('enters an error state after disconnect and reconnects the app-server', async () => {
    const transport = new MockCodexAppServer({
      'thread/list': () => threadList('first', 'thread-existing'),
      'turn/start': () => ({ turn: turn('turn-live', 'inProgress', []) }),
    });
    const settled: CodexRequestSettledInfo[] = [];
    const diagnostics: HarnessDiagnostic[] = [];
    const host = new CodexHost({
      client: new CodexAppServerClient(transport, { onRequestSettled: record => settled.push(record) }),
      cwd: '/tmp/project', onDiagnostic: record => diagnostics.push(record),
    });
    // A legacy application flag must not enable SDK-owned output or filtering.
    vi.stubEnv('CODEX_APP_SDK_TRACE_CONVERSATION_LOAD', '1');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const events: CodexEvent[] = [];
      onTestFinished(host.onEvent(event => events.push(event)));
      await host.connect();
      await host.selectConversation('thread-existing');
      events.length = 0;
      expect(diagnostics.some(record => record.stage === 'snapshot.cloned')).toBe(true);
      diagnostics.length = 0; settled.length = 0;

      transport.fail(new Error('app-server exited'));
      expect(host.getSnapshot()).toMatchObject({
        status: 'error',
        busy: false,
        approvals: [],
        error: 'app-server exited',
      });
      expect(events).toContainEqual(expect.objectContaining({
        type: 'host.statusChanged',
        origin: 'lifecycle',
        payload: { status: 'error', error: 'app-server exited' },
      }));

      await expect(host.connect()).resolves.toMatchObject({ status: 'ready', error: null });
      expect(transport.start).toHaveBeenCalledTimes(2);
      expect(transport.requests('account/read')).toHaveLength(2);
      expect(transport.requests('thread/list')).toHaveLength(2);
      expect(transport.requests('thread/resume').map(request => request.params.threadId))
        .toStrictEqual(['first', 'thread-existing', 'thread-existing']);
      const stages = diagnostics.filter(record => record.layer === 'codex-sdk');
      expect(new Set(stages.map(record => record.stage)).size).toBeGreaterThan(1);
      for (const stage of stages) expect(stage).toMatchObject({
        threadId: 'thread-existing', stageMs: expect.any(Number), elapsedMs: expect.any(Number),
      });
      expect(settled).toContainEqual(expect.objectContaining({
        id: transport.lastRequest('thread/resume')?.id,
        method: 'thread/resume', outcome: 'ok', startedAt: expect.any(Number), durationMs: expect.any(Number),
      }));
      for (const record of settled) {
        expect(record.startedAt).toBeGreaterThan(1_000_000_000_000);
        expect(record.durationMs).toBeGreaterThanOrEqual(0);
        expect(record).not.toHaveProperty('params');
      }

      await host.sendMessage('Message after reconnect');
      expect(transport.lastRequest('turn/start')).toMatchObject({
        params: expect.objectContaining({ threadId: 'thread-existing' }),
      });
      expect(settled.some(record => record.method === 'turn/start')).toBe(true);
      expect(warning).not.toHaveBeenCalled();
    } finally { await host.close(); warning.mockRestore(); vi.unstubAllEnvs(); }
  });

  it('ignores a disconnect queued by the client just before shutdown', async () => {
    const transport = new MockCodexAppServer();
    const client = new CodexAppServerClient(transport);
    const subscribe = client.onDisconnect.bind(client);
    client.onDisconnect = listener => subscribe(error => queueMicrotask(() => listener(error)));
    const host = new CodexHost({ client });
    try {
      await host.connect();
      transport.fail(new Error('late disconnect'));
    } finally { await host.close(); }
    expect(host.getSnapshot()).toMatchObject({ status: 'idle', error: null });
  });

  it('publishes why pending UI work was resolved when the app-server disconnects', async () => {
    const { host, transport } = connection();
    const events: CodexEvent[] = [];
    onTestFinished(host.onEvent(event => events.push(event)));
    await host.connect();
    await host.conversation('background').load();
    for (const threadId of ['thread-existing', 'background']) {
      transport.emitNotification('turn/started', { threadId, turn: turn('turn-disconnect', 'inProgress', []) });
      expect(host.getConversationSnapshot(threadId).busy).toBe(true);
    }

    transport.emitServerRequest('disconnect-approval', 'item/commandExecution/requestApproval', { kind: 'command', startedAtMs: 1,
        threadId: 'thread-existing', turnId: 'turn-disconnect', itemId: 'command-disconnect',
        command: 'npm test', cwd: '/tmp/project', reason: null, environmentId: null,
        commandActions: [], networkApprovalContext: null, additionalPermissions: null,
        availableDecisions: ['accept', 'decline'], proposedExecpolicyAmendment: null,
      });
    transport.emitServerRequest('disconnect-input', 'item/tool/requestUserInput', { isBlocking: false,
        threadId: 'thread-existing', turnId: 'turn-disconnect', itemId: 'input-disconnect',
        autoResolutionMs: null,
        questions: [{
          id: 'answer', header: 'Answer', question: 'Continue?', isOther: false, isSecret: false,
          options: null,
        }],
      });
    await vi.waitFor(() => expect(host.getSnapshot()).toMatchObject({
      approvals: [expect.objectContaining({ id: 'disconnect-approval' })],
      clientRequests: [expect.objectContaining({ id: 'disconnect-input' })],
    }));
    events.length = 0;

    transport.fail(new Error('socket lost'));
    for (const id of ['thread-existing', 'background']) {
      expect(host.getConversationSnapshot(id)).toMatchObject({
        busy: false, activeTurnId: null, historyLoading: false, error: 'socket lost', approvals: [], clientRequests: [],
      });
    }
    expect(host.getSnapshot()).toMatchObject({ status: 'error', activeTurnId: null, approvals: [], clientRequests: [] });

    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'approval.resolved',
        origin: 'notification',
        payload: expect.objectContaining({ reason: 'host_disconnected' }),
      }),
      expect.objectContaining({
        type: 'clientRequest.resolved',
        origin: 'notification',
        payload: expect.objectContaining({ reason: 'host_disconnected' }),
      }),
    ]));
  });

  it('clears the previous account before reconnecting signed out or as another user', async () => {
    let account: v2.Account | null = { type: 'apiKey' };
    const { host, transport } = connection({
      'account/read': () => ({ ...accountReadDefaults, account }),
      'thread/settings/update': () => ({}),
      'turn/start': () => ({ turn: turn('in-flight', 'inProgress', []) }),
    });
    await host.connect();
    const previous = host.conversation('thread-existing');
    await host.updateConversationSettings({ planMode: true });
    await host.sendMessage('First');
    await host.sendMessage('Queued');
    expect(host.getSnapshot()).toMatchObject({ planMode: true, queuedPrompts: [{ text: 'Queued' }] });

    transport.fail(new Error('restart'));
    account = { type: 'chatgpt', workspaceName: null, email: 'next@example.test', planType: 'pro' };
    await host.connect();
    expect(host.conversation('thread-existing')).not.toBe(previous);
    expect(host.getSnapshot()).toMatchObject({ authentication: { account: { email: account.email } }, queuedPrompts: [], planMode: false });

    transport.emitNotification('turn/plan/updated', {
      threadId: 'thread-existing', turnId: 'turn-history', explanation: 'Private plan',
      plan: [{ step: 'Review drafts', status: 'completed' }],
    });
    expect(host.getSnapshot()).toMatchObject({ executionPlan: { turnId: 'turn-history' }, historyState: { fullyLoaded: true } });
    transport.fail(new Error('restart'));
    account = null;
    await host.connect();
    expect(host.getSnapshot()).toMatchObject({
      status: 'ready', authentication: { account: null, requiresOpenaiAuth: true },
      conversations: [], activeConversationId: null, activeTurnId: null, turns: [], messages: [],
      approvals: [], clientRequests: [], answeredClientRequestIds: [], queuedPrompts: [],
      models: [], modelCatalogStatus: 'notLoaded', skills: [], skillCatalogStatus: 'notLoaded',
      plugins: [], pluginCatalogStatus: 'notLoaded', approvalPresets: [], approvalPreset: null,
      permissionProfiles: [], selectedModelId: null, selectedReasoningEffort: null, selectedServiceTier: null,
      executionPlan: null, historyState: { fullyLoaded: false, hasOlder: false },
      planMode: false, busy: false, historyLoading: false, error: null,
    });
    expect(transport.requests('thread/list')).toHaveLength(2);
    expect(transport.requests('model/list')).toHaveLength(2);
  });

  it('bootstraps Codex and exposes conversation summaries without protocol details', async () => {
    const { host, transport } = connection({}, { cwd: '/tmp/project' });
    const listener = vi.fn();
    onTestFinished(host.onStateChange(listener));

    const snapshot = await host.connect();
    expect(transport.lastRequest('initialize')?.params).toStrictEqual({
      clientInfo: { name: 'codex_app_sdk', title: 'Codex Host', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });

    expect(snapshot).toMatchObject({
      status: 'ready',
      activeConversationId: 'thread-existing',
      conversations: [{
        id: 'thread-existing',
        title: 'Existing thread',
        preview: 'Existing thread',
        cwd: '/tmp/project',
      }],
      messages: expect.arrayContaining([expect.objectContaining({
        id: 'user-thread-existing-turn-history-user-history',
      })]),
      modelCatalogStatus: 'loaded',
      selectedModelId: 'gpt-5',
      approvalPreset: 'ask-for-approval',
    });
    expect(transport.sent.map((message) => 'method' in message ? message.method : null)).toStrictEqual([
      'initialize', 'initialized', 'experimentalFeature/list', 'account/read', 'model/list',
      'permissionProfile/list',
      'account/rateLimits/read', 'thread/list', 'configRequirements/read', 'thread/resume', 'thread/goal/get',
      'plugin/installed',
    ]);
    expect(transport.lastRequest('account/read')).toMatchObject({ params: { refreshToken: false } });
    expect(transport.lastRequest('thread/resume')).toMatchObject({
      params: {
        threadId: 'thread-existing',
        excludeTurns: true,
        initialTurnsPage: { limit: 5, itemsView: 'full', sortDirection: 'desc' },
      },
    });
    expect(listener).toHaveBeenCalled();
    await expect(host.connect()).resolves.toMatchObject({ status: 'ready' });
    expect(transport.start).toHaveBeenCalledOnce();
  });

  it('ignores the initial account read if a newer notification already signed out', async () => {
    const initial = deferred<v2.GetAccountResponse>();
    const signedOut = { ...accountReadDefaults, account: null };
    let reads = 0;
    const { host, transport } = connection({ 'account/read': () => ++reads === 1 ? initial.promise : signedOut });
    const connecting = host.connect();
    await vi.waitFor(() => expect(reads).toBe(1));
    transport.emitNotification('account/updated', { ...accountUpdateDefaults, authMode: null, planType: null });
    await vi.waitFor(() => expect(host.getSnapshot().authentication.status).toBe('loaded'));
    initial.resolve({ ...signedOut, account: { type: 'apiKey' } });
    await expect(connecting).resolves.toMatchObject({ status: 'ready', authentication: { account: null }, conversations: [] });
    expect(transport.requests('thread/list')).toHaveLength(0);
  });

  it.each([
    ['unchanged', false], ['signed out', false], ['signed out', true], ['switched', true],
  ] as const)('uses the current account during startup (%s, auto-select %s)', async (change, autoSelectFirstConversation) => {
    const listing = deferred<v2.ThreadListResponse>();
    const started = deferred<void>();
    let account: v2.Account | null = { type: 'apiKey' };
    const { host, transport } = connection({
      'account/read': () => ({ ...accountReadDefaults, account }),
      'model/list': async () => {
        await listing.promise;
        return { data: [testModel('test', 'test', true)], nextCursor: null };
      },
      'permissionProfile/list': async () => {
        await listing.promise;
        return { data: [{ id: ':workspace', description: null, allowed: true }], nextCursor: null };
      },
      'thread/list': () => {
        if (account?.type === 'chatgpt') return threadList('fresh');
        started.resolve();
        return listing.promise;
      },
    }, { autoSelectFirstConversation });
    const notifications: CodexEvent[] = [];
    const listed: string[] = [];
    onTestFinished(host.onEvent(event => {
      if (event.type === 'authentication.changed' && event.origin === 'notification') notifications.push(event);
      if (event.type === 'conversation.summaryUpserted' && event.payload.reason === 'listed') listed.push(event.conversationId);
    }));

    const connecting = host.connect();
    await started.promise;
    if (change === 'signed out') account = null;
    if (change === 'switched') account = { type: 'chatgpt', email: 'next@example.test', planType: 'pro', workspaceName: null };
    transport.emitNotification('account/updated', {
      ...accountUpdateDefaults, authMode: !account ? null : account.type === 'chatgpt' ? 'chatgpt' : 'apikey',
      planType: account?.type === 'chatgpt' ? account.planType : null,
    });
    try {
      await vi.waitFor(() => expect(notifications.at(-1)?.payload).toStrictEqual({
        authentication: {
          status: 'loaded', account: account?.type === 'chatgpt' ? { type: 'chatgpt', email: account.email, planType: account.planType } : account,
          requiresOpenaiAuth: true, error: null,
          login: { status: 'idle', loginId: null, authUrl: null, error: null },
        },
      }));
    } finally {
      listing.resolve(threadList('old'));
    }
    const connected = await connecting;
    const expected = change === 'signed out' ? [] : [change === 'switched' ? 'fresh' : 'old'];
    expect(connected.status).toBe('ready');
    expect(connected.conversations.map(t => t.id)).toEqual(expected);
    expect(connected.activeConversationId).toBe(change === 'switched' ? 'fresh' : null);
    if (change === 'signed out') expect(connected).toMatchObject({ messages: [], models: [], permissionProfiles: [] });
    expect(listed).toEqual(expected);
    expect(transport.requests('thread/list')).toHaveLength(change === 'switched' ? 2 : 1);
    expect(transport.requests('thread/resume').map(r => r.params.threadId)).toEqual(autoSelectFirstConversation ? expected : []);
  });

  it('discards a startup resume that arrives after sign-out without publishing its history', async () => {
    const resume = deferred<v2.ThreadResumeResponse>();
    let account: v2.Account | null = { type: 'apiKey' };
    const { host, transport } = connection({
      'account/read': () => ({ ...accountReadDefaults, account }),
      'thread/resume': () => resume.promise,
    });
    const histories: string[] = [];
    onTestFinished(host.onEvent(event => {
      if (event.type === 'conversation.historyReplaced') histories.push(event.conversationId);
    }));
    const connecting = host.connect();
    await vi.waitFor(() => expect(transport.requests('thread/resume')).toHaveLength(1));
    account = null;
    transport.emitNotification('account/updated', { ...accountUpdateDefaults, authMode: null, planType: null });
    await vi.waitFor(() => expect(host.getSnapshot().authentication).toMatchObject({ status: 'loaded', account: null }));
    const signedOut = host.getSnapshot();
    resume.resolve(resumeResponse(thread('thread-existing', true)));
    const connected = await connecting;
    for (const state of [signedOut, connected]) {
      expect(state).toMatchObject({ activeConversationId: null, historyLoading: false, messages: [], conversations: [], models: [] });
    }
    expect(histories).toEqual([]);
  });

  it('honors a second forced refresh without resuming an already loaded conversation', async () => {
    const { host, transport } = connection({ 'account/logout': () => ({}) });
    await host.connect();
    // After logout the server still allows the same account, so both operations must refresh its catalogs.
    await Promise.all([host.refreshAccount(), host.logout()]);
    expect(transport.requests('model/list')).toHaveLength(3);
    expect(transport.requests('thread/resume')).toHaveLength(1);
    expect(transport.requests('skills/list')).toHaveLength(0);
  });

  it.each(['account update', 'logout'])('delays skill discovery until the %s catalogs are ready', async action => {
    const pending = deferred<void>();
    let refreshing = false;
    const order: string[] = [];
    const { host, transport } = connection({
      'account/logout': () => ({}),
      'account/read': async () => {
        if (refreshing && action === 'account update') await pending.promise;
        return {
          ...accountReadDefaults,
          account: { type: 'chatgpt', workspaceName: null, email: 'test@example.test', planType: refreshing ? 'pro' : 'plus' },
        };
      },
      'thread/list': async () => {
        if (!refreshing) return threadList();
        if (action === 'logout') await pending.promise;
        return threadList('fresh');
      },
      'skills/list': () => { order.push('skills'); return { data: [] }; },
    }, { autoSelectFirstConversation: false });
    await host.connect();
    onTestFinished(host.onEvent(event => {
      if (event.type === 'conversation.summaryUpserted') order.push('summary');
    }));

    refreshing = true;
    const refresh = action === 'logout' ? host.logout()
      : transport.emitNotification('account/updated', { ...accountUpdateDefaults, authMode: 'chatgpt', planType: 'pro' });
    const blockedRequest = action === 'logout' ? 'thread/list' : 'account/read';
    await vi.waitFor(() => expect(transport.requests(blockedRequest)).toHaveLength(2));
    const skills = host.listSkills();
    pending.resolve();
    await Promise.all([refresh, skills]);
    expect(order).toEqual(['summary', 'skills']);
  });

  it('enables only supported disabled features across all discovery pages', async () => {
    const feature = (name: string): v2.ExperimentalFeature => ({
      name, stage: 'underDevelopment', displayName: null, description: null, announcement: null,
      enabled: false, defaultEnabled: false,
    });
    const { host, transport } = connection({
      'experimentalFeature/list': ({ cursor }) => cursor === null
        ? { data: [feature('compaction_image_budget'), feature('unrelated')], nextCursor: 'page-2' }
        : { data: [feature('default_mode_request_user_input')], nextCursor: null },
      'experimentalFeature/enablement/set': ({ enablement }) => ({ enablement }),
    });

    await host.connect();
    expect(transport.requests('experimentalFeature/list').map(request => request.params)).toStrictEqual([
      { cursor: null, limit: 100, threadId: null }, { cursor: 'page-2', limit: 100, threadId: null },
    ]);
    expect(transport.requests('experimentalFeature/enablement/set').map(request => request.params)).toStrictEqual([
      { enablement: { compaction_image_budget: true, default_mode_request_user_input: true } },
    ]);
  });

  it('keeps older app-server releases usable when feature discovery is unavailable', async () => {
    const { host, transport } = connection({
      'experimentalFeature/list': () => { throw Object.assign(new Error('Method not found'), { code: -32601 }); },
    });
    await expect(host.connect()).resolves.toMatchObject({ status: 'ready' });
    expect(transport.requests('experimentalFeature/enablement/set')).toHaveLength(0);
  });

  it.each(['transport', 'experimentalFeature/list', 'thread/list'])('can retry after a failure at %s', async stage => {
    let fail = true;
    const offline = Object.assign(new Error('offline'), { code: -32000 });
    const { host, transport } = connection({
      'experimentalFeature/list': () => {
        if (fail && stage === 'experimentalFeature/list') throw offline;
        return { data: [], nextCursor: null };
      },
      'thread/list': () => {
        if (fail && stage === 'thread/list') throw offline;
        return threadList('recovered');
      },
    });
    if (stage === 'transport') transport.start.mockRejectedValueOnce(offline);
    const statuses: string[] = [];
    onTestFinished(host.onEvent(event => {
      if (event.type === 'host.statusChanged' && event.origin === 'lifecycle') statuses.push(event.payload.status);
    }));

    await expect(host.connect()).rejects.toThrow('offline');
    expect(host.getSnapshot()).toMatchObject({ status: 'error', error: 'offline' });
    fail = false;
    await expect(host.connect()).resolves.toMatchObject({ status: 'ready', error: null, activeConversationId: 'recovered' });
    expect(statuses).toEqual(['connecting', 'error', 'connecting', 'ready']);
  });

  it('exposes the installed plugin catalog with canonical ids and renderer-safe presentation metadata', async () => {
    const { host, transport } = connection({
      'thread/list': () => ({ readStates: null, backwardsCursor: null,
        data: [
          thread('thread-existing', false),
          { ...thread('thread-other', false), cwd: '/workspace/other' },
        ],
        nextCursor: null,
      }),
      'plugin/installed': () => ({
        marketplaces: [{
          name: 'installed',
          path: null,
          interface: null,
          plugins: [
            pluginSummary('gmail@openai-curated-remote', 'gmail', {
              displayName: ' Gmail ',
              shortDescription: ' Mail and calendar ',
              longDescription: ' Work with Gmail messages. ',
              brandColor: ' #ea4335 ',
              composerIconUrl: 'https://cdn.example.com/gmail-composer.png',
              logoUrl: 'https://cdn.example.com/gmail-logo.png',
              logoUrlDark: 'https://cdn.example.com/gmail-logo-dark.png',
            }),
            pluginSummary('drive@openai-curated-remote', 'drive', {
              displayName: 'Drive',
              logoUrl: 'https://cdn.example.com/drive-logo.png',
              logoUrlDark: 'https://cdn.example.com/drive-logo-dark.png',
            }),
          ],
        }],
        marketplaceLoadErrors: [],
      }),
    }, { cwd: '/tmp/project' });
    const events: CodexEvent[] = [];
    onTestFinished(host.onEvent(event => events.push(event)));

    await host.connect();
    await vi.waitFor(() => expect(host.getSnapshot().pluginCatalogStatus).toBe('loaded'));

    expect(transport.lastRequest('plugin/installed')).toMatchObject({
      params: { cwds: ['/tmp/project', '/workspace/other'] },
    });
    expect(host.getSnapshot().plugins).toStrictEqual([
      {
        id: 'gmail@openai-curated-remote',
        name: 'gmail',
        displayName: 'Gmail',
        shortDescription: 'Mail and calendar',
        longDescription: 'Work with Gmail messages.',
        brandColor: '#ea4335',
        iconUrl: 'https://cdn.example.com/gmail-composer.png',
        iconUrlDark: 'https://cdn.example.com/gmail-composer.png',
        enabled: true,
      },
      {
        id: 'drive@openai-curated-remote',
        name: 'drive',
        displayName: 'Drive',
        iconUrl: 'https://cdn.example.com/drive-logo.png',
        iconUrlDark: 'https://cdn.example.com/drive-logo-dark.png',
        enabled: true,
      },
    ]);
    expect(events.filter((event) => event.type === 'catalog.pluginsChanged')).toStrictEqual([
      expect.objectContaining({
        origin: 'action',
        payload: { plugins: [], status: 'loading' },
      }),
      expect.objectContaining({
        origin: 'action',
        payload: { plugins: host.getSnapshot().plugins, status: 'loaded' },
      }),
    ]);
  });

  it('does not block ready state on a cold installed-plugin lookup', async () => {
    const pendingPlugins = deferred<v2.PluginInstalledResponse>();
    const { host, transport } = connection({
      'plugin/installed': () => pendingPlugins.promise,
    });

    await expect(host.connect()).resolves.toMatchObject({
      status: 'ready',
      pluginCatalogStatus: 'loading',
      plugins: [],
    });
    expect(transport.lastRequest('plugin/installed')).toBeDefined();

    pendingPlugins.resolve({ marketplaces: [], marketplaceLoadErrors: [] });
    await vi.waitFor(() => expect(host.getSnapshot().pluginCatalogStatus).toBe('loaded'));
  });

  it('connects signed out and becomes fully usable after managed ChatGPT login completes', async () => {
    let account: v2.Account | null = null;
    const { host, transport } = connection({
      'account/read': () => ({ ...accountReadDefaults, account }),
      'account/login/start': () => ({
        type: 'chatgpt',
        loginId: 'login-1',
        authUrl: 'https://auth.example.test/login',
      }),
      'thread/start': () => resumeResponse(thread('thread-new', false)),
      'thread/settings/update': () => ({}),
      'turn/start': () => ({ turn: turn('turn-live', 'inProgress', []) }),
    });

    await expect(host.connect()).resolves.toMatchObject({
      status: 'ready',
      authentication: {
        status: 'loaded',
        account: null,
        requiresOpenaiAuth: true,
        error: null,
      },
      conversations: [],
      modelCatalogStatus: 'notLoaded',
    });
    expect(transport.requests('thread/list')).toHaveLength(0);

    await expect(host.startChatGptLogin()).resolves.toStrictEqual({
      loginId: 'login-1',
      authUrl: 'https://auth.example.test/login',
    });
    expect(transport.lastRequest('account/login/start')).toMatchObject({
      params: { type: 'chatgpt' },
    });
    expect(host.getSnapshot().authentication.login).toMatchObject({
      status: 'pending',
      loginId: 'login-1',
    });

    account = { type: 'chatgpt', workspaceName: null, email: 'kid@example.test', planType: 'plus' };
    transport.emitNotification('account/login/completed', { onboardingEntrypoint: null, loginId: 'login-1', success: true, error: null });
    await vi.waitFor(() => expect(host.getSnapshot()).toMatchObject({
      status: 'ready',
      authentication: {
        account: { type: 'chatgpt', email: 'kid@example.test', planType: 'plus' },
        requiresOpenaiAuth: true,
        login: { status: 'completed', loginId: 'login-1', error: null },
      },
      modelCatalogStatus: 'loaded',
      conversations: [{ id: 'thread-existing' }],
    }));

    await host.createConversation();
    await host.sendMessage('Hello after login');
    expect(transport.lastRequest('turn/start')).toMatchObject({
      params: expect.objectContaining({ threadId: 'thread-new' }),
    });
  });

  it('exposes state-neutral pairing, client management, and managed requirements methods', async () => {
    const status = {
      status: 'connected' as const,
      serverName: 'codex-desktop',
      installationId: 'installation-1',
      environmentId: 'environment-1',
    };
    const requirements = configRequirements({ allowRemoteControl: true });
    const { host, transport } = connection({
      'configRequirements/read': () => ({ supportsIndependentSpeedModes: null, requirements }),
      'remoteControl/status/read': () => status,
      'remoteControl/enable': () => ({ ...status, status: 'connecting' as const }),
      'remoteControl/disable': () => ({ ...status, status: 'disabled' as const, environmentId: null }),
      'remoteControl/pairing/start': () => ({
        pairingCode: 'pairing-code', manualPairingCode: '1234-5678',
        environmentId: 'environment-1', expiresAt: 123n,
      }),
      'remoteControl/pairing/status': () => ({ claimed: true }),
      'remoteControl/client/list': () => ({
        data: [{
          clientId: 'client-1', displayName: 'Nicolas phone', deviceType: 'phone', platform: 'ios',
          osVersion: '18.0', deviceModel: 'iPhone', appVersion: '1.0.0', lastSeenAt: 123n,
        }],
        nextCursor: null,
      }),
      'remoteControl/client/revoke': () => ({}),
    }, { cwd: '/tmp/project' });
    await host.connect();
    await vi.waitFor(() => expect(host.getSnapshot().pluginCatalogStatus).toBe('loaded'));
    const snapshotBeforeActions = host.getSnapshot();

    await expect(host.readRemoteControlStatus()).resolves.toStrictEqual(status);
    await expect(host.enableRemoteControl({ ephemeral: true })).resolves.toMatchObject({ status: 'connecting' });
    await expect(host.disableRemoteControl()).resolves.toMatchObject({ status: 'disabled', environmentId: null });
    await expect(host.startRemoteControlPairing({ manualCode: true })).resolves.toMatchObject({
      pairingCode: 'pairing-code', manualPairingCode: '1234-5678', expiresAt: 123n,
    });
    await expect(host.readRemoteControlPairingStatus({ pairingCode: 'pairing-code' }))
      .resolves.toStrictEqual({ claimed: true });
    await expect(host.listRemoteControlClients({ environmentId: 'environment-1', limit: 10, order: 'desc' }))
      .resolves.toMatchObject({ data: [expect.objectContaining({ clientId: 'client-1' })], nextCursor: null });
    await expect(host.revokeRemoteControlClient({ environmentId: 'environment-1', clientId: 'client-1' }))
      .resolves.toStrictEqual({});
    await expect(host.readConfigRequirements()).resolves.toStrictEqual(requirements);

    expect(host.getSnapshot()).toStrictEqual(snapshotBeforeActions);
    expect(transport.lastRequest('remoteControl/enable')).toMatchObject({ params: { ephemeral: true } });
    expect(transport.lastRequest('remoteControl/pairing/start')).toMatchObject({ params: { manualCode: true } });
    expect(transport.lastRequest('remoteControl/pairing/status')).toMatchObject({ params: { pairingCode: 'pairing-code' } });
    expect(transport.lastRequest('remoteControl/client/list')).toMatchObject({
      params: { environmentId: 'environment-1', limit: 10, order: 'desc' },
    });
    expect(transport.lastRequest('remoteControl/client/revoke')).toMatchObject({
      params: { environmentId: 'environment-1', clientId: 'client-1' },
    });
  });

});
