import type { ProviderDriver as NativeHost } from './driver';
import type { ProviderContext } from './context';
import type { ProviderCapabilities, ProviderConversationRef, ProviderDefaults, ProviderSessionData } from './contracts';
import type { ProviderEvent } from './contracts/events';
import type {
  Admission, ConversationRef, Harness, HarnessCapabilities, HarnessContext, HarnessDefaults, HarnessEvent, HarnessProvider,
  Run, Session, SessionSelection, SessionState, TurnActionResult,
} from './consumer-types';
import { harnessContext } from './harness-options';
import type { HarnessProjection } from './harness-projection';
import { HarnessUnsupportedError } from './errors';
import { startRun } from './run';
import { isConversationFrame, type FrameActivity } from './conversations/conversation-activity';
import { diffSessionState, emptyPatchBase, type SessionPatchBase, type SessionSnapshot } from './session-patch';

const emptyState = (): SessionState => ({ messages: [], busy: false, activeTurnId: null, turns: [], requests: [], error: null, title: null, goal: null, contextUsage: null, plan: null });
type Binding = {
  /** The last turn that reported output; `turn.output` is published once per turn. */
  outputTurn?: string;
  /** Each tool's last reported status in the running turn; `tool.updated` is published when it changes. */
  toolStatuses?: Map<string, string>;
  kind: 'main' | 'scope';
  /** A selection the app changed, to send with the next prompt: a conversation keeps its own settings until told otherwise. */
  changedSelection?: NonNullable<import('./contracts/index').SendPromptOptions['selection']>;
  /** The app cleared the session's conversation; the next prompt must start a new one. */
  cleared?: boolean;
  /** The session is bound to a stored conversation the SDK has not read yet; sending to it reads it first. */
  unread?: boolean;
  /** The read a send is waiting for, shared by prompts sent while it runs. */
  reading?: Promise<void>;
  parent?: Session;
  operation?: 'executing' | 'disposing' | 'releasing' | 'hydrating';
  nativeDisposed?: boolean;
  context: ProviderContext;
  state: SessionState;
  project: HarnessProjection;
  /** Native frames can still report activity while the replica awaits a fresh snapshot. */
  frameRevision?: number;
  recovery?: boolean;
  /** The last published revision and what it contained, to send the next change as a patch. */
  revision: number;
  patchBase: SessionPatchBase;
};
type SendResult = import('./driver').ProviderSendResult;
type TurnResult = import('./driver').ProviderTurnActionResult;
const unavailable = (operation: string): never => { throw new HarnessUnsupportedError(operation); };

/**
 * Everything every harness shares: sessions, conversation references, events, scopes and request tracking.
 * A concrete harness owns its native runtime and answers the provider questions through the protected hooks below.
 */
export abstract class ProviderHarness<P extends HarnessProvider = HarnessProvider> implements Harness {
  private readonly bindings = new Map<Session, Binding>();
  private readonly byId = new Map<string, Session>();
  private readonly refs = new WeakMap<ConversationRef, ProviderConversationRef>();
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  /** How to end each session's unfinished runs when the session or the harness goes away. */
  private readonly runs = new Map<Session, Set<(reason: string) => void>>();
  /** The steer in flight for a session and the turn it was sent to. A harness that steers by interrupting that turn replaces it. */
  private readonly steers = new Map<Session, { turnId: string | null; admission: Promise<Admission> }>();
  /**
   * Prompts a session accepted without naming a turn, in the order they were sent. Each takes one turn as turns start:
   * a run takes its own, and a prompt sent without a run takes its turn out of a later run's reach.
   */
  private readonly awaitedTurns = new Map<Session, { waiting: Array<{ run: boolean }>; taken: Set<string> }>();
  private awaited(session: Session) {
    let turns = this.awaitedTurns.get(session);
    if (!turns) this.awaitedTurns.set(session, turns = { waiting: [], taken: new Set() });
    return turns;
  }
  /** A turn started: when the prompt waiting longest was sent without a run, the turn is that prompt's. */
  private turnStarted(session: Session, turnId: string): void {
    const turns = this.awaitedTurns.get(session);
    if (!turns || turns.taken.has(turnId) || turns.waiting[0]?.run !== false) return;
    turns.waiting.shift(); turns.taken.add(turnId);
    if (!turns.waiting.length && !this.runs.has(session)) this.awaitedTurns.delete(session);
  }
  private readonly unsubscribe: () => void;
  private readonly offUsage?: () => void;
  private readonly offRequests?: () => void;

  protected constructor(readonly provider: P, protected readonly native: NativeHost<ProviderContext, ProviderEvent>) {
    this.unsubscribe = native.onEvent(event => this.receive(event));
    this.offUsage = native.onUsage?.(observation => this.emit({ type: 'usage.observed', observation }));
    this.offRequests = native.onRequestUsage?.(observation => this.emit({ type: 'requestUsage.observed', observation }));
  }

  // ---- Provider hooks -------------------------------------------------------------------------------------------

