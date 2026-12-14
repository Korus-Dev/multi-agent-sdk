import { describe, expect, it } from 'vitest';
import { connectHost, MockCodexAppServer } from './helpers/host-fixture';
import { accountReadDefaults } from './helpers/protocol-defaults';

const threadId = 'thread-existing';

function command(transport: MockCodexAppServer, id: string, conversationId = threadId) {
  transport.emitServerRequest(id, 'item/commandExecution/requestApproval', {
    kind: 'command', threadId: conversationId, turnId: 'turn', itemId: id, startedAtMs: 1,
    command: 'npm test', cwd: '/tmp/project', reason: null, environmentId: null,
    availableDecisions: ['accept', 'decline'],
  });
}

function ask(transport: MockCodexAppServer, threadId: string) {
  transport.emitServerRequest('ask-' + threadId, 'item/tool/requestUserInput', {
    threadId, turnId: 'turn', itemId: 'ask', autoResolutionMs: null, isBlocking: true,
    questions: [{ id: 'q', question: 'Continue?', header: 'Next', isOther: false, isSecret: false, options: null }],
  });
}

describe('Codex approval handling', () => {
  it('keeps an approval pending until its owner supplies an available decision', async () => {
    const { host, transport, events } = await connectHost();
    command(transport, 'run');
    const [approval] = host.getSnapshot().approvals;
    expect(approval).toMatchObject({ id: 'run', conversationId: threadId, allowedScopes: ['once'] });
    expect(host.getSnapshot()).toMatchObject({ activeTurnId: 'turn', busy: true, conversations: [{ status: 'active' }] });
    await expect(host.conversation('other').resolveApproval('run', 'deny')).rejects.toThrow();
    // JS callers can send values outside the TypeScript unions.
    await expect(host.resolveApproval('run', 'later' as never)).rejects.toThrow();
    await expect(host.resolveApproval('run', 'deny', 'forever' as never)).rejects.toThrow();
    await expect(host.resolveApproval('run', 'approve', 'session')).rejects.toThrow('run');
    expect(transport.response('run')).toBeUndefined();

    await host.resolveApproval('run', 'deny', 'session');
    expect(transport.response('run')).toStrictEqual({ id: 'run', result: { decision: 'decline' } });
    expect(host.getSnapshot().approvals).toEqual([]);
    await expect(host.resolveApproval('run', 'deny')).rejects.toThrow();
    expect(events.filter(e => e.type.startsWith('approval.'))).toMatchObject([
      { type: 'approval.requested', origin: 'notification', conversationId: threadId, turnId: 'turn', payload: { approval } },
      { type: 'approval.resolved', origin: 'action', conversationId: threadId, turnId: 'turn',
        payload: { approval, decision: 'deny', scope: 'session', reason: 'host' } },
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'conversation.activityChanged', origin: 'notification' }));
  });

  it('can steer an approved turn before its first assistant message arrives', async () => {
    const { host, transport, events } = await connectHost({ 'turn/steer': () => ({ turnId: 'next' }) });
    command(transport, 'run');
    await host.resolveApproval('run', 'approve');
    const snapshot = await host.steerMessage('Redirect');
    expect(transport.lastRequest('turn/steer')?.params.expectedTurnId).toBe('turn');
    expect(snapshot.activeTurnId).toBe('next');
    expect(snapshot.messages.slice(-2)).toMatchObject([
      { role: 'user', kind: 'steer', turnId: 'next', metadata: { turnId: 'next' } },
      { role: 'assistant', turnId: 'next', status: 'streaming' },
    ]);
    expect(events.filter(e => e.type === 'turn.started')).toMatchObject([{ origin: 'action', turnId: 'next' }]);
  });

  it('withdraws a turnless approval once without replying to the server', async () => {
    const { host, transport, events } = await connectHost({}, { autoSelectFirstConversation: false });
    transport.emitServerRequest('legacy', 'execCommandApproval', {
      conversationId: threadId, callId: 'item', approvalId: null, command: ['test'], cwd: '/tmp', reason: null, parsedCmd: [],
    });
    const [approval] = host.getConversationSnapshot(threadId).approvals;
    expect(host.getSnapshot().approvals).toEqual([]);
    expect(host.getConversationSnapshot(threadId)).toMatchObject({ busy: true, activeTurnId: null });
    for (const requestId of ['legacy', 'unknown']) transport.emitNotification('serverRequest/resolved', { threadId, requestId });
    expect(host.getConversationSnapshot(threadId)).toMatchObject({ busy: false, approvals: [] });
    expect(transport.response('legacy')).toBeUndefined();
    const resolved = events.filter(e => e.type === 'approval.resolved');
    expect(resolved).toMatchObject([{ conversationId: threadId, origin: 'notification',
      payload: { approval, decision: null, scope: null, reason: 'server' } }]);
    expect(resolved[0]).not.toHaveProperty('turnId');
  });

  it('denies only the archived thread’s requests, then clears the remaining account on logout', async () => {
    let signedIn = true;
    const { host, transport, events } = await connectHost({
      'account/read': () => ({ account: signedIn ? { type: 'apiKey' } : null, ...accountReadDefaults }),
      'account/logout': () => { signedIn = false; return {}; },
    });
    for (const id of [threadId, 'background', 'other']) {
      command(transport, id, id);
      ask(transport, id);
    }
    transport.emitServerRequest('legacy', 'execCommandApproval', {
      conversationId: 'background', callId: 'item', approvalId: null, command: ['test'], cwd: '/tmp', reason: null, parsedCmd: [],
    });
    transport.emitNotification('thread/archived', { threadId: 'background' });
    expect(transport.response('background')).toMatchObject({ result: { decision: 'decline' } });
    expect(transport.response('legacy')).toMatchObject({ result: { decision: { denied: expect.anything() } } });
    expect(transport.response('ask-background')).toHaveProperty('error');
    expect(events.filter(e => e.type === 'approval.resolved' || e.type === 'clientRequest.resolved')).toMatchObject([
      { conversationId: 'background', turnId: 'turn', payload: { decision: 'deny', scope: 'once', reason: 'conversation_removed' } },
      { conversationId: 'background', payload: { approval: { id: 'legacy' }, reason: 'conversation_removed' } },
      { conversationId: 'background', payload: { request: { id: 'ask-background' }, response: null, reason: 'conversation_removed' } },
    ]);
    expect(host.getSnapshot()).toMatchObject({ approvals: [{ id: threadId }], clientRequests: [{ id: 'ask-' + threadId }] });
    expect(transport.response('other')).toBeUndefined();
    await host.logout();
    for (const id of [threadId, 'other']) {
      expect(transport.response(id)).toMatchObject({ result: { decision: 'decline' } });
      expect(transport.response('ask-' + id)).toHaveProperty('error');
      expect(host.getConversationSnapshot(id)).toMatchObject({ approvals: [], clientRequests: [] });
    }
  });

  it('drops outstanding requests without answering them when the host closes', async () => {
    const { host, transport } = await connectHost();
    command(transport, 'pending');
    ask(transport, threadId);
    await host.close();
    command(transport, 'late');
    expect(host.getConversationSnapshot(threadId)).toMatchObject({ approvals: [], clientRequests: [] });
    expect(transport.response('pending')).toBeUndefined();
    expect(transport.response('ask-' + threadId)).toBeUndefined();
  });
});
