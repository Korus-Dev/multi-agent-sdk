import { expect, it, onTestFinished } from 'vitest';
import { createScriptedHarness } from '../../src/testing';
import { emptyCursorSnapshot } from '../../src/conversations/cursor-conversation-replica';

it('reports activity once per native revision, including while recovering from a gap', () => {
  const { harness, script } = createScriptedHarness('cursor');
  onTestFinished(() => harness.close());
  const session = harness.open({ id: 'tax', folder: '/ledger' });
  const activity: string[] = [];
  harness.onEvent(({ type }) => {
    if (type === 'recovery.required' || type.startsWith('turn.')) activity.push(type);
  });
  const base = { provider: 'cursor' as const, agentId: 'tax' };
  const scope = { agentId: 'tax', sessionId: 'native-session', turnId: 't', occurredAt: new Date().toISOString() };
  const snapshot = (revision: number) => script.emit({
    ...base, type: 'cursor.conversationSnapshotChanged',
    payload: { revision, snapshot: emptyCursorSnapshot(scope.agentId, scope.sessionId) },
  });
  const started = (revision: number) => script.emit({
    ...base, type: 'cursor.conversationEventReceived',
    payload: { revision, event: { ...scope, type: 'turn.started', payload: { turn: { id: 't' } } } },
  });
  const completed = () => script.emit({
    ...base, type: 'cursor.conversationEventReceived',
    payload: { revision: 6, event: { ...scope, type: 'turn.completed', payload: { turn: { id: 't', status: 'completed' } } } },
  });

  snapshot(1);
  started(3); // Missing revision 2. Activity continues while the transcript waits for a fresh snapshot.
  started(3);
  expect(harness.readSession(session).busy).toBe(false);
  snapshot(4);
  started(5);
  started(5);
  expect(harness.readSession(session)).toMatchObject({ busy: true, turns: [{ id: 't' }] });
  completed();
  completed();
  started(5);
  expect(harness.readSession(session)).toMatchObject({ busy: false, turns: [{ id: 't', status: 'completed' }] });
  expect(activity).toEqual(['recovery.required', 'turn.started', 'turn.started', 'turn.completed']);
});
