import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createHarness, type HarnessEvent } from '../../../src';
import { writeAntigravityRuntimeFixture } from './session-fixture';

async function open() {
  const root = await mkdtemp(path.join(tmpdir(), 'antigravity-steer-'));
  await writeAntigravityRuntimeFixture(root);
  const harness = createHarness('antigravity', {
    client: { name: 'steering' }, home: path.join(root, 'home'), antigravity: { command: path.join(root, 'runtime') },
    formatPrompt: text => text === 'revise' ? 'steer:formatted' : text,
  });
  const session = harness.open({ id: 'agent', folder: root });
  const state = () => harness.readSession(session);
  const close = async () => { await harness.close(); await rm(root, { recursive: true, force: true }); };
  return { harness, session, root, state, close };
}

it('steers one running turn twice, then sends a normal follow-up on a new turn', async () => {
  const { harness, session, state, root, close } = await open();
  try {
    const events: HarnessEvent[] = [];
    harness.onEvent(event => events.push(event));
    const run = harness.run(session, 'hold-open');
    const { turnId } = await run.admission;
    await vi.waitFor(() => expect(state().messages.at(-1)?.role).toBe('assistant'));
    expect(harness.getCapabilities(session).steerPrompt).toBe(true);
    await expect(harness.sendPrompt(session, 'ordinary')).rejects.toThrow(/Queue/);
    const file = path.join(root, 'note.txt');
    await writeFile(file, 'file contents');
    const content = [{ type: 'text' as const, text: 'revise' }];
    const first = await harness.steerPrompt(session, 'revise', { content, attachments: [{ type: 'file', path: file }] });
    expect(JSON.parse(await readFile(path.join(root, 'fixture-prompt.json'), 'utf8'))).toMatchObject([
      { type: 'text', text: 'steer:formatted' }, { type: 'resource', resource: { text: 'file contents' } },
    ]);
    expect(first.turnId).toBe(turnId);
    expect(state().activeTurnId).toBe(turnId);
    expect(state().messages.at(-1)).toMatchObject({ id: first.messageId, kind: 'steer', role: 'user', turnId, metadata: { promptContent: content },
      parts: [{ type: 'text', text: 'revise' }, { type: 'attachment', attachment: { path: file } }] });
    expect(await run.steer('steer:finish')).toMatchObject({ turnId });
    const result = await run.result;
    expect(result).toMatchObject({ status: 'completed', turnId });
    expect(result.messages.map(message => message.parts[0])).toEqual(['hold-open', 'Working.', 'revise', 'steer:finish', 'After steering.'].map(text => ({ type: 'text', text })));
    expect(events.filter(event => event.type === 'turn.started' || event.type === 'turn.completed').map(event => event.type)).toEqual(['turn.started', 'turn.completed']);
    const follow = await harness.run(session, 'ordinary').result;
    expect(follow.turnId).not.toBe(turnId);
    const saved = harness.getSessionData(session);
    await harness.release(session);
    const restored = harness.restoreSession({ id: 'agent', folder: root }, saved);
    await harness.loadConversation(restored);
    const history = harness.readSession(restored);
    expect(history.turns).toHaveLength(2);
    const steers = history.messages.filter(message => message.kind === 'steer');
    expect(steers.map(message => message.turnId)).toEqual([history.turns[0]!.id, history.turns[0]!.id]);
    expect(steers[0]?.parts).toEqual(result.messages[2]?.parts);
  } finally { await close(); }
});

it('keeps streaming and answering permissions when the older ACP prompt returns first', async () => {
  const { harness, session, state, close } = await open();
  try {
    const events: HarnessEvent[] = [];
    harness.onEvent(event => events.push(event));
    const run = harness.run(session, 'hold-open');
    const { turnId } = await run.admission;
    await vi.waitFor(() => expect(state().messages.at(-1)?.role).toBe('assistant'));
    await expect(run.steer('steer:handoff')).resolves.toMatchObject({ turnId });
    expect(state().activeTurnId).toBe(turnId);
    await vi.waitFor(() => expect(state().requests).toHaveLength(1));
    expect(state().messages.at(-1)?.parts).toContainEqual({ type: 'text', text: 'Still streaming.' });
    expect(events.some(event => event.type === 'turn.completed')).toBe(false);
    await expect(harness.sendPrompt(session, 'ordinary')).rejects.toThrow(/Queue/);
    await harness.respondToRequest(session, { id: state().requests[0]!.id, outcome: { kind: 'decision', decision: 'allow' } });
    const result = await run.result;
    expect(result).toMatchObject({ status: 'completed', turnId });
    expect(result.messages.at(-1)?.parts).toContainEqual({ type: 'text', text: 'Still streaming.En français.' });
    expect(events.filter(event => event.type === 'turn.completed')).toHaveLength(1);
    await vi.waitFor(() => expect(events.filter(event => event.type === 'usage.observed').map(event => event.observation)).toMatchObject([
      { turnId, phase: 'started' }, { turnId, phase: 'completed', tokens: { input: 40, output: 7, total: 47 } },
    ]));
  } finally { await close(); }
});

it.each(['stop', 'failure'])('follows successive prompt handoffs until %s', async outcome => {
  const { harness, session, state, close } = await open();
  try {
    const run = harness.run(session, 'wait');
    const { turnId } = await run.admission;
    await expect(run.steer('steer:hold')).resolves.toMatchObject({ turnId });
    await expect(run.steer(outcome === 'stop' ? 'steer:hold' : 'steer:failure')).resolves.toMatchObject({ turnId });
    if (outcome === 'stop') await run.interrupt();
    await expect(run.result).resolves.toMatchObject({ turnId, status: outcome === 'stop' ? 'interrupted' : 'failed' });
    expect(state().turns).toHaveLength(1);
    expect(state().busy).toBe(false);
  } finally { await close(); }
});

it('keeps a rejected steer separate from the original turn and still interrupts it', async () => {
  const { harness, session, state, close } = await open();
  try {
    const run = harness.run(session, 'wait');
    const { turnId } = await run.admission;
    await expect(run.steer('  ')).rejects.toThrow(/empty message/);
    await expect(run.steer('steer:reject')).rejects.toThrow(/ACP request failed/);
    expect(state().activeTurnId).toBe(turnId);
    expect(state().messages.at(-1)).toMatchObject({ kind: 'steer', status: 'error' });
    const accepted = await run.steer('steer:continue');
    expect(accepted.turnId).toBe(turnId);
    await run.interrupt();
    expect(await run.result).toMatchObject({ status: 'interrupted', turnId });
    await expect(harness.steerPrompt(session, 'too late')).rejects.toThrow(/active turn/);
    expect(state().turns).toHaveLength(1);
  } finally { await close(); }
});

it('keeps rapid steers in order and refuses one that missed its turn', async () => {
  const { harness, session, state, close } = await open();
  try {
    const run = harness.run(session, 'wait');
    const { turnId } = await run.admission;
    const results = await Promise.allSettled(['steer:first', 'steer:finish', 'steer:late'].map(text => harness.steerPrompt(session, text)));
    expect(results).toMatchObject([
      { status: 'fulfilled', value: { turnId } }, { status: 'fulfilled', value: { turnId } },
      { status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('turn changed') }) },
    ]);
    expect((await run.result).status).toBe('completed');
    expect(state().messages.filter(message => message.kind === 'steer').map(message => message.parts[0])).toEqual([
      { type: 'text', text: 'steer:first' }, { type: 'text', text: 'steer:finish' },
    ]);
  } finally { await close(); }
});