  /** The reference that names a session's conversation. */
  protected abstract conversationRef(data: ProviderSessionData, context: ProviderContext): ProviderConversationRef;
  /** Native defaults that select a permission option. */
  protected permissionDefaults(id: string): Partial<ProviderDefaults> { return { permission: id }; }
  /** The permission option native defaults select. */
  protected permissionOf(defaults: ProviderDefaults): string | undefined { return defaults.permission; }
  /** The permission options native capabilities offer. */
  protected abstract permissionOptions(capabilities: ProviderCapabilities): HarnessCapabilities['permissions'];
  /** Applies a permission option natively, updating the context, and returns the option the provider confirmed. */
  protected abstract applyPermission(context: ProviderContext, id: string): Promise<string | null | undefined>;
  /** A fresh projection from native conversation events to session state. */
  /** The app cleared the session's conversation and now sends a prompt: a provider that would carry on in the old one lets go of it here. */
  protected startingOver(_context: ProviderContext): void | Promise<void> {}
  /** The signed-in account in neutral terms, read from this harness's own sign-in state; null when it names none. */
  protected accountOf(_native: import('./contracts/authentication').ProviderAuthentication): import('./contracts/authentication').Account | null { return null; }
  private withAccount(native: import('./contracts/authentication').ProviderAuthentication): import('./contracts/authentication').ProviderAuthentication {
    return { ...native, account: native.connected ? this.accountOf(native) : null };
  }
  protected abstract createProjection(): HarnessProjection;
  /** The neutral activity one native frame carries, read the way this provider writes its frames. */
  protected abstract activityOf(frame: ProviderEvent): FrameActivity[];
  /** The permission option a native settings or mode event reports; undefined when it reports none. */
  protected permissionFromEvent(event: ProviderEvent): string | null | undefined {
    if (event.type === 'conversation.modeUpdated') return event.payload.permission;
    if (event.type === 'conversation.settingsUpdated') return event.payload.settings.permission;
    return undefined;
  }
  /** Extra checks on persisted session data. */
  protected validateSessionData(_data: Record<string, unknown>): void {}
  /** Extra checks on persisted reference data. */
  protected validateRefData(_data: Record<string, unknown>): void {}
  /** Selection a provider records in its session data; undefined leaves the session's selection alone. */
  protected selectionFromSession(_data: ProviderSessionData, _previous: ProviderSessionData | undefined, _current: SessionSelection | undefined, _preserveRuntime: boolean): SessionSelection | undefined { return undefined; }

