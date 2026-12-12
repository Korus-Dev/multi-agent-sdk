import { describe, expect, it, vi } from 'vitest';
import { connectHost, resumeResponse, testGoal, thread, turn } from './helpers/host-fixture';

const threadId = 'thread-existing';
const noSelection = { autoSelectFirstConversation: false };

describe('Codex messages', () => {
  it('rejects blank prompts and actions without a selection before sending a turn', async () => {
    const { host, transport } = await connectHost({
      'thread/start': () => resumeResponse(thread('', false)),
      'thread/settings/update': () => ({}),
    }, noSelection);
    await expect(host.sendMessage('  ')).rejects.toThrow(/empty/);
    await expect(host.steerMessage('Go')).rejects.toThrow(/active conversation/);
    await expect(host.deleteQueuedPrompt('missing')).rejects.toThrow(/active conversation/);
    await expect(host.updateQueuedPrompt('missing', 'New')).rejects.toThrow(/active conversation/);
    await expect(host.steerQueuedPrompt('missing')).rejects.toThrow(/active conversation/);
    expect(transport.requests('thread/start')).toHaveLength(0);
    await expect(host.sendMessage('Go')).rejects.toThrow(/create a conversation/);
    expect(transport.requests('turn/start')).toHaveLength(0);
  });

  it.each(['', 'Build carefully'])('creates a single plan thread for /plan %s', async prompt => {
    const { host, transport } = await connectHost({
      'thread/start': () => resumeResponse(thread('new', false)),
      'thread/settings/update': () => ({}),
      'turn/start': () => ({ turn: turn('plan', 'inProgress', []) }),
    }, noSelection);
    await host.sendMessage(' /plan  ' + prompt + ' ', { serviceTier: 'priority' });
    expect(transport.requests('thread/start')).toHaveLength(1);
    expect(transport.requests('thread/settings/update').filter(r => r.params.collaborationMode?.mode === 'plan')).toHaveLength(1);
    expect(host.getSnapshot()).toMatchObject({ activeConversationId: 'new', planMode: true });
    expect(transport.requests('turn/start').map(r => r.params)).toMatchObject(prompt ? [{
      threadId: 'new', input: [{ type: 'text', text: prompt }], serviceTier: 'priority', collaborationMode: { mode: 'plan' },
    }] : []);
  });

  it('routes thread commands without forwarding command text to the model', async () => {
    const { host, transport } = await connectHost({
      'thread/goal/set': ({ objective }) => ({ goal: testGoal({ objective: objective ?? '' }) }),
      'thread/goal/clear': () => ({ cleared: true }),
      'thread/settings/update': () => ({}),
      'review/start': () => ({ turn: turn('review', 'completed', []), reviewThreadId: threadId }),
      'turn/start': () => ({ turn: turn('plan', 'inProgress', []) }),
    });
    const chat = host.conversation(threadId);
    await expect(chat.sendMessage(' ')).rejects.toThrow(/empty/);
    await expect(chat.sendMessage('/goal resume')).rejects.toThrow(/not supported/);
    await chat.sendMessage('/goal Ship');
    expect(host.getSnapshot().goal?.objective).toBe('Ship');
    for (const command of ['/goal', '/goal edit', '/goal clear', '/plan']) await chat.sendMessage(command);
    expect(host.getSnapshot()).toMatchObject({ goal: null, planMode: true });
    await chat.sendMessage('/review focus on races');
    expect(transport.lastRequest('review/start')?.params.target).toStrictEqual({ type: 'custom', instructions: 'focus on races' });
    await chat.sendMessage(' /plan  Investigate ');
    expect(transport.requests('turn/start').map(r => r.params)).toMatchObject([
      { input: [{ text: 'Investigate' }], collaborationMode: { mode: 'plan' } },
    ]);
  });

  it('sends enabled skills, attachments and schema and segments a steer on the same turn', async () => {
    const skill = { name: 'review', path: '/tmp/review/SKILL.md' };
    const { host, transport, events } = await connectHost({
      'skills/list': () => ({ data: [{ cwd: '/tmp/project', errors: [], skills: [
        { ...skill, pluginId: null, description: 'Review', scope: 'repo', enabled: true },
      ] }] }),
      'turn/start': () => ({ turn: turn('live', 'inProgress', []) }),
      'turn/steer': () => ({ turnId: 'live' }),
    });
    await expect(host.sendMessage('Use it', { skills: [{ ...skill, path: '/wrong' }] })).rejects.toThrow(/review/);
    const attachment = { type: 'file' as const, name: 'Notes', path: '/tmp/notes.md' };
    await host.sendMessage('Review', { skills: [skill], attachments: [attachment], outputSchema: { type: 'object' } });
    const user = host.getSnapshot().messages.at(-2)!;
    expect(user).toMatchObject({
      role: 'user', turnId: 'live', metadata: { conversationId: threadId, turnId: 'live', attachments: [attachment] },
      parts: [{ type: 'text', text: 'Review' }, { type: 'attachment', attachment: { kind: 'file', path: attachment.path } }],
    });
    expect(transport.requests('turn/start').map(r => r.params)).toMatchObject([{
      threadId, clientUserMessageId: user.id, outputSchema: { type: 'object' },
      input: [
        { type: 'text', text: 'Review', text_elements: [] },
        { type: 'text', text: '<attached_file>\n{"name":"Notes","path":"/tmp/notes.md"}\n</attached_file>', text_elements: [] },
        { type: 'skill', ...skill },
      ],
    }]);
    transport.emitNotification('item/agentMessage/delta', { threadId, turnId: 'live', itemId: 'answer', delta: 'Before' });
    await host.steerMessage(' Redirect ', { skills: [skill] });
    expect(transport.lastRequest('turn/steer')?.params).toMatchObject({
      threadId, expectedTurnId: 'live', input: [{ text: 'Redirect' }, { type: 'skill', ...skill }],
    });
    expect(host.getSnapshot().messages.slice(-3)).toMatchObject([
      { role: 'assistant', status: 'complete' }, { kind: 'steer', turnId: 'live' }, { role: 'assistant', status: 'streaming' },
    ]);
    expect(events.filter(e => e.type === 'turn.started')).toMatchObject([{
      origin: 'action', turnId: 'live', payload: { startedAt: '2023-11-14T22:13:20.000Z' },
    }]);
  });

  it('reconciles an early turn notification with the plain prompt that started it', async () => {
    const { host, transport, events } = await connectHost({
      'turn/start': ({ threadId }) => {
        const started = turn('live', 'inProgress', []);
        transport.emitNotification('turn/started', { threadId, turn: started });
        return { turn: started };
      },
    });
    await host.sendMessage('Begin');
    expect(host.getConversationSnapshot(threadId).turnIds).toEqual(['turn-history', 'live']);
    expect(events.filter(e => e.type === 'turn.started')).toHaveLength(1);
    expect(transport.lastRequest('turn/start')?.params).not.toHaveProperty('outputSchema');
    expect(host.getSnapshot().messages.find(m => m.turnId === 'live' && m.role === 'user')?.metadata)
      .toStrictEqual({ conversationId: threadId, turnId: 'live' });
  });

  it('restores the head of a failed queue and retries the edited prompt with its original options', async () => {
    let fail = true;
    const { host, transport, events } = await connectHost({
      'turn/start': () => {
        if (fail) throw new Error('offline');
        return { turn: turn('done', 'completed', []) };
      },
    });
    transport.emitNotification('turn/started', { threadId, turn: turn('live', 'inProgress', []) });
    const [first] = (await host.sendMessage('First', { planMode: true })).queuedPrompts;
    await host.sendMessage('Second');
    await expect(host.updateQueuedPrompt('missing', 'Edit')).rejects.toThrow(/missing/);
    await expect(host.steerQueuedPrompt('missing')).rejects.toThrow(/missing/);
    await host.updateQueuedPrompt(first!.id, ' Edited ');
    const queue = host.getSnapshot().queuedPrompts;
    expect(queue).toStrictEqual([
      { id: first!.id, text: 'Edited', options: { planMode: true } }, { id: expect.any(String), text: 'Second' },
    ]);
    const changed = events.filter(e => e.type === 'conversation.queueChanged');
    expect(changed.map(e => e.payload.queuedPrompts.map(p => p.text))).toEqual([['First'], ['First', 'Second'], ['Edited', 'Second']]);
    changed.at(-1)!.payload.queuedPrompts[0]!.text = 'Changed by listener';
    expect(host.getSnapshot().queuedPrompts).toStrictEqual(queue);
    transport.emitNotification('turn/completed', { threadId, turn: turn('live', 'completed', []) });
    await vi.waitFor(() => expect(host.getSnapshot()).toMatchObject({ busy: false, error: 'offline', queuedPrompts: queue }));
    expect(host.getSnapshot().messages.at(-1)).toMatchObject({ role: 'user', parts: [{ text: 'Edited' }] });

    fail = false;
    await host.steerQueuedPrompt(first!.id);
    expect(transport.requests('turn/start').map(r => r.params)).toMatchObject([
      { input: [{ text: 'Edited' }], collaborationMode: { mode: 'plan' } },
      { input: [{ text: 'Edited' }], collaborationMode: { mode: 'plan' } },
    ]);
    expect(host.getSnapshot()).toMatchObject({ busy: false, error: null, activeTurnId: null, queuedPrompts: [queue[1]] });
    expect(host.getSnapshot().messages.at(-1)).toMatchObject({ role: 'user', turnId: 'done' });
    expect(events.filter(e => e.type === 'turn.started').map(e => e.turnId)).not.toContain('done');
  });
});
