import { describe, expect, it, onTestFinished } from 'vitest';
import type { v2 } from '@korus-dev/codex-sdk';
import { codexItemToConversationMessage } from '../../src/providers/codex/codex-conversation-history';
import { rawResponseItemToEvent } from '../../src/providers/codex/codex-raw-response-item-adapter';
import { codexThreadItemToToolPart } from '../../src/providers/codex/codex-tool-part-adapter';
import { createHarness, turn as hostTurn } from './helpers/host-fixture';

// `send_message_to_user_async` lets Codex tell the person something while its turn goes on. It reaches the app as an async
// agent message with no questions: it is what the agent says, shown in order with the rest of the turn, and nothing to answer.
const message = (overrides: Partial<Extract<v2.ThreadItem, { type: 'agentMessage' }>> = {}): Extract<v2.ThreadItem, { type: 'agentMessage' }> => ({
  type: 'agentMessage', id: 'call-1', text: 'Halfway through: the tests pass, now checking the docs.', phase: null, memoryCitation: null,
  delivery: 'async', questions: null, ...overrides,
} as Extract<v2.ThreadItem, { type: 'agentMessage' }>);
const historyTurn = { id: 'turn-1', status: 'inProgress', items: [], error: null, startedAt: null, completedAt: null, durationMs: null } as unknown as v2.Turn;

describe('Codex message sent to the person while the turn goes on', () => {
  it('is the agent\'s text in the conversation, not a question', () => {
    const converted = codexItemToConversationMessage('thread-1', historyTurn, message());
    expect(converted?.parts).toStrictEqual([{ type: 'text', text: 'Halfway through: the tests pass, now checking the docs.', itemId: 'call-1' }]);
  });

  it('keeps a message that carries questions as a question', () => {
    const converted = codexItemToConversationMessage('thread-1', historyTurn, message({ questions: [{ title: 'Ship it?', options: ['Yes', 'No'] }] }));
    expect(converted?.parts.map(part => part.type)).toStrictEqual(['question']);
  });

  it('keeps an empty list of questions as a message', () => {
    expect(codexItemToConversationMessage('thread-1', historyTurn, message({ questions: [] }))?.parts.map(part => part.type)).toStrictEqual(['text']);
  });
});

describe('Codex message sent to the person during a running turn', () => {
  it('appears as text in the running turn and asks nothing', async () => {
    const { host, transport } = createHarness('turn/start');
    onTestFinished(() => host.close());
    await host.connect();
    transport.emitNotification('turn/started', { threadId: 'thread-existing', turn: hostTurn('working', 'inProgress', []) });
    transport.emitNotification('item/completed', { threadId: 'thread-existing', turnId: 'working', completedAtMs: 1_700_000_002_000, item: message() });
    expect(host.getSnapshot().clientRequests).toStrictEqual([]);
    const parts = host.getSnapshot().messages.flatMap(candidate => candidate.parts);
    expect(parts).toContainEqual({ type: 'text', text: 'Halfway through: the tests pass, now checking the docs.', itemId: 'call-1' });
    expect(parts.some(part => part.type === 'question')).toBe(false);
  });

  it('is not also a tool call: the call that carried it and its acknowledgement show nothing', async () => {
    const { host, transport } = createHarness('turn/start');
    onTestFinished(() => host.close());
    await host.connect();
    transport.emitNotification('turn/started', { threadId: 'thread-existing', turn: hostTurn('working', 'inProgress', []) });
    transport.emitNotification('rawResponseItem/completed', { threadId: 'thread-existing', turnId: 'working', item: {
      type: 'function_call', status: 'completed', id: 'fc-1', name: 'send_message_to_user_async', call_id: 'call-1', arguments: JSON.stringify({ message: 'Halfway through.' }) } });
    transport.emitNotification('item/completed', { threadId: 'thread-existing', turnId: 'working', completedAtMs: 1_700_000_002_000, item: message() });
    transport.emitNotification('rawResponseItem/completed', { threadId: 'thread-existing', turnId: 'working', item: {
      type: 'function_call_output', id: 'fco-1', call_id: 'call-1', output: '{"accepted":true}' } });
    const parts = host.getSnapshot().messages.flatMap(candidate => candidate.parts);
    expect(parts.filter(part => part.type === 'tool')).toStrictEqual([]);
    expect(parts).toContainEqual(expect.objectContaining({ type: 'text', itemId: 'call-1' }));
  });

  it('is no tool row when the call is reported as an item either', () => {
    expect(rawResponseItemToEvent({ type: 'function_call', status: 'completed', id: 'fc-1', name: 'send_message_to_user_async', call_id: 'call-1', arguments: '{"message":"Hi"}' } as never)).toBeNull();
    expect(codexThreadItemToToolPart({ type: 'dynamicToolCall', id: 'call-1', namespace: 'functions', tool: 'send_message_to_user_async', arguments: { message: 'Hi' },
      status: 'completed', contentItems: null, success: true, durationMs: null })).toBeNull();
    expect(codexThreadItemToToolPart({ type: 'dynamicToolCall', id: 'call-2', namespace: 'functions', tool: 'another_tool', arguments: {},
      status: 'completed', contentItems: null, success: true, durationMs: null })).not.toBeNull();
  });
});
