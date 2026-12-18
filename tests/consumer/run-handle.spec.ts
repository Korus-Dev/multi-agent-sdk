import { describe, expect, it } from 'vitest';
import { createScriptedHarness } from '../../src/testing';
import { emptyCursorSnapshot } from '../../src/conversations/cursor-conversation-replica';
import type { Run, RunEvent } from '../../src';
import { codexSnapshot } from '../support/codex-snapshot';

// A run follows one prompt to the end of its turn, from the neutral events every harness reports.
const at = '2026-11-11T10:00:00.000Z';
function cursor() {
  const { harness, script } = createScriptedHarness('cursor');
  const session = harness.open({ id: 'agent', folder: '/work' });
  let revision = 1;
  script.emit({ type: 'cursor.conversationSnapshotChanged', agentId: 'agent', provider: 'cursor', payload: { revision, snapshot: emptyCursorSnapshot('agent', 'session') } } as never);
  const frame = (event: Record<string, unknown>) => script.emit({ type: 'cursor.conversationEventReceived', agentId: 'agent', provider: 'cursor',
    payload: { revision: ++revision, event: { agentId: 'agent', sessionId: 'session', occurredAt: at, ...event } } } as never);
  return {
    harness, script, session,
    started: (turnId: string) => frame({ type: 'turn.started', turnId, payload: {} }),
    said: (turnId: string, id: string, text: string) => frame({ type: 'message.upsert', turnId,
      payload: { message: { id, agentId: 'agent', role: 'assistant', status: 'complete', turnId, createdAt: at, parts: [{ type: 'text', text }] } } }),
    completed: (turnId: string, status = 'completed', extra: Record<string, unknown> = {}) => frame({ type: 'turn.completed', turnId, payload: { turn: { id: turnId, status }, ...extra } }),
  };
}
/** Codex reports turns it retries; the other fixture's provider never does. */
function codex() {
  const { harness, script } = createScriptedHarness('codex');
  const session = harness.open({ id: 'agent', folder: '/work' });
  let revision = 1;
  script.emit({ type: 'codex.conversationSnapshotChanged', agentId: 'agent', provider: 'codex', threadId: 'conversation-1', payload: { revision, snapshot: codexSnapshot() } } as never);
  const frame = (turnId: string, type: string, payload: Record<string, unknown>) => script.emit({ type: 'codex.conversationEventReceived', agentId: 'agent', provider: 'codex', threadId: 'conversation-1',
    payload: { revision: ++revision, event: { seq: revision, occurredAt: at, origin: 'notification', conversationId: 'conversation-1', turnId, type, payload } } } as never);
  return {
    harness, session,
    started: (turnId: string) => frame(turnId, 'turn.started', { startedAt: at }),
    completed: (turnId: string, status = 'completed', willRetry = false) => frame(turnId, 'turn.completed', { status, error: null, willRetry, startedAt: null, completedAt: null, durationMs: null }),
  };
}
async function drain(run: Run): Promise<RunEvent[]> {
  const seen: RunEvent[] = [];
  for await (const event of run.events) seen.push(event);
  return seen;
}
const turnEvents = (events: RunEvent[]) => events.filter(event => event.type.startsWith('turn.')).map(event => [event.type, 'turnId' in event ? event.turnId : undefined]);
const deferred = <T>() => { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

describe('run', () => {
  it('yields its turn and ends with it, reporting how it ended and what the agent said', async () => {
    const { harness, session, started, said, completed } = cursor();
    const run = harness.run(session, 'Hello?');
    const reading = drain(run);
    expect(await run.admission).toMatchObject({ turnId: 'turn-1' });
    started('turn-1'); said('turn-1', 'm1', 'Hi there.'); completed('turn-1');
    said('turn-1', 'm2', 'too late');
    const events = await reading;
    expect(turnEvents(events)).toEqual([['turn.started', 'turn-1'], ['turn.output', 'turn-1'], ['turn.completed', 'turn-1']]);
    expect(events.at(-1)?.type).toBe('turn.completed');
    const result = await run.result;
    expect(result).toMatchObject({ session, turnId: 'turn-1', status: 'completed', error: null });
    expect(result.messages.map(message => message.id)).toEqual(['m1']);
  });

  it('reports the turn finished only once the session state shows it, and reports its output once', async () => {
    const { harness, session, started, said, completed } = cursor();
    const seen: { busy: boolean; status: string | undefined }[] = [];
    harness.onEvent(event => {
      if (event.type === 'turn.completed') { const state = harness.readSession(session); seen.push({ busy: state.busy, status: state.turns.find(turn => turn.id === event.turnId)?.status }); }
    });
    const run = harness.run(session, 'Hello?');
    const reading = drain(run);
    await run.admission;
    started('turn-1'); said('turn-1', 'm1', 'Hi'); said('turn-1', 'm1', 'Hi there.'); completed('turn-1');
    const events = await reading;
    expect(seen).toEqual([{ busy: false, status: 'completed' }]);
    expect(events.filter(event => event.type === 'turn.output')).toHaveLength(1);
    // The closing state arrives before the end of the turn; full states are left to readSession.
    expect(events.at(-2)?.type).toBe('session.patch');
    expect(events.map(event => event.type as string)).not.toContain('session.changed');
  });

  it('ignores the end of another turn and waits out a turn the provider retries', async () => {
    const { harness, session, started, completed } = codex();
    const run = harness.run(session, 'Again');
    const reading = drain(run);
    await run.admission;
    completed('turn-0');
    started('turn-1'); completed('turn-1', 'failed', true); completed('turn-1', 'failed');
    expect(turnEvents(await reading)).toEqual([['turn.started', 'turn-1'], ['turn.completed', 'turn-1'], ['turn.completed', 'turn-1']]);
    expect(await run.result).toMatchObject({ turnId: 'turn-1', status: 'failed' });
  });

  it('keeps what happened before admission, and finds its turn when admission names none', async () => {
    const { harness, script, session, started, completed } = cursor();
    const admission = deferred<unknown>();
    script.on('sendPrompt', () => admission.promise);
    const run = harness.run(session, 'Go');
    const reading = drain(run);
    started('turn-7');
    admission.resolve({ providerSession: { kind: 'cursor', conversationId: 'session', folder: '/work' } });
    await run.admission;
    completed('turn-7');
    expect(turnEvents(await reading)).toEqual([['turn.started', 'turn-7'], ['turn.completed', 'turn-7']]);
    expect(await run.result).toMatchObject({ turnId: 'turn-7', status: 'completed' });
  });

  it('rejects its events and result when the prompt is not admitted', async () => {
    const { harness, script, session } = cursor();
    script.on('sendPrompt', () => Promise.reject(new Error('Busy.')));
    const run = harness.run(session, 'Go');
    await expect(run.admission).rejects.toThrow('Busy.');
    await expect(drain(run)).rejects.toThrow('Busy.');
    await expect(run.result).rejects.toThrow('Busy.');
  });

  it('rejects when the session is released or the harness closes before the turn ends', async () => {
    const first = cursor();
    const released = first.harness.run(first.session, 'Go');
    await released.admission;
    await first.harness.release(first.session);
    await expect(released.result).rejects.toThrow('released');
    const second = cursor();
    const closed = second.harness.run(second.session, 'Go');
    await closed.admission;
    await second.harness.close();
    await expect(closed.result).rejects.toThrow('closed');
  });

  it('keeps no events once a run nobody reads has settled', async () => {
    const { harness, session, started, said, completed } = cursor();
    const run = harness.run(session, 'Go');
    await run.admission;
    started('turn-1'); said('turn-1', 'm1', 'Hi'); completed('turn-1');
    await run.result;
    expect(await drain(run)).toEqual([]);
  });

  it('still settles its result when the consumer stops reading its events', async () => {
    const { harness, session, started, completed } = cursor();
    const run = harness.run(session, 'Go');
    await run.admission;
    started('turn-1');
    for await (const event of run.events) if (event.type === 'turn.started') break;
    completed('turn-1');
    expect(await run.result).toMatchObject({ status: 'completed' });
  });

  it('steers and interrupts its own turn', async () => {
    const { harness, script, session, started } = cursor();
    const run = harness.run(session, 'Go');
    await run.admission;
    started('turn-1');
    await run.steer('Also check the tests.');
    await run.interrupt();
    expect(script.calls('steerPrompt')[0]?.args[1]).toBe('Also check the tests.');
    expect(script.calls('interrupt')[0]?.args[1]).toBe('turn-1');
  });

  it('gives each queued run its own turn, in the order the prompts were sent', async () => {
    const { harness, script, session, started, completed } = cursor();
    started('turn-a');
    // Both prompts wait behind the running turn, so neither admission names a turn.
    script.on('sendPrompt', async () => ({ providerSession: { kind: 'cursor', conversationId: 'session', folder: '/work' } }));
    const second = harness.run(session, 'B'), third = harness.run(session, 'C');
    await Promise.all([second.admission, third.admission]);
    completed('turn-a'); started('turn-b'); completed('turn-b');
    expect((await second.result).turnId).toBe('turn-b');
    await expect(Promise.race([third.result, Promise.resolve('waiting')])).resolves.toBe('waiting');
    await expect(third.interrupt()).rejects.toThrow('This run\'s turn has not started.');
    started('turn-c'); completed('turn-c');
    expect((await third.result).turnId).toBe('turn-c');
  });

  it('leaves a turn to the prompt that was sent before the run, however that prompt was sent', async () => {
    const { harness, script, session, started, completed } = cursor();
    started('turn-a');
    script.on('sendPrompt', async () => ({ providerSession: { kind: 'cursor', conversationId: 'session', folder: '/work' } }));
    // B is sent without a run and waits behind the running turn; C's run waits behind B.
    await harness.sendPrompt(session, 'B');
    const third = harness.run(session, 'C');
    await third.admission;
    completed('turn-a'); started('turn-b'); completed('turn-b');
    await expect(Promise.race([third.result, Promise.resolve('waiting')])).resolves.toBe('waiting');
    await expect(third.interrupt()).rejects.toThrow('This run\'s turn has not started.');
    started('turn-c'); completed('turn-c');
    expect((await third.result).turnId).toBe('turn-c');
  });

  it('controls nothing once it has ended, and never a turn that is not its own', async () => {
    const { harness, script, session, started, completed } = cursor();
    const run = harness.run(session, 'Go');
    await run.admission;
    started('turn-1'); completed('turn-1');
    await run.result;
    started('turn-2');
    await expect(run.steer('late instruction')).rejects.toThrow('This run has ended.');
    await expect(run.interrupt()).rejects.toThrow('This run has ended.');
    // A run still waiting for its turn leaves the one in progress alone.
    script.on('sendPrompt', async () => ({ providerSession: { kind: 'cursor', conversationId: 'session', folder: '/work' } }));
    const waiting = harness.run(session, 'Next');
    await waiting.admission;
    await expect(waiting.steer('not mine')).rejects.toThrow('This run\'s turn has not started.');
    await expect(waiting.interrupt()).rejects.toThrow('This run\'s turn has not started.');
    expect(script.calls('steerPrompt')).toHaveLength(0);
    expect(script.calls('interrupt')).toHaveLength(0);
  });

  // Some harnesses steer by interrupting the turn and sending the instruction as a new one. The work the run follows
  // goes on in the replacement turn, so the run ends with that turn, and with the error when the replacement is refused.
  describe('when a steer replaces its turn', () => {
    const steering = () => {
      const fixture = cursor();
      const next = deferred<{ providerSession: unknown; turnId: string }>();
      fixture.script.on('steerPrompt', () => next.promise);
      const state = () => fixture.harness.getSessionData(fixture.session).data;
      return { ...fixture, next, replace: (turnId: string) => next.resolve({ providerSession: state(), turnId }) };
    };
    // The native steer is under way once its call was made; the interrupted turn's end comes after.
    const underway = () => new Promise<void>(resolve => setTimeout(resolve, 0));
    const settled = (run: Run) => { let done = false; void run.result.then(() => { done = true; }, () => { done = true; }); return () => done; };

    it('settles when a steer names the same turn that just stopped', async () => {
      const { harness, session, started, completed, replace } = steering();
      const run = harness.run(session, 'Review this');
      await run.admission;
      started('turn-1');
      const steered = run.steer('Focus on the tests.');
      await underway();
      completed('turn-1', 'interrupted');
      replace('turn-1');
      await steered;
      const ended = settled(run);
      await underway();
      expect(ended()).toBe(true);
      expect(await run.result).toMatchObject({ turnId: 'turn-1', status: 'interrupted' });
    });

    it('ends with the replacement turn, not the interrupted one', async () => {
      const { harness, session, started, said, completed, replace } = steering();
      const run = harness.run(session, 'Review this');
      const reading = drain(run);
      await run.admission;
      started('turn-1');
      const steered = run.steer('Focus on the tests.');
      await underway();
      completed('turn-1', 'interrupted');
      const ended = settled(run);
      await Promise.resolve();
      expect(ended()).toBe(false);
      replace('turn-2');
      await steered;
      started('turn-2'); said('turn-2', 'm2', 'Reviewed.'); completed('turn-2');
      const result = await run.result;
      expect(result).toMatchObject({ session, turnId: 'turn-2', status: 'completed', error: null });
      expect(result.messages.map(message => message.id)).toEqual(['m2']);
      expect(turnEvents(await reading).at(-1)).toEqual(['turn.completed', 'turn-2']);
    });

    it('follows a steer sent on the session, not only one sent through the run', async () => {
      const { harness, session, started, completed, replace } = steering();
      const run = harness.run(session, 'Review this');
      await run.admission;
      started('turn-1');
      const steered = harness.steerPrompt(session, 'Focus on the tests.');
      await underway();
      completed('turn-1', 'interrupted');
      replace('turn-2');
      await steered;
      started('turn-2'); completed('turn-2');
      expect(await run.result).toMatchObject({ turnId: 'turn-2', status: 'completed' });
    });

    it('rejects with the error when the replacement is refused', async () => {
      const { harness, session, started, completed, next } = steering();
      const run = harness.run(session, 'Review this');
      await run.admission;
      started('turn-1');
      const steered = run.steer('Use another model.');
      await underway();
      completed('turn-1', 'interrupted');
      next.reject(new Error('Unknown model'));
      await expect(steered).rejects.toThrow('Unknown model');
      await expect(run.result).rejects.toThrow('Unknown model');
    });

    it('ends an interrupted turn as interrupted when nothing replaces it', async () => {
      const { harness, session, started, completed } = steering();
      const run = harness.run(session, 'Review this');
      await run.admission;
      started('turn-1');
      completed('turn-1', 'interrupted');
      expect(await run.result).toMatchObject({ turnId: 'turn-1', status: 'interrupted' });
    });
  });
});