  // ---- Shared machinery -----------------------------------------------------------------------------------------

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) { try { listener(event); } catch (error) { process.emitWarning(error instanceof Error ? error : String(error)); } }
  }
  private get(session: Session): Binding {
    const binding = this.bindings.get(session);
    if (!binding) throw new Error('Session does not belong to this driver.');
    return binding;
  }
  private interactive(session: Session): Binding {
    const binding = this.get(session);
    if (binding.nativeDisposed || binding.operation === 'disposing' || binding.operation === 'releasing') throw new Error('Session cleanup is in progress.');
    return binding;
  }
  private main(session: Session): Binding {
    const binding = this.interactive(session);
    if (binding.kind !== 'main') throw new Error('Scoped sessions require scoped continuation through their parent.');
    return binding;
  }
  /** Publishes what changed since the last revision as a patch; nothing when nothing changed. */
  private publishPatch(session: Session): void {
    const binding = this.get(session);
    const { ops, base } = diffSessionState(binding.patchBase, binding.state);
    if (!ops.length) return;
    binding.revision += 1;
    binding.patchBase = base;
    this.emit({ type: 'session.patch', session, patch: { revision: binding.revision, ops } });
  }
  private changed(session: Session): void {
    this.publishPatch(session);
    const binding = this.get(session);
    this.emit({ type: 'session.changed', session, state: structuredClone(binding.state), revision: binding.revision });
  }
  private context(context: ProviderContext): HarnessContext { return harnessContext(context, defaults => this.permissionOf(defaults)); }
  private adoptSession(session: Session, data: ProviderSessionData, preserveRuntimeSelection = false): void {
    const binding = this.get(session);
    const previous = binding.context.providerSession;
    binding.context.providerSession = structuredClone(data);
    const selection = this.selectionFromSession(data, previous, binding.state.selection, preserveRuntimeSelection);
    if (selection) { binding.state.selection = selection; this.changed(session); }
  }
  /** Sending to a stored conversation continues it, so the session must show its history and not only the new turn. */
  private async readFirst(session: Session): Promise<void> {
    const binding = this.get(session);
    if (binding.kind !== 'main' || !binding.unread || !binding.context.providerSession || !this.native.loadConversation) return;
    await (binding.reading ??= this.loadConversation(session).then(() => undefined).finally(() => { binding.reading = undefined; }));
  }
  private admitted(session: Session, result: SendResult): Admission {
    this.adoptSession(session, result.providerSession, true);
    return { session, ...(result.turnId ? { turnId: result.turnId } : {}), ...(result.messageId ? { messageId: result.messageId } : {}) };
  }
  private turnAction(session: Session, result: TurnResult): TurnActionResult {
    this.admitted(session, result);
    return { session, activeTurnId: result.activeTurnId };
  }
  private capabilitiesFor(context?: ProviderContext): HarnessCapabilities {
    const native = this.native.getCapabilities(context);
    const { approvalPresets: _presets, permissionModes: _modes, login, realtime, remoteControl, accountUsage, ...caps } = native;
    return { ...caps, login: [...(login ?? [])], realtime: Boolean(realtime),
      accountUsage: Boolean(accountUsage && this.native.getAccountRateLimits),
      remoteControl: Boolean(remoteControl && this.native.getRemoteControlStatus),
      permissions: this.permissionOptions(native) };
  }
  private async hydrate<T>(session: Session, action: (binding: Binding) => Promise<T>): Promise<T> {
    const binding = this.interactive(session);
    const scoped = binding.kind === 'scope';
    if (scoped && (binding.operation || binding.state.busy || binding.state.activeTurnId)) throw new Error('Scope is busy.');
    if (scoped) binding.operation = 'hydrating';
    try { return await action(binding); } finally { if (scoped) binding.operation = undefined; }
  }
  private validate(value: { provider: string; data: object }, type: 'session' | 'ref'): Record<string, unknown> {
    if (!value || typeof value !== 'object' || value.provider !== this.provider || !value.data || typeof value.data !== 'object') throw new Error('Invalid persisted harness handle.');
    const data = value.data as Record<string, unknown>;
    const identity = data.conversationId;
    if (typeof identity !== 'string' || !identity || (type === 'session' ? data.kind : data.provider) !== this.provider) throw new Error('Invalid persisted harness identity.');
    if (type === 'session') this.validateSessionData(data); else this.validateRefData(data);
    return data;
  }
  private reference(data: ProviderConversationRef): ConversationRef {
    const ref = Object.freeze({}) as ConversationRef;
    this.refs.set(ref, structuredClone(data));
    return ref;
  }
  private nativeRef(ref: ConversationRef, message = 'Unknown conversation reference.'): ProviderConversationRef {
    const value = this.refs.get(ref);
    if (!value) throw new Error(message);
    return value;
  }
  private mergeDefaults(current: ProviderDefaults, defaults: Partial<HarnessDefaults>): ProviderDefaults {
    const { permission: mode, ...selection } = defaults;
    return { ...current, ...Object.fromEntries(Object.entries(selection).filter(([, value]) => value !== undefined)), ...(mode ? this.permissionDefaults(mode) : {}) } as ProviderDefaults;
  }
  private receive(event: ProviderEvent): void {
    const session = event.agentId ? this.byId.get(event.agentId) : undefined;
    if (!session) { this.publish(event, session); return; }
    const b = this.get(session);
    if (isConversationFrame(event)) {
      const { revision } = event.payload;
      const previous = b.frameRevision;
      if (typeof revision !== 'number' || (previous !== undefined && revision <= previous)) return;
      b.frameRevision = revision;
      const snapshot = 'snapshot' in event.payload;
      try {
        if (!snapshot && !b.recovery && previous !== undefined && revision !== previous + 1) {
          throw new Error('Conversation event gap; reload the native conversation.');
        }
        const state = b.recovery && !snapshot ? undefined : b.project(event);
        if (state) {
          b.recovery = false; b.state = { ...b.state, ...structuredClone(state) };
          // A provider without a pending-request snapshot list prunes requests only on native answered evidence.
          const answered = new Set(b.state.answeredClientRequestIds ?? []);
          b.state.requests = b.state.requests.filter(request => !answered.has(request.id));
          this.changed(session);
        }
      } catch (error) {
        b.recovery = true;
        const reason = error instanceof Error ? error.message : String(error);
        b.state.error = reason; this.emit({ type: 'recovery.required', session, reason }); this.changed(session);
      }
    }
    // Activity follows the state it describes, so a consumer reading the session on `turn.completed` sees the turn finished.
    this.publish(event, session);
    if (event.type === 'plan.readyForReview') this.emit({ type: 'plan.readyForReview', session, turnId: event.turnId, ...event.payload });
    else if (event.type === 'agentRequest.created') {
      if (b.state.answeredClientRequestIds?.includes(event.payload.request.id)) return;
      b.state.requests = [...b.state.requests.filter(r => r.id !== event.payload.request.id), structuredClone(event.payload.request)];
      this.emit({ type: 'request.created', session, request: structuredClone(event.payload.request) }); this.changed(session);
    } else if (event.type === 'agentRequest.resolved') {
      b.state.requests = b.state.requests.filter(r => r.id !== event.payload.id);
      this.emit({ type: 'request.resolved', session, ...event.payload }); this.changed(session);
    } else if (event.type === 'conversation.modeUpdated') {
      const permission = this.permissionFromEvent(event);
      if (permission !== undefined) { b.state.permission = permission; this.changed(session); }
    } else if (event.type === 'conversation.settingsUpdated') {
      const { model, reasoningEffort, serviceTier } = event.payload.settings;
      const permission = this.permissionFromEvent(event);
      if (permission !== undefined) b.state.permission = permission;
      if (model !== undefined || reasoningEffort !== undefined || serviceTier !== undefined) {
        const previous = b.state.selection;
        b.state.selection = {
          ...previous,
          ...(model === undefined ? {} : { model }),
          ...(model !== undefined && model !== previous?.model ? { reasoningEffort: undefined, serviceTier: undefined } : {}),
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          ...(serviceTier === undefined ? {} : { serviceTier }),
        };
      }
      if (model !== undefined || reasoningEffort !== undefined || serviceTier !== undefined || permission !== undefined) this.changed(session);
    } else if (event.type === 'agent.updated') { b.state.title = event.payload.conversationTitle ?? b.state.title; this.changed(session); }
    else if (event.type === 'conversation.goalUpdated') { b.state.goal = structuredClone(event.payload.goal); this.changed(session); }
    else if (event.type === 'conversation.goalCleared') { b.state.goal = null; this.changed(session); }
    else if (event.type === 'agent.statusChanged') {
      const payload = event.payload;
      this.emit({ type: 'status.changed', session, status: { type: payload.type,
        ...('reason' in payload && payload.reason ? { reason: payload.reason } : {}),
        ...('detail' in payload && typeof payload.detail === 'string' ? { detail: payload.detail } : {}),
        ...('message' in payload && typeof payload.message === 'string' ? { message: payload.message } : {}),
        native: payload } });
    } else if (event.type === 'conversation.contextUsageUpdated') { b.state.contextUsage = structuredClone(event.payload.contextUsage); this.changed(session); }
  }
  /** A malformed frame carries no activity; the projection already asked for recovery. */
  private readActivity(event: ProviderEvent): FrameActivity[] {
    try { return this.activityOf(event); } catch { return []; }
  }
  /** Hands consumers what a provider event means: activity for a native conversation frame, the notice itself otherwise. */
  private publish(event: ProviderEvent, session: Session | undefined): void {
    if (isConversationFrame(event)) {
      if (!session) return;
      for (const activity of this.readActivity(event)) {
        if (activity.type === 'plan.proposed') {
          const { type: _proposed, conversationId: _conversation, ...plan } = activity;
          this.emit({ type: 'plan.readyForReview', session, ...plan });
        } else if (activity.type === 'turn.output') {
          const binding = this.get(session);
          if (activity.turnId && binding.outputTurn === activity.turnId) continue;
          binding.outputTurn = activity.turnId;
          this.emit({ ...activity, session });
        } else if (activity.type === 'tool.updated') {
          // Harnesses repeat a tool's state with every detail they add; consumers hear of a status once.
          const statuses = this.get(session).toolStatuses ??= new Map();
          if (statuses.get(activity.tool.id) === activity.tool.status) continue;
          statuses.set(activity.tool.id, activity.tool.status);
          this.emit({ ...activity, session });
        } else {
          if (activity.type === 'turn.completed' && !activity.willRetry) this.get(session).toolStatuses = undefined;
          if (activity.type === 'turn.started') this.turnStarted(session, activity.turnId);
          this.emit({ ...activity, session });
        }
      }
      return;
    }
    if (event.type === 'plan.readyForReview' || event.type === 'agentRequest.created' || event.type === 'agentRequest.resolved' || event.type === 'agent.statusChanged') return;
    // Providers name the conversation in their own fields; consumers read one.
    const { threadId, providerSessionId, ...rest } = event;
    // Sign-in changes carry the account in neutral terms, as `authenticate` does.
    const notice = rest.type === 'provider.authenticationChanged' ? { ...rest, payload: this.withAccount(rest.payload) } : rest;
    const conversationId = notice.conversationId ?? threadId ?? providerSessionId;
    this.emit({ ...notice, ...(conversationId ? { conversationId } : {}), ...(session ? { session } : {}) } as HarnessEvent);
  }
  private newScope(parent: Session, cwd: string): Session {
    const p = this.get(parent);
    const defaults = this.context(p.context).defaults;
    const scoped = this.open({ id: `${p.context.id}:scope:${crypto.randomUUID()}`, folder: cwd, ...(defaults ? { defaults } : {}) });
    const binding = this.get(scoped);
    binding.kind = 'scope'; binding.parent = parent;
    binding.context.providerDefaults = structuredClone(p.context.providerDefaults);
    return scoped;
  }

  // ---- Harness ---------------------------------------------------------------------------------------------------

  getRuntimeStatus() { const { detail, capabilities: _capabilities, ...status } = this.native.getRuntimeStatus(); return { ...status, ...(typeof detail === 'string' ? { detail } : {}) }; }
  async authenticate(action: Parameters<Harness['authenticate']>[0]) {
    const native = this.withAccount(await (this.native.authenticate?.(action) ?? unavailable('Authentication')));
    return { connected: native.connected, ...(native.login ? { login: native.login } : {}), account: native.account ?? null, native };
  }
  async getBankedResets() { return this.native.getBankedResets?.() ?? unavailable('Banked resets'); }
  async useBankedReset(input: Parameters<Harness['useBankedReset']>[0]) { return this.native.useBankedReset?.(input) ?? unavailable('Banked resets'); }
  getAccountRateLimits() { return this.native.getAccountRateLimits?.() ?? Promise.resolve(null); }
  async startRealtime(session: Session, options: Parameters<Harness['startRealtime']>[1]) { return this.native.startRealtime?.(this.main(session).context, options) ?? unavailable('Realtime'); }
  async getRemoteControl() { return this.native.getRemoteControlStatus?.() ?? unavailable('Remote control'); }
  async setRemoteControl(enabled: boolean) { return (enabled ? this.native.enableRemoteControl?.() : this.native.disableRemoteControl?.()) ?? unavailable('Remote control'); }
  async startDevicePairing() { return this.native.startDevicePairing?.() ?? unavailable('Device pairing'); }
  async checkDevicePairing(pairing: Parameters<Harness['checkDevicePairing']>[0]) { return this.native.checkDevicePairing?.(pairing) ?? unavailable('Device pairing'); }
  async listPairedDevices(environmentId: string) { return this.native.listPairedDevices?.(environmentId) ?? unavailable('Paired devices'); }
  async revokePairedDevice(environmentId: string, clientId: string) { return this.native.revokePairedDevice?.(environmentId, clientId) ?? unavailable('Paired devices'); }
  listModels(session: Session) { return this.native.listModels?.(this.main(session).context) ?? unavailable('Model catalog'); }
  listSkills(session: Session, forceReload?: boolean) { return this.native.listSkills?.(this.main(session).context, forceReload) ?? unavailable('Skill catalog'); }
  listPlugins(session: Session) { return this.native.listPlugins?.(this.main(session).context) ?? unavailable('Plugin catalog'); }
  generateText(session: Session, input: Parameters<Harness['generateText']>[1]) { return this.native.generateText?.(this.main(session).context, input) ?? unavailable('Text generation'); }
  generateImage(session: Session, input: Parameters<Harness['generateImage']>[1], signal?: AbortSignal) { return this.native.generateImage?.(this.main(session).context, input, signal) ?? unavailable('Image generation'); }
  setConversationTitle(session: Session, title: string) { return this.native.setConversationTitle?.(this.main(session).context, title) ?? unavailable('Conversation title'); }
  async setGoal(session: Session, objective: string) {
    const result = await (this.native.setGoal?.(this.main(session).context, objective) ?? unavailable('Goals'));
    const admission = this.admitted(session, result);
    if (result.goal) { this.get(session).state.goal = structuredClone(result.goal); this.changed(session); }
    return { ...admission, ...(result.goal ? { goal: result.goal } : {}) };
  }
  async clearGoal(session: Session) {
    const result = await (this.native.clearGoal?.(this.main(session).context) ?? unavailable('Goals'));
    const admission = this.admitted(session, result);
    if (result.cleared === true) { this.get(session).state.goal = null; this.changed(session); }
    return { ...admission, ...(result.cleared === undefined ? {} : { cleared: result.cleared }) };
  }
  async steerPrompt(session: Session, prompt: string, options?: Parameters<Harness['steerPrompt']>[2]) {
    const binding = this.interactive(session);
    if (!this.native.steerPrompt) unavailable('Steering');
    await this.readFirst(session);
    const turnId = binding.state.activeTurnId;
    const admission = (async () => this.admitted(session, await (this.native.steerPrompt?.(this.interactive(session).context, prompt, options) ?? unavailable('Steering'))))();
    this.steers.set(session, { turnId, admission });
    try { return await admission; } finally { if (this.steers.get(session)?.admission === admission) this.steers.delete(session); }
  }
  async deleteTurn(session: Session, turnId: string) { return this.turnAction(session, await (this.native.deleteTurn?.(this.main(session).context, turnId) ?? unavailable('Turn deletion'))); }
  async editTurn(session: Session, turnId: string, content: string, options?: Parameters<Harness['editTurn']>[3]) {
    return this.turnAction(session, await (this.native.editTurn?.(this.main(session).context, turnId, content, options) ?? unavailable('Turn editing')));
  }
  async retryTurn(session: Session, turnId: string) { return this.turnAction(session, await (this.native.retryTurn?.(this.main(session).context, turnId) ?? unavailable('Turn retry'))); }
  async startReview(session: Session, target?: Parameters<Harness['startReview']>[1]) { return this.admitted(session, await (this.native.startReview?.(this.main(session).context, target) ?? unavailable('Review'))); }
  handlePromptCommand(session: Session, prompt: string) {
    const handled = this.native.tryHandlePromptCommand?.(this.main(session).context, prompt);
    return handled ? handled.then(result => this.admitted(session, result)) : null;
  }
  preparePromptOptions(session: Session, options?: Parameters<Harness['preparePromptOptions']>[1]) {
    return this.native.preparePromptOptions ? this.native.preparePromptOptions(this.main(session).context, options) : options;
  }
  async continueInterruptedTurn(session: Session, safetyReview?: Parameters<Harness['continueInterruptedTurn']>[1]) {
    await this.readFirst(session);
    return this.turnAction(session, await (this.native.continueInterruptedTurn?.(this.main(session).context, safetyReview) ?? unavailable('Interrupted turn continuation')));
  }
  async reconcileConversations(sessions: Session[]) { await this.native.reconcileConversations?.(sessions.map(session => this.main(session).context)); }
  async forkConversation(session: Session, target: Session, turnId?: string) {
    const result = await (this.native.forkConversation?.(this.main(session).context, this.main(target).context, turnId) ?? unavailable('Conversation fork'));
    if (!result) return null;
    return { ...this.admitted(target, result), ...(result.forkedFromTurnId === undefined ? {} : { forkedFromTurnId: result.forkedFromTurnId }) };
  }
  archiveConversation(session: Session) { return this.native.archiveAgentConversation?.(this.main(session).context) ?? unavailable('Conversation archive'); }
  deleteConversation(session: Session) { return this.native.deleteAgentConversation?.(this.main(session).context) ?? unavailable('Conversation deletion'); }
  readConversationMessages(session: Session, ref: ConversationRef, options?: { view?: 'full' | 'last' }) {
    const value = this.nativeRef(ref);
    return this.native.readConversationMessages?.(value, this.interactive(session).context.id, options) ?? unavailable('Conversation messages');
  }
  async readConversationUsage(conversationId: string) { return await this.native.readConversationUsage?.(conversationId) ?? []; }
  async setConversationStorage(ref: ConversationRef, state: Parameters<Harness['setConversationStorage']>[1]) {
    const value = this.nativeRef(ref);
    await (this.native.setConversationStorage?.(value, state) ?? unavailable('Conversation storage'));
  }
  async readConversationSummary(session: Session, ref: ConversationRef) {
    const value = this.nativeRef(ref);
    const found = await (this.native.readConversationSummary?.(this.interactive(session).context, value) ?? unavailable('Conversation summary'));
    if (!found) return null;
    const { ref: nativeRef, ...rest } = found;
    const handle = Object.freeze({}) as ConversationRef; this.refs.set(handle, nativeRef);
    return { ...rest, ref: handle };
  }
  async readConversationImage(session: Session, { contentId }: { contentId: string }) {
    const context = this.interactive(session).context;
    const data = context.providerSession;
    if (!data) throw new Error('Session has not been admitted.');
    const sessionId = data.conversationId;
    const url = await (this.native.readConversationImage?.(context, { sessionId, contentId }) ?? unavailable('Conversation images'));
    if (this.interactive(session).context.providerSession?.conversationId !== sessionId) throw new Error('Conversation image is no longer available.');
    return url;
  }
  readConversationContent(session: Session, input: Parameters<Harness['readConversationContent']>[1]) {
    const context = this.interactive(session).context; const data = context.providerSession;
    if (!data) throw new Error('Session has not been admitted.');
    const sessionId = data.conversationId;
    return this.native.readConversationContent?.(context, { ...input, sessionId }) ?? unavailable('Conversation content');
  }
  getSessionData(session: Session) {
    const binding = this.get(session);
    const data = binding.context.providerSession;
    if (!data) throw new Error('Session has not been admitted.');
    if (binding.nativeDisposed || binding.operation === 'disposing' || binding.operation === 'releasing') throw new Error('Scope disposal has already started.');
    const parentId = binding.parent ? this.get(binding.parent).context.id : undefined;
    return structuredClone({ provider: this.provider, data, defaults: this.context(binding.context).defaults, role: binding.kind, ...(parentId ? { parentId } : {}) });
  }
  restoreSession(context: HarnessContext, saved: Parameters<Harness['restoreSession']>[1]) {
    const data = structuredClone(this.validate(saved, 'session'));
    if (saved.role !== undefined && saved.role !== 'main' && saved.role !== 'scope') throw new Error('Invalid persisted session role.');
    const parent = saved.role === 'scope' ? this.byId.get(saved.parentId ?? '') : undefined;
    if (saved.role === 'scope' && (!parent || this.get(parent).kind !== 'main')) throw new Error('Restore the main scope parent first.');
    if (parent) this.main(parent);
    const session = this.open({ ...context, defaults: context.defaults ?? saved.defaults });
    const binding = this.get(session); binding.context.providerSession = data as ProviderSessionData;
    if (parent) { binding.kind = 'scope'; binding.parent = parent; } else binding.unread = true;
    return session;
  }
  getRefData(ref: ConversationRef) { return structuredClone({ provider: this.provider, data: this.nativeRef(ref) }); }
  restoreRef(saved: Parameters<Harness['restoreRef']>[0]) { return this.reference(this.validate(saved, 'ref') as ProviderConversationRef); }
  getConversationRef(session: Session) {
    const context = this.interactive(session).context; const data = context.providerSession;
    return data ? this.reference(this.conversationRef(data, context)) : null;
  }
  open(input: HarnessContext): Session {
    if (this.byId.has(input.id)) throw new Error('A session with this id is already open.');
    const session = Object.freeze({}) as Session;
    const { defaults, ...context } = input;
    const { permission: mode, ...selection } = defaults ?? {};
    const providerDefaults = { kind: this.provider, ...selection, ...(mode ? this.permissionDefaults(mode) : {}) } as ProviderDefaults;
    const state = emptyState();
    this.bindings.set(session, { kind: 'main', context: { ...context, provider: this.provider, providerDefaults }, state, project: this.createProjection(),
      revision: 0, patchBase: diffSessionState(emptyPatchBase(), state).base });
    this.byId.set(input.id, session);
    if (mode && !this.getCapabilities(session).permissions.some(p => p.id === mode)) { this.bindings.delete(session); this.byId.delete(input.id); throw new Error('Unsupported permission option.'); }
    return session;
  }
  getCapabilities(session: Session) { return this.capabilitiesFor(this.interactive(session).context); }
  getProviderCapabilities() { return this.capabilitiesFor(); }
  readSession(session: Session) { return structuredClone(this.get(session).state); }
  /** Publishes any pending change as a `session.patch` first, so the snapshot and the patch stream agree. */
  readSessionSnapshot(session: Session): SessionSnapshot {
    this.publishPatch(session);
    const binding = this.get(session);
    // The same JSON path as patches, so a state rebuilt from patches matches it exactly.
    return { revision: binding.revision, state: JSON.parse(JSON.stringify(binding.state)) as SessionState };
  }
  run(session: Session, prompt: string, options?: Parameters<Harness['run']>[2]): Run {
    this.main(session);
    const active = this.runs.get(session) ?? new Set<(reason: string) => void>();
    this.runs.set(session, active);
    // Runs whose prompt names no turn take the turns that start, one each, in the order the prompts were sent.
    const turns = this.awaited(session);
    const ticket = { run: true };
    turns.waiting.push(ticket);
    const leave = () => { const at = turns.waiting.indexOf(ticket); if (at >= 0) turns.waiting.splice(at, 1); };
    const { run, abandon } = startRun({
      session,
      subscribe: listener => this.onEvent(listener),
      admit: () => this.submitPrompt(session, prompt, options),
      state: () => this.bindings.has(session) ? this.readSession(session) : undefined,
      steer: next => this.steerPrompt(session, next),
      replacement: turnId => { const steer = this.steers.get(session); return steer && steer.turnId === turnId ? steer.admission : undefined; },
      interrupt: turnId => this.interrupt(session, turnId),
      claim: (turnId, named) => {
        if (named) { leave(); turns.taken.add(turnId); return true; }
        if (turns.taken.has(turnId) || turns.waiting[0] !== ticket) return false;
        leave(); turns.taken.add(turnId); return true;
      },
    }, () => {
      leave(); active.delete(abandon);
      if (!active.size && this.runs.get(session) === active) { this.runs.delete(session); if (!turns.waiting.length) this.awaitedTurns.delete(session); }
    });
    active.add(abandon);
    return run;
  }
  private abandonRuns(session: Session, reason: string): void {
    for (const abandon of [...this.runs.get(session) ?? []]) abandon(reason);
    // Whatever was waiting for a turn is no longer followed.
    this.awaitedTurns.delete(session);
  }
  async sendPrompt(session: Session, prompt: string, options?: Parameters<Harness['sendPrompt']>[2]) {
    this.main(session);
    // Until the prompt is accepted it holds its place among the prompts waiting for a turn.
    const turns = this.awaited(session);
    const ticket = { run: false };
    turns.waiting.push(ticket);
    const leave = () => { const at = turns.waiting.indexOf(ticket); if (at >= 0) turns.waiting.splice(at, 1); };
    try {
      const admission = await this.submitPrompt(session, prompt, options);
      if (admission.turnId) { leave(); turns.taken.add(admission.turnId); }
      return admission;
    } catch (error) { leave(); throw error; }
  }
  private async submitPrompt(session: Session, prompt: string, options?: Parameters<Harness['sendPrompt']>[2]) {
    const b = this.main(session);
    await this.readFirst(session);
    if (b.cleared) {
      b.cleared = false;
      // Still cleared when the prompt is sent: this prompt starts a new conversation.
      if (!b.context.providerSession) await this.startingOver(b.context);
    }
    const changed = b.changedSelection;
    const sent = changed ? { ...options, selection: { ...changed, ...options?.selection } } as typeof options : options;
    const result = await this.native.sendPrompt(b.context, prompt, sent);
    if (b.changedSelection === changed) b.changedSelection = undefined;
    return this.admitted(session, result);
  }
  async interrupt(session: Session, expectedTurnId?: string) { return this.admitted(session, await this.native.interrupt(this.interactive(session).context, expectedTurnId)); }
  async respondToRequest(session: Session, response: Parameters<Harness['respondToRequest']>[1]) {
    const b = this.interactive(session);
    if (!b.state.requests.some(r => r.id === response.id)) throw new Error('Request does not belong to this session or is no longer pending.');
    await this.native.respondToAgentRequest({ ...response, agentId: b.context.id });
  }
  async setPermission(session: Session, id: string) {
    const b = this.main(session);
    if (!this.getCapabilities(session).permissions.some(p => p.id === id)) throw new Error('Unsupported permission option.');
    b.state.permission = await this.applyPermission(b.context, id);
    this.changed(session);
  }
  syncSession(session: Session, state: Parameters<Harness['syncSession']>[1]) {
    const b = this.get(session);
    if (state.data !== undefined) {
      const data = structuredClone(state.data);
      if (data) this.validate({ provider: this.provider, data }, 'session');
      const previous = b.context.providerSession;
      b.cleared = data === null && (b.cleared || Boolean(previous));
      b.context.providerSession = data ?? undefined;
      if (data === null) b.unread = false;
      else if (data.conversationId !== previous?.conversationId) b.unread = true;
    }
    if (state.folder !== undefined) b.context.folder = state.folder;
    if (state.name !== undefined) b.context.name = state.name;
    // Re-stating what is stored changes nothing for a conversation in progress, so no selection travels with the next prompt.
    if (state.defaults !== undefined) b.context.providerDefaults = this.mergeDefaults({ kind: this.provider } as ProviderDefaults, state.defaults);
  }
  updateDefaults(session: Session, defaults: Partial<HarnessDefaults>) {
    const b = this.get(session);
    b.context.providerDefaults = this.mergeDefaults(b.context.providerDefaults ?? { kind: this.provider } as ProviderDefaults, defaults);
    const selection = Object.fromEntries((['model', 'reasoningEffort', 'serviceTier'] as const).flatMap(key => defaults[key] === undefined ? [] : [[key, defaults[key]]]));
    if (Object.keys(selection).length) b.changedSelection = { ...b.changedSelection, ...selection };
  }
  loadConversation(session: Session) {
    const load = this.native.loadConversation?.bind(this.native);
    if (!load) throw new Error('Conversation loading is unavailable.');
    return this.hydrate(session, async binding => {
      const result = await load(binding.context);
      binding.unread = false;
      if (result) this.adoptSession(session, result);
      return result !== null;
    });
  }
  loadTurnHistory(session: Session, turnId: string) { return this.hydrate(session, binding => this.native.loadTurnHistory?.(binding.context, turnId) ?? unavailable('Turn history')); }
  loadOlderHistory(session: Session) {
    const load = this.native.loadOlderHistory?.bind(this.native);
    if (!load) throw new Error('History paging is unavailable.');
    return this.hydrate(session, async binding => { const result = await load(binding.context); return { hasOlder: result.hasOlder }; });
  }
  async listConversations(session: Session, input?: Parameters<Harness['listConversations']>[1]) {
    if (!this.native.listConversations) throw new Error('Conversation listing is unavailable.');
    return (await this.native.listConversations(this.main(session).context, input)).map(({ ref, ...summary }) => {
      const handle = Object.freeze({}) as ConversationRef; this.refs.set(handle, ref); return { ...summary, ref: handle };
    });
  }
  async resumeConversation(session: Session, target: Parameters<Harness['resumeConversation']>[1]) {
    const ref = this.nativeRef(target.ref, 'Conversation reference does not belong to this driver.');
    if (!this.native.resumeConversation) throw new Error('Conversation resume is unavailable.');
    const result = await this.native.resumeConversation(this.main(session).context, { ...target, ref });
    this.get(session).unread = false;
    this.adoptSession(session, result.providerSession);
  }
  openScope(parent: Session, input: { cwd: string }) { this.main(parent); return this.newScope(parent, input.cwd); }
  async executeScopedPrompt(session: Session, input: Parameters<Harness['executeScopedPrompt']>[1]) {
    const parent = this.main(session);
    if (parent.kind !== 'main') throw new Error('Scoped execution requires a main parent session.');
    input.signal?.throwIfAborted();
    const execute = this.native.executeScopedPrompt?.bind(this.native);
    const cancelScoped = this.native.cancelScopedPrompt?.bind(this.native);
    if (!execute) throw new HarnessUnsupportedError('Scoped execution');
    if (input.signal && !cancelScoped) throw new HarnessUnsupportedError('Scoped cancellation');
    const scoped = input.session ?? this.newScope(session, input.cwd);
    const binding = this.get(scoped);
    if (input.session) {
      if (binding.kind !== 'scope') throw new Error('Only a scoped session can continue scoped execution.');
      if (binding.parent !== session) throw new Error('Scope belongs to another parent session.');
      if (binding.context.folder !== input.cwd) throw new Error('Scope belongs to another workspace.');
    }
    if (binding.operation || binding.state.busy || binding.state.activeTurnId) throw new Error('Scope is busy.');
    if (binding.nativeDisposed) throw new Error('Scope disposal has already started.');
    binding.operation = 'executing';
    let cancellation: Promise<void> | undefined;
    const cancel = () => {
      cancellation ??= (async () => { await cancelScoped!(binding.context); })();
      // Settlement below owns cleanup errors, without an unhandled rejection in the meantime.
      void cancellation.catch(() => {});
    };
    input.signal?.addEventListener('abort', cancel, { once: true });
    try {
      input.signal?.throwIfAborted();
      const result = await execute(binding.context, { ...input, session: binding.context.providerSession });
      input.signal?.throwIfAborted();
      binding.context.providerSession = result.session;
      return { text: result.text, session: scoped };
    } catch (error) {
      try { await cancellation; } finally {
        if (!input.session || input.signal?.aborted) {
          // A native initialization can finish after the first abort cleanup; release it again.
          await this.native.releaseConversation?.(binding.context.id); this.byId.delete(binding.context.id); this.bindings.delete(scoped);
        }
      }
      input.signal?.throwIfAborted();
      throw error;
    } finally {
      input.signal?.removeEventListener('abort', cancel);
      binding.operation = undefined;
      await cancellation;
    }
  }
  async disposeScopedSession(session: Session) {
    const b = this.get(session);
    if (b.kind !== 'scope') throw new Error('Only scoped sessions can be disposed as scopes.');
    if (b.operation || b.state.busy || b.state.activeTurnId) throw new Error('Scope is busy.');
    if (!this.native.disposeScopedSession || !this.native.releaseConversation || !b.context.providerSession) throw new Error('Scoped disposal is unavailable.');
    b.operation = 'disposing';
    try {
      if (!b.nativeDisposed) {
        await this.native.disposeScopedSession(b.context, b.context.providerSession);
        b.nativeDisposed = true;
      }
      await this.native.releaseConversation(b.context.id);
      this.byId.delete(b.context.id); this.bindings.delete(session);
      this.abandonRuns(session, 'The session was released before its run ended.');
    } finally { b.operation = undefined; }
  }
  async release(session: Session) {
    const b = this.get(session);
    if (b.operation) throw new Error('Session is busy.');
    if (b.kind === 'main' && [...this.bindings.values()].some(child => child.parent === session)) throw new Error('Release or dispose child scopes before releasing their parent.');
    b.operation = 'releasing';
    try {
      await this.native.releaseConversation?.(b.context.id); this.byId.delete(b.context.id); this.bindings.delete(session);
      this.abandonRuns(session, 'The session was released before its run ended.');
    } finally { b.operation = undefined; }
  }
  onEvent(listener: (event: HarnessEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async close() {
    try { await this.native.close(); } finally {
      for (const session of [...this.runs.keys()]) this.abandonRuns(session, 'The harness closed before the run ended.');
      this.unsubscribe(); this.offUsage?.(); this.offRequests?.(); this.listeners.clear(); this.bindings.clear(); this.byId.clear(); }
  }
}
