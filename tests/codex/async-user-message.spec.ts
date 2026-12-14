import { describe, expect, it, onTestFinished } from 'vitest';
import { CodexAppServerClient, type v2 } from '@korus-dev/codex-sdk';
import { createInternalHarness } from '../../src/internal';
import { codexItemToConversationMessage } from '../../src/providers/codex/codex-conversation-history';
import { codexThreadItemToToolPart } from '../../src/providers/codex/codex-tool-part-adapter';
import { MockCodexAppServer, requestsFor, resumeResponse, thread, turn } from './helpers/host-fixture';
import { agentMessageDefaults } from './helpers/protocol-defaults';

// Codex marks an async reply as final_answer even while the same turn keeps running.
type AgentMessage = Extract<v2.ThreadItem, { type: 'agentMessage' }>;
const message = (overrides: Partial<AgentMessage> = {}): AgentMessage => ({
  type: 'agentMessage', id: 'call-1', text: 'The dots are matched features.', phase: 'final_answer', ...agentMessageDefaults, delivery: 'async', questions: null, ...overrides,
});
const deliveredAtMs = 1_797_184_955_353;
const reply = { type: 'text', itemId: 'call-1', text: 'The dots are matched features.', phase: 'partial_answer' };
const timedReply = { ...reply, deliveredAt: '2026-12-13T18:02:35.353Z' };
const command: v2.ThreadItem = {
  type: 'commandExecution', id: 'render', command: 'render', cwd: '/tmp/project', processId: null, source: 'agent',
  status: 'completed', commandActions: [], aggregatedOutput: null, exitCode: 0, durationMs: 500, pluginId: null, scriptPath: null,
};
const closing = message({ id: 'closing', text: 'Rendered the scene.', delivery: null });
const historyTurn = turn('turn-1', 'inProgress', []);
const threadId = 'scene', turnId = 'working';
const thinking: v2.ThreadItem = { type: 'reasoning', id: 'thinking', summary: [], content: [] };

function setup(history?: v2.ThreadItem[]) {
  const transport = new MockCodexAppServer({
    'thread/start': () => resumeResponse(thread(threadId, false)),
    'thread/resume': () => resumeResponse({
      ...thread(threadId, false),
      turns: history ? [{ ...turn(turnId, 'completed', [closing]), itemsView: 'summary' }] : [],
    }),
    'thread/items/list': () => ({
      data: (history ?? []).map(item => ({
        turnId, item, startedAtMs: null, completedAtMs: item.id === 'call-1' ? deliveredAtMs : null,
      })),
      nextCursor: null, backwardsCursor: null,
    }),
    'thread/settings/update': () => ({}),
    'turn/start': () => ({ turn: turn(turnId, 'inProgress', []) }),
  });
  const driver = createInternalHarness('codex', {
    client: { name: 'test' }, codex: { host: { client: new CodexAppServerClient(transport), historyItemsView: 'summary' } },
  });
  onTestFinished(() => driver.close());
  const session = driver.open({ id: 'main', folder: '/tmp/project' });
  const parts = () => driver.readSession(session).messages.filter(m => m.turnId === turnId && m.role === 'assistant').flatMap(m => m.parts);
  const emit = (item: v2.ThreadItem) => transport.emitNotification('item/completed', { threadId, turnId, completedAtMs: deliveredAtMs, item });
  const finish = (status: v2.TurnStatus) => transport.emitNotification('turn/completed', { threadId, turn: turn(turnId, status, []) });
  return { driver, transport, session, parts, emit, finish };
}

