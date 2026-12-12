import { describe, expect, it, vi } from 'vitest';
import type { ConversationMessage } from '../../src/core/codex-client-contracts';
import type { CodexConversationSummary, CodexEvent } from '../../src/internal';
import { CodexHostRuntimeController } from '../../src/providers/codex/host-runtime-controller';
import { initialAuthentication } from '../../src/providers/codex/host-authentication';
import { initialHostSnapshot } from '../../src/providers/codex/host-runtime';
import type { HostEventInput } from '../../src/providers/codex/host-events';

function runtimeFixture() {
  const state = initialHostSnapshot(initialAuthentication());
  const events: (HostEventInput & { origin: CodexEvent['origin'] })[] = [];
  const notify = vi.fn();
  const refresh = vi.fn();
  const controller = new CodexHostRuntimeController(
    { approvalsForThread: () => [] } as never,
    { requestsForThread: () => [] } as never,
    {
      emitEvent: (origin, event) => events.push({ ...event, origin }),
      getState: () => state,
      notifyConversationListeners: notify,
      patch: patch => Object.assign(state, patch),
      schedulePluginRefresh: refresh,
    },
  );
  return { controller, events, state, notify, refresh };
}

function summary(id: string): CodexConversationSummary {
  return {
    id, title: id, preview: 'Preview', cwd: '/workspace', status: 'idle', turnCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('Codex runtime state', () => {
  it('projects only the active thread and notifies background listeners independently', () => {
    const { controller, events, state, notify } = runtimeFixture();
    state.status = 'ready';
    const active = controller.create('a', { cwd: '/one' });
    expect(controller.create('a', { busy: true })).toBe(active);
    controller.activate(active);
    expect(state).toMatchObject({ activeConversationId: 'a', busy: true });
    expect(events).toContainEqual({ type: 'conversation.selected', origin: 'action', payload: { conversationId: 'a' } });
    controller.patch('a', { error: 'active' });
    controller.patch('b', { error: 'background' });
    expect(state.error).toBe('active');
    expect(notify.mock.calls).toEqual([['b']]);
    expect(controller.snapshot(controller.require('b'))).toMatchObject({ status: 'ready', error: 'background' });
    expect(active.cwd).toBe('/one');
    controller.forget('b');
    expect([...controller.values()]).toEqual([active]);
    controller.clear();
    expect(controller.get('a')).toBeUndefined();
  });

  it('deduplicates unchanged events until the thread or the entire session is forgotten', () => {
    const { controller, events, refresh } = runtimeFixture();
    const settings = {
      approvalPreset: 'ask-for-approval', selectedModelId: 'model', selectedReasoningEffort: 'high',
      selectedServiceTier: 'fast', planMode: true,
    } as const;
    const activity = { busy: true, error: 'waiting', threadStatus: { type: 'idle' as const } };
    const initial = { ...settings, ...activity };
    const value = summary('a');
    function emit() {
      controller.emitSummaryUpserted(value, 'updated', 'action');
      controller.emitConversationActivity('a', 'notification');
      controller.emitConversationSettings('a', 'action');
    }
    controller.create('a', initial);
    emit();
    emit();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(events).toStrictEqual([
      { type: 'conversation.summaryUpserted', origin: 'action', conversationId: 'a', payload: { summary: value, reason: 'updated' } },
      { type: 'conversation.activityChanged', origin: 'notification', conversationId: 'a', payload: activity },
      { type: 'conversation.settingsChanged', origin: 'action', conversationId: 'a', payload: settings },
    ]);
    for (const reset of [() => controller.forget('a'), () => controller.clear()]) {
      events.length = 0;
      reset();
      controller.create('a', initial);
      emit();
      expect(events.map(e => e.type)).toEqual(['conversation.summaryUpserted', 'conversation.activityChanged', 'conversation.settingsChanged']);
    }
    events.length = 0;
    value.title = 'New title';
    controller.patch('a', { busy: false, planMode: false });
    emit();
    value.preview = 'New preview';
    emit();
    expect(events).toMatchObject([
      { payload: { summary: { title: 'New title', preview: 'Preview' } } },
      { payload: { busy: false } }, { payload: { planMode: false } },
      { payload: { summary: { preview: 'New preview' } } },
    ]);
  });

  it('publishes status and turn counts for the matching summary only', () => {
    const { state, controller, events } = runtimeFixture();
    state.conversations = [summary('a'), summary('b')];
    controller.patchConversationStatus('b', 'active', 'action');
    controller.patchConversationTurnCount('b', 7);
    controller.patchConversationStatus('missing', 'error');
    expect(state.conversations).toMatchObject([summary('a'), { id: 'b', status: 'active', turnCount: 7 }]);
    expect(events).toMatchObject([
      { origin: 'action', conversationId: 'b', payload: { reason: 'updated', summary: { status: 'active', turnCount: 0 } } },
      { origin: 'notification', conversationId: 'b', payload: { reason: 'updated', summary: { turnCount: 7 } } },
    ]);
  });

  it('keeps published catalogs and turn history detached from later runtime edits', () => {
    const { controller, events } = runtimeFixture();
    const runtime = controller.create('a', {
      cwd: '/workspace', historyHasOlder: true, historyLoadingOlder: true, turnStartPending: true,
      messages: [{ id: 'item', role: 'assistant', status: 'complete', parts: [] }],
      skills: [{ name: 'review', path: '/skills/review/SKILL.md', enabled: true }], skillCatalogStatus: 'loaded',
      permissionProfiles: [{ id: ':workspace', description: null, allowed: true }], approvalPresets: ['ask-for-approval'],
    });
    for (const id of ['first', 'first', 'second']) controller.markTurnActive(runtime, id);
    expect(runtime).toMatchObject({ turnStartPending: false, activeTurnId: 'second', busy: true, turnIds: ['first', 'second'] });
    controller.emitConversationSkills('a', 'action');
    controller.emitConversationPermissions('a', 'notification');
    controller.emitHistoryReplaced('a', 'resync', 'action');
    const before = structuredClone(runtime);
    runtime.skills.length = runtime.permissionProfiles.length = runtime.approvalPresets.length = 0;
    runtime.messages.length = runtime.turns.length = 0;
    expect(events).toMatchObject([
      { type: 'conversation.skillsChanged', origin: 'action', payload: { cwd: before.cwd, skills: before.skills, status: 'loaded' } },
      { type: 'conversation.permissionsChanged', origin: 'notification', payload: {
        cwd: before.cwd, permissionProfiles: before.permissionProfiles, approvalPresets: before.approvalPresets,
      } },
      { type: 'conversation.historyReplaced', origin: 'action', payload: {
        reason: 'resync', messages: before.messages, threadStatus: before.threadStatus,
        state: { activeTurnId: 'second', busy: true, turnIds: before.turnIds, turns: before.turns,
          historyState: { hasOlder: true, loadingOlder: true } },
      } },
    ]);
  });

  it('skips empty pages and prepends the current version of each known message', () => {
    const { controller, events } = runtimeFixture();
    const current: ConversationMessage = { id: 'same', role: 'assistant', status: 'complete', parts: [{ type: 'text', text: 'current' }] };
    const missing = { ...current, id: 'missing' };
    controller.create('a', { messages: [current] });
    controller.emitHistoryPrepended('a', [], 'action');
    controller.emitHistoryPrepended('a', [{ ...current, parts: [] }, missing], 'notification');
    expect(events).toMatchObject([{ type: 'conversation.historyPrepended', origin: 'notification',
      conversationId: 'a', payload: { messages: [current, missing], state: { turnIds: [], turns: [] } } }]);
  });

  it('locates the requested tool and latest ordinary assistant message within one turn', () => {
    const { controller } = runtimeFixture();
    const base: ConversationMessage = { id: 'older', role: 'assistant', status: 'complete', metadata: { turnId: 't' }, parts: [] };
    const tool = { type: 'tool', id: 'tool', title: 'Tool', status: 'running' } as const;
    const latest = { ...base, id: 'latest', parts: [tool] };
    controller.create('a', { messages: [
      base, { ...base, id: 'other', parts: [{ type: 'text', itemId: 'tool', text: '' }, { ...tool, id: 'wrong' }] },
      latest, { ...base, id: 'user', role: 'user' }, { ...base, id: 'steer', kind: 'steer' },
      { ...base, id: 'unscoped', metadata: undefined },
    ] });
    expect(controller.messageContainingTool('a', 't', 'tool')).toBe(latest);
    expect(controller.messageContainingTool('a', 'other', 'tool')).toBeNull();
    expect(controller.messageContainingTool('a', 't', 'missing')).toBeNull();
    expect(controller.assistantMessageForTurn('a', 't')).toBe(latest);
    expect(controller.assistantMessageForTurn('a', 'other')).toBeNull();
  });
});
