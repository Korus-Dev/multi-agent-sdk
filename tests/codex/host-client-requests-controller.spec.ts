import { describe, expect, it, vi } from 'vitest';
import { CodexHostClientRequestsController } from '../../src/providers/codex/host-client-requests-controller';
import { initialAuthentication } from '../../src/providers/codex/host-authentication';
import { createThreadRuntime, initialHostSnapshot } from '../../src/providers/codex/host-runtime';
import { connectHost } from './helpers/host-fixture';
import { mcpEnvironment } from './helpers/protocol-defaults';

const threadId = 'thread-existing';
const question = { id: 'q', header: 'Question', question: 'Continue?', isOther: false, isSecret: false, options: null };
const ask = { threadId, turnId: 'turn', itemId: 'ask', isBlocking: true, autoResolutionMs: null, questions: [question] };
const form = {
  ...mcpEnvironment, threadId, turnId: null, serverName: 'calendar', mode: 'form', message: '',
  requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'list' },
} as const;

describe('Codex client requests', () => {
  it('declines unsupported forms and empty questions without creating work', async () => {
    const { host, transport, events } = await connectHost();
    transport.emitServerRequest('empty', 'item/tool/requestUserInput', { ...ask, questions: [] });
    transport.emitServerRequest('url', 'mcpServer/elicitation/request', {
      ...form, mode: 'url', url: 'https://example.test', elicitationId: 'url',
    });
    const invalid = [null, [], { codex_approval_kind: 'other' }];
    invalid.forEach((_meta, id) => transport.emitServerRequest(id, 'mcpServer/elicitation/request', { ...form, _meta }));
    await vi.waitFor(() => {
      for (const id of ['empty', 'url', 0, 1, 2]) expect(transport.response(id)).toMatchObject({ error: { code: -32601 } });
    });
    expect(host.getSnapshot()).toMatchObject({ busy: false, clientRequests: [] });
    expect(events.some(e => e.type === 'clientRequest.requested')).toBe(false);
  });

  it('detaches question options and resolves only on the owning thread', async () => {
    const { host, transport, events } = await connectHost();
    const option = { label: 'Yes', description: 'Continue' };
    const questions = [{ ...question, options: [option] }];
    transport.emitServerRequest(17, 'item/tool/requestUserInput', { ...ask, questions, autoResolutionMs: 60000 });
    const [request] = host.getSnapshot().clientRequests;
    expect(request).toStrictEqual({
      id: '17', kind: 'ask_user', conversationId: threadId, turnId: 'turn', itemId: 'ask',
      payload: { request: { itemId: 'ask', delivery: 'tool', blocking: true, questions, autoResolutionMs: 60000 } },
    });
    expect(events.filter(e => e.type === 'tool.started' || e.type === 'clientRequest.requested')).toMatchObject([
      { type: 'tool.started', turnId: 'turn', origin: 'notification', payload: { toolPart: {
        id: 'ask', kind: 'generic', title: 'ask_user_question', status: 'running', input: questions,
        metadata: { requestId: '17', question: question.question },
        statusText: JSON.stringify({ source: 'codex', action: 'ask_user_question', phase: 'running', params: { requestId: '17', questions } }),
      } } },
      { type: 'clientRequest.requested', turnId: 'turn', origin: 'notification', payload: { request } },
    ]);
    option.label = 'Changed';
    expect(host.getSnapshot().clientRequests).toStrictEqual([request]);
    await expect(host.conversation('other').respondToClientRequest({ id: '17' })).rejects.toThrow();
    expect(transport.response(17)).toBeUndefined();

    // A confirmation decision is irrelevant to an ask-user response.
    const response = { id: '17', payload: { decision: 'irrelevant' as never } };
    await host.respondToClientRequest(response);
    response.id = 'changed';
    expect(transport.response(17)).toStrictEqual({ id: 17, result: { answers: {} } });
    expect(host.getSnapshot()).toMatchObject({ answeredClientRequestIds: ['17'], clientRequests: [], busy: true });
    expect(host.getSnapshot().messages.flatMap(m => m.parts)).toContainEqual(expect.objectContaining({
      id: 'ask', output: { answers: {} },
    }));
    expect(events.filter(e => e.type === 'clientRequest.resolved')).toMatchObject([{
      origin: 'action', conversationId: threadId, turnId: 'turn',
      payload: { request, response: { id: '17', payload: { decision: 'irrelevant' } }, reason: 'host' },
    }]);
    await expect(host.respondToClientRequest({ id: '17' })).rejects.toThrow();
  });

  it.each([
    ['allow', 'accept', null],
    ['allow_conversation', 'accept', { persist: 'session' }],
    ['always_allow', 'accept', { persist: 'always' }],
    ['deny', 'decline', null],
    [undefined, 'decline', null],
  ] as const)('maps an MCP decision of %s to its wire result and tool output', async (decision, action, _meta) => {
    const { host, transport } = await connectHost();
    transport.emitServerRequest('mcp', 'mcpServer/elicitation/request', {
      ...form, _meta: { ...form._meta, persist: ['session', 'always'] },
    });
    await host.respondToClientRequest({ id: 'mcp', ...(decision && { payload: { decision } }) });
    expect(transport.response('mcp')).toStrictEqual({ id: 'mcp', result: { action, content: null, _meta } });
    expect(host.getSnapshot().messages.flatMap(m => m.parts)).toContainEqual(expect.objectContaining({
      id: 'approval-mcp', output: { decision: decision ?? 'deny' },
    }));
  });

  it('keeps simultaneous confirmations pending independently and supplies missing tool metadata', async () => {
    const { host, transport, events } = await connectHost();
    transport.emitServerRequest(42, 'mcpServer/elicitation/request', {
      ...form, message: '  ', _meta: { ...form._meta, tool_name: ' ', tool_title: ' Search ',
        connector_name: 42, tool_params: { query: 'docs' }, persist: 'session' },
    });
    transport.emitServerRequest('next', 'mcpServer/elicitation/request', form);
    const [request] = host.getSnapshot().clientRequests;
    expect(request).toStrictEqual({
      id: '42', kind: 'confirm_tool', conversationId: threadId, turnId: null, itemId: 'approval-42',
      payload: { confirmation: {
        argumentsPreview: '{\n  "query": "docs"\n}', integrationId: 'calendar', integrationName: 'calendar',
        summary: 'Allow calendar to run Search?', toolName: 'Search', allowConversation: true,
      } },
    });
    expect(events.find(e => e.type === 'tool.started')).toMatchObject({
      turnId: 'client-request-42', payload: { toolPart: {
        id: 'approval-42', title: 'calendar.Search', input: { query: 'docs' },
        metadata: { requestId: '42', confirmationRequestId: '42', server: 'calendar', tool: 'Search' },
      } },
    });
    await expect(host.respondToClientRequest({ id: '42', payload: { decision: 'invalid' as never } })).rejects.toThrow();
    await host.respondToClientRequest({ id: '42' });
    expect(host.getSnapshot()).toMatchObject({ busy: true, activeTurnId: null, clientRequests: [{ id: 'next' }] });
    transport.emitNotification('serverRequest/resolved', { requestId: 'next', threadId });
    expect(host.getSnapshot()).toMatchObject({ busy: false, clientRequests: [], answeredClientRequestIds: ['42', 'next'] });
    expect(events.filter(e => e.type === 'clientRequest.resolved').at(-1)).toMatchObject({
      origin: 'notification', conversationId: threadId, payload: { request: { id: 'next' }, response: null, reason: 'server' },
    });
  });

  it('activates an explicit turn and attaches a turnless confirmation to its pending MCP tool', async () => {
    const { host, transport, events } = await connectHost();
    transport.emitServerRequest('first', 'mcpServer/elicitation/request', {
      ...form, turnId: 'live', _meta: { codex_approval_kind: 'mcp_tool_call' },
    });
    expect(host.getSnapshot().activeTurnId).toBe('live');
    expect(events.find(e => e.type === 'clientRequest.requested')).toMatchObject({
      conversationId: threadId, turnId: 'live', payload: { request: { payload: {
        confirmation: { toolName: 'tool', summary: 'Allow calendar to run tool?' },
      } } },
    });
    transport.emitNotification('item/started', {
      threadId, turnId: 'live', startedAtMs: 1, item: {
        type: 'mcpToolCall', id: 'existing', server: 'calendar', tool: 'list', status: 'inProgress',
        arguments: {}, appContext: null, pluginId: 'plugin', result: null, error: null, durationMs: null,
        ...mcpEnvironment, mcpAppUi: null, readOnlyHint: null,
      },
    });
    transport.emitServerRequest('again', 'mcpServer/elicitation/request', { ...form, message: ' Confirm this ' });
    expect(host.getSnapshot().clientRequests.at(-1)).toMatchObject({
      itemId: 'existing', payload: { confirmation: { summary: 'Confirm this' } },
    });
    expect(events.filter(e => e.type === 'tool.started').at(-1)).toMatchObject({
      turnId: 'live', payload: { toolPart: { id: 'existing', metadata: { pluginId: 'plugin', requestId: 'again' } } },
    });
  });
});