describe('Codex mid-turn replies', () => {
  it('projects a single async reply as a partial answer', () => {
    const parts = (item: AgentMessage) => codexItemToConversationMessage('thread-1', historyTurn, item)?.parts;
    expect(parts(message({ completedAtMs: deliveredAtMs }))).toStrictEqual([timedReply]);
    expect(parts(message({ startedAtMs: deliveredAtMs }))).toStrictEqual([reply]);
    expect(parts(message({ completedAtMs: Number.MAX_VALUE }))).toStrictEqual([reply]);
  });

  it('restores replies in order when expanding a summary, including literal plan text', async () => {
    const second = message({ id: 'call-2', text: '<proposed_plan>Draft</proposed_plan>', questions: [], completedAtMs: deliveredAtMs + 61_000 });
    const { driver, session, parts } = setup([message(), command, second, thinking, closing]);
    const ref = driver.restoreRef({ provider: 'codex', data: { provider: 'codex', conversationId: threadId } });
    await driver.resumeConversation(session, { ref, storageState: 'active' });
    expect(parts()).toMatchObject([{ text: closing.text, phase: 'final_answer' }]);
    await driver.loadTurnHistory(session, turnId);
    expect(parts()).toMatchObject([
      timedReply, { type: 'tool', id: 'render' },
      { type: 'text', text: second.text, phase: 'partial_answer', deliveredAt: '2026-12-13T18:03:36.353Z' },
      { type: 'text', text: closing.text, phase: 'final_answer' },
    ]);
  });

  it('keeps a message that carries questions as a question', () => {
    const converted = codexItemToConversationMessage('thread-1', historyTurn, message({ questions: [{ title: 'Ship it?', options: ['Yes', 'No'] }] }));
    expect(converted?.parts.map(part => part.type)).toStrictEqual(['question']);
  });

  it('keeps a live reply visible through subsequent work and turn completion', async () => {
    const { driver, session, transport, parts, emit, finish } = setup();
    await driver.sendPrompt(session, 'Render');
    emit({ type: 'userMessage', id: 'follow-up', clientId: null, content: [{ type: 'text', text: 'What are those dots?', text_elements: [] }] });
    transport.emitNotification('rawResponseItem/completed', { threadId, turnId, item: {
      type: 'function_call', status: 'completed', id: 'fc-1', name: 'send_message_to_user_async',
      call_id: 'call-1', arguments: JSON.stringify({ message: message().text }),
    } });
    emit(message());
    transport.emitNotification('rawResponseItem/completed', { threadId, turnId, item: {
      type: 'function_call_output', id: 'fco-1', call_id: 'call-1', output: '{"accepted":true}',
    } });
    expect(parts()).toStrictEqual([timedReply]);
    emit(command);
    emit(thinking);
    expect(driver.readSession(session).requests).toStrictEqual([]);
    expect(driver.readSession(session).activeTurnId).toBe(turnId);
    expect(parts()).toMatchObject([timedReply, { type: 'tool' }, { type: 'reasoning' }]);
    emit(closing);
    finish('completed');
    expect(parts().filter(p => p.type === 'text')).toStrictEqual([
      timedReply, { type: 'text', itemId: 'closing', text: closing.text, phase: 'final_answer' },
    ]);
  });

  it('adds delivery time on completion, even when the text arrived at item start', async () => {
    const { driver, session, transport, parts, emit } = setup();
    await driver.sendPrompt(session, 'Render');
    transport.emitNotification('item/started', { threadId, turnId, startedAtMs: deliveredAtMs - 500, item: message() });
    expect(parts()).toStrictEqual([reply]);
    emit(message());
    expect(parts()).toStrictEqual([timedReply]);
  });

  it.each([
    ['completed', true], ['interrupted', true], ['interrupted', false], ['completed', false],
  ] as const)('selects the scoped result (status %s, closing answer %s)', async (status, hasAnswer) => {
    const { driver, session, transport, emit, finish } = setup();
    const result = driver.executeScopedPrompt(session, { cwd: '/tmp/project', prompt: 'Render', scope: { id: 'render' } });
    await expect.poll(() => requestsFor(transport, 'turn/start')).toHaveLength(1);
    emit(message({ id: 'progress', delivery: null, phase: 'commentary', text: 'Preparing the scene.' }));
    emit(message());
    emit(command);
    if (hasAnswer) emit(closing);
    finish(status);
    if (status === 'interrupted' && !hasAnswer) await expect(result).rejects.toThrow(/interrupted/);
    else await expect(result).resolves.toMatchObject({ text: hasAnswer ? closing.text : '' });
  });

  it('hides the delivery tool when Codex reports a dynamic call', () => {
    expect(codexThreadItemToToolPart({ type: 'dynamicToolCall', id: 'call-1', namespace: 'functions', tool: 'send_message_to_user_async', arguments: { message: 'Hi' },
      status: 'completed', contentItems: null, success: true, durationMs: null })).toBeNull();
    expect(codexThreadItemToToolPart({ type: 'dynamicToolCall', id: 'call-2', namespace: 'functions', tool: 'another_tool', arguments: {},
      status: 'completed', contentItems: null, success: true, durationMs: null })).not.toBeNull();
  });
});