// Missing tool projections and cross-thread server notices need independently controlled runtimes.
it('keeps requests available without a tool message and clears only the reported idle thread', () => {
  const state = initialHostSnapshot(initialAuthentication());
  const owner = createThreadRuntime(threadId, state);
  const reported = createThreadRuntime('reported', state, { busy: true, turnStartPending: true });
  const runtime = (id: string) => id === threadId ? owner : reported;
  const emitted: string[] = [];
  const requests = new CodexHostClientRequestsController({
    activeConversationId: () => threadId, answerAsyncQuestion: vi.fn(), emitConversationActivity: vi.fn(),
    emitEvent: (_, event) => emitted.push(event.type), hasPendingApproval: () => false,
    markRuntimeTurnActive: vi.fn(), messageContainingTool: () => null,
    patchRuntime: (id, patch) => Object.assign(runtime(id), patch), requireRuntime: runtime,
  });
  const responder = { resolve: vi.fn(), reject: vi.fn(), responded: false };
  requests.handleToolInputRequest({ id: 'ask', method: 'item/tool/requestUserInput', params: ask }, responder);
  requests.handleMcpElicitationRequest({ id: 'mcp', method: 'mcpServer/elicitation/request', params: form }, responder);
  expect(emitted).toEqual(['clientRequest.requested', 'clientRequest.requested']);
  requests.handleServerResolved('ask', 'reported');
  expect(reported.busy).toBe(true);
  reported.turnStartPending = false;
  requests.handleServerResolved('mcp', 'reported');
  expect(owner.answeredClientRequestIds).toEqual(['ask', 'mcp']);
  expect(reported.busy).toBe(false);
});
