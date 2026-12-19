import { HarnessUnsupportedError } from '../../errors';
import { validateMcpPolicy } from '../../mcp-policy';
import type { ProviderContext, ProviderDriver, ProviderEvent, HarnessPromptScope, ProviderScopedPromptInput, ProviderScopedPromptResult } from '../../driver';
import type { HarnessTextGenerationInput } from '../../generation';
import type { PromptPart } from '../../core/prompt-content';
import type { HarnessOptions } from '../../options';
import { defaultRuntimeDirectory } from '../../runtime/paths';
export type AntigravityHostOptions<Context extends ProviderContext = ProviderContext> = {
  stateDirectory?: () => string;
  home?: () => string;
  resolveRuntime?: typeof resolveAcpRuntime;
  runtimeOptions?: () => Partial<Parameters<typeof AcpRuntime.open>[0]>;
  client?: { name: string; title?: string; version?: string; temporaryDirectory?: string; metadataDirectory?: string; trustedMcpServerName?: string; trustedMcpServerNames?: readonly string[] };
  instructions?: (context: Context, options: { planMode: boolean }) => string | undefined;
  formatPrompt?: (prompt: string, content: readonly PromptPart[] | undefined) => string;
  presentToolCall?: HarnessOptions['presentToolCall'];
  mcpServers?: (context: Context, content?: readonly PromptPart[]) => unknown[];
};
const sameScope = (left?: HarnessPromptScope, right?: HarnessPromptScope) => JSON.stringify(left) === JSON.stringify(right);

import { normalizePromptContent, promptContentText, promptContentDispatchText } from '../../core/prompt-content';


import type { ExecutionObservation } from '../../contracts/usage';
import { readPersistedUsage, type PersistedUsageCache } from './persisted-usage';
import { mkdir, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import path from 'node:path';
import type { AccountRateLimits, ProviderConversationRef, ProviderModelOption, ProviderRuntimeStatus, ProviderSessionData, ConversationListInput, ConversationSummary, ConversationResumeTarget, SendPromptOptions } from '../../contracts/index';

import { requestFromClientRequest, type AgentRequestResponse } from '../../conversations/agent-request';
import type { ProviderAuthentication, ProviderAuthenticationAction } from '../../contracts/authentication';
import type { AntigravityConversationEvent } from '../../contracts/antigravity-conversation';
import { antigravityHarnessCapabilities } from '../../capabilities';




import { AcpRuntime, NativeLoginRequired } from './acp-runtime';
import { AcpSession } from './session';
import { acpEnvironment, antigravityHome, resolveAcpRuntime } from './runtime';
import { sessionMcpServer } from '../../acp/mcp-bridge';
import { antigravityModels, listAcpSessions } from './catalog';
import { parseQuota } from './quota';
import { acpAttachments } from './attachments';
import { AcpPromptJournal } from './prompt-journal';
import { AntigravitySubagentMonitor, readAntigravitySubagent } from './subagents';
import { finalAnswerText } from '../../conversations/final-answer';

export class AntigravityHost<Context extends ProviderContext = ProviderContext> implements ProviderDriver<Context, ProviderEvent> {
  readonly provider = 'antigravity' as const;
  private readonly sessions = new Map<string, AcpSession>();
  private readonly subagents = new Map<string, { session: AcpSession; monitor: AntigravitySubagentMonitor }>();
  /** Opened conversations that already received the saved settings. */
  private readonly settled = new WeakSet<AcpSession>();
  private readonly opening = new Map<string, Promise<AcpSession>>();
  private readonly generations = new Map<string, number>();
  private readonly revisions = new Map<string, number>();
  private readonly executionScopes = new Map<string, HarnessPromptScope>();
  private readonly resuming = new Map<string, Promise<void>>();
  private readonly auxiliary = new Set<AcpSession>();
  private quota?: { at: number; limits: AccountRateLimits | null };
  private quotaRead?: Promise<AccountRateLimits | null>;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly usageListeners = new Set<(event: ExecutionObservation) => void>();
  private readonly persistedUsage: PersistedUsageCache = new Map();
  onUsage(listener: (event: ExecutionObservation) => void) { this.usageListeners.add(listener); return () => { this.usageListeners.delete(listener); }; }
  readConversationUsage(conversationId: string) {
    return readPersistedUsage(this.options.home?.() ?? antigravityHome(this.options.stateDirectory?.()), conversationId, this.persistedUsage);
  }
  private observeUsage(event: ExecutionObservation) { for (const listener of this.usageListeners) { try { listener(event); } catch { /* Observer isolation. */ } } }
  private authentication?: AcpRuntime;
  private auth?: { action: ProviderAuthenticationAction['action']; abort: AbortController; done: Promise<ProviderAuthentication> };
  private closed = false;
  constructor(private readonly options: AntigravityHostOptions<Context> = {}) {}

  getRuntimeStatus(): ProviderRuntimeStatus {
    return { provider: this.provider, status: !(this.options.resolveRuntime ? this.options.resolveRuntime() : resolveAcpRuntime()) ? 'notConfigured' : this.sessions.size ? 'running' : 'starting' };
  }
  getCapabilities() { return antigravityHarnessCapabilities; }
  onEvent(listener: (event: ProviderEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  async authenticate(request: ProviderAuthenticationAction): Promise<ProviderAuthentication> {
    if (request.action === 'cancel') {
      this.auth?.abort.abort();
      await this.authentication?.close();
      return this.authState(false);
    }
    if (this.closed) throw new Error('Antigravity host is closed.');
    const previous = this.auth;
    // A background check must never make the user's explicit sign-in fail; the login supersedes it.
    if (previous && !(previous.action === 'check' && request.action === 'login')) throw new Error('Antigravity authentication is already in progress.');
    const abort = new AbortController();
    const entry: NonNullable<typeof this.auth> = { action: request.action, abort, done: Promise.resolve(null as never) };
    entry.done = (async () => {
      if (previous) { previous.abort.abort(); await this.authentication?.close(); await previous.done.catch(() => {}); }
      return this.runAuthentication(request, abort, entry);
    })();
    this.auth = entry;
    return entry.done;
  }

  private async runAuthentication(request: ProviderAuthenticationAction, abort: AbortController, entry: NonNullable<typeof this.auth>): Promise<ProviderAuthentication> {
    try {
      if (abort.signal.aborted || this.closed) throw new Error('Antigravity authentication cancelled.');
      const home = (this.options.home?.() ?? antigravityHome(this.options.stateDirectory?.()));
      await mkdir(home, { recursive: true, mode: 0o700 });
      this.authentication = await AcpRuntime.open({ ...this.nativeRuntimeOptions(), cwd: home, home, interactive: request.action === 'login', signal: abort.signal,
        onRequest: async () => { throw new Error('No session during authentication.'); }, onNotification: () => {}, onClose: () => {},
      });
      if (abort.signal.aborted) throw new Error('Antigravity authentication cancelled.');
      if (request.action === 'logout') {
        await Promise.all([...this.sessions.keys()].map(id => this.releaseConversation(id)));
        await this.authentication.connection.request('logout', {});
        return this.authState(false);
      }
      try {
        await this.authentication.authenticate();
        if (abort.signal.aborted) throw new Error('Antigravity authentication cancelled.');
        return this.authState(true);
      }
      catch (error) { if (error instanceof NativeLoginRequired) return this.authState(false); throw error; }
    } finally {
      await this.authentication?.close(); this.authentication = undefined;
      if (this.auth === entry) this.auth = undefined;
    }
  }

  async sendPrompt(agent: Context, prompt: string, options?: SendPromptOptions) {
    const submitted = await this.submitPrompt(agent, prompt, options);
    return { providerSession: submitted.providerSession, turnId: submitted.turnId };
  }

  async steerPrompt(agent: Context, prompt: string, options?: SendPromptOptions) {
    const session = this.sessions.get(agent.id);
    const turnId = session?.snapshot.activeTurnId;
    if (!session || !turnId) throw new Error('There is no active turn to steer.');
    const content = options?.content === undefined ? undefined : normalizePromptContent(options.content);
    if (!prompt.trim() && !content?.length && !options?.attachments?.length) throw new Error('Cannot steer with an empty message.');
    const messageId = await session.steer(turnId, async () => {
      const attachments = await acpAttachments(options?.attachments ?? []);
      return this.promptInput(prompt, content, options?.attachments, attachments);
    }, options?.recordUserMessage);
    return { providerSession: this.reference(session), turnId, ...(messageId ? { messageId } : {}) };
  }

  private promptInput(prompt: string, content: readonly PromptPart[] | undefined, files: SendPromptOptions['attachments'],
    attachments: unknown[], instructions = ''): Parameters<AcpSession['prompt']> {
    const body = this.options.formatPrompt?.(prompt, content) ?? (content === undefined ? prompt : promptContentDispatchText(content, prompt));
    const wireText = instructions ? `${body}\n\n<context id="${randomUUID()}">\n${instructions}\n</context>` : body;
    return [content === undefined ? prompt : promptContentText(content), [{ type: 'text', text: wireText }, ...attachments],
      (files ?? []).map(attachment => ({ type: 'attachment', attachment: {
        kind: attachment.type, name: attachment.name ?? path.basename(attachment.path), path: attachment.path, mimeType: attachment.mimeType,
      } })), content === undefined ? undefined : { promptContent: content }];
  }

  private async submitPrompt(agent: Context, prompt: string, options?: SendPromptOptions, scope?: HarnessPromptScope, admissionGuard?: () => void) {
    if (options?.selection?.serviceTier != null) throw new Error('Antigravity does not support service tiers.');
    admissionGuard?.();
    const content = options?.content === undefined ? undefined : normalizePromptContent(options.content);
    const attachments = await acpAttachments(options?.attachments ?? []);
    admissionGuard?.();
    const session = await this.ensure(agent, scope, scope ? undefined : this.options.mcpServers?.(agent, options?.content));
    admissionGuard?.();
    // Saved settings apply once to each opened conversation; while it stays open, only an explicit change is sent.
    const saved = !this.settled.has(session) && agent.providerDefaults?.kind === this.provider ? agent.providerDefaults : undefined;
    const model = options?.selection?.model ?? saved?.model;
    if (model) await session.setModel(model);
    admissionGuard?.();
    // A thinking level applies only to a model that offers it; the CLI rejects it on any other.
    const wanted = options?.selection?.reasoningEffort ?? saved?.reasoningEffort;
    const offered = antigravityModels(session.configuration).find(candidate => candidate.isDefault)?.supportedReasoningEfforts ?? [];
    const effort = wanted && offered.some(level => level.reasoningEffort === wanted) ? wanted : undefined;
    if (effort) await session.setReasoningEffort(effort);
    this.settled.add(session);
    admissionGuard?.();
    const permission = options?.providerOptions?.kind === this.provider ? options.providerOptions.permissionMode
      : agent.providerDefaults?.kind === this.provider ? agent.providerDefaults.permission : undefined;
    // Planning is a mode of its own, in place of the permission mode for that turn; the next turn leaves it again.
    const planning = options?.planMode === true || /^\/plan(?:\s|$)/.test(prompt);
    const mode = planning ? 'plan' : permission ?? (session.mode === 'plan' ? 'default' : undefined);
    if (mode) await session.setMode(mode);
    // Readers learn what the conversation runs with from the conversation, as on every harness.
    if (model || effort || permission) this.emit({ type: 'conversation.settingsUpdated', provider: this.provider, agentId: agent.id, payload: { settings: {
      ...(model ? { model } : {}), ...(effort ? { reasoningEffort: effort } : {}), ...(permission ? { permission } : {}) } } });
    admissionGuard?.();
    const instructions = scope?.developerInstructions ?? this.options.instructions?.(agent, { planMode: planning }) ?? '';
    const { turnId, completion } = session.prompt(...this.promptInput(prompt, content, options?.attachments, attachments, instructions));
    if (planning) void completion.then(async () => {
      if (this.sessions.get(agent.id) !== session || session.snapshot.turns.find(turn => turn.id === turnId)?.status !== 'completed') return;
      const markdown = await session.writtenPlan() ?? session.snapshot.messages.filter(message => message.turnId === turnId && message.role === 'assistant')
        .flatMap(message => message.parts.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n');
      if (markdown.trim()) this.emit({ type: 'plan.readyForReview', provider: this.provider, agentId: agent.id, conversationId: session.sessionId, turnId, payload: { markdown } });
    });
    return { providerSession: this.reference(session), turnId, session, completion };
  }

  async continueInterruptedTurn(agent: Context): Promise<import('../../driver').ProviderTurnActionResult> {
    if (agent.providerSession?.kind !== 'antigravity') throw new Error('No Antigravity session to continue.');
    const result = await this.sendPrompt(agent, 'continue');
    return { providerSession: result.providerSession, activeTurnId: result.turnId };
  }

  async interrupt(agent: Context, expectedTurnId?: string) {
    const session = this.sessions.get(agent.id);
    if (!session) throw new Error('Antigravity session is not running.');
    const turnId = session.snapshot.activeTurnId ?? undefined;
    await session.interrupt(expectedTurnId);
    return { providerSession: this.reference(session), turnId };
  }

  async cancelScopedPrompt(agent: Context): Promise<void> {
    const session = this.sessions.get(agent.id);
    try { if (session?.snapshot.activeTurnId) await session.interrupt(session.snapshot.activeTurnId); }
    finally { await this.releaseConversation(agent.id); }
  }

  async executeScopedPrompt(agent: Context, input: ProviderScopedPromptInput): Promise<ProviderScopedPromptResult> {
    input.signal?.throwIfAborted();
    validateMcpPolicy(input.scope.mcpServers ?? [], 'antigravity', antigravityHarnessCapabilities);
    input = { ...input, scope: structuredClone(input.scope) };
    if (input.session && input.session.kind !== this.provider) throw new Error('Antigravity cannot continue another provider execution.');
    const scopedContext = { ...agent, folder: input.cwd, providerSession: input.session };
    const { session, turnId, completion } = await this.submitPrompt(scopedContext, input.prompt, input.options, input.scope, () => input.signal?.throwIfAborted());
    await completion;
    input.signal?.throwIfAborted();
    if (session.snapshot.turns.find(candidate => candidate.id === turnId)?.status !== 'completed') throw new Error(session.snapshot.error ?? 'Antigravity execution was interrupted.');
    const text = finalAnswerText(session.snapshot.messages, turnId);
    return { text, session: this.reference(session) };
  }

  /** The account's quota, from the CLI's own `usage` command: no session and no model turn. Reads are shared and briefly reused. */
  getAccountRateLimits(): Promise<AccountRateLimits | null> {
    if (this.closed) return Promise.reject(new Error('Antigravity host is closed.'));
    if (this.quota && Date.now() - this.quota.at < 120_000) return Promise.resolve(this.quota.limits);
    return this.quotaRead ??= this.readQuota().then(limits => { this.quota = { at: Date.now(), limits }; return limits; })
      .finally(() => { this.quotaRead = undefined; });
  }

  private async readQuota(): Promise<AccountRateLimits | null> {
    const runtime = this.options.resolveRuntime ? this.options.resolveRuntime() : resolveAcpRuntime();
    if (!runtime) throw new Error('Install the Antigravity CLI (agy) to use Antigravity.');
    const { stdout } = await promisify(execFile)(runtime.command, ['--print', '/usage', '--output-format', 'json'], { cwd: tmpdir(), env: acpEnvironment(tmpdir()), timeout: 30_000 });
    return parseQuota(stdout);
  }

  async generateText(agent: Context, input: HarnessTextGenerationInput): Promise<{ text: string }> {
    if (this.closed) throw new Error('Antigravity host is closed.');
    input.signal?.throwIfAborted();
    if (input.outputSchema !== undefined) throw new HarnessUnsupportedError('Structured output');
    const servers = input.mcpServers ?? [];
    validateMcpPolicy(servers, 'antigravity', antigravityHarnessCapabilities);
    const session = await this.openSession({ agentId: `generation-${randomUUID()}`, cwd: input.cwd, mcpServers: servers.map(server => sessionMcpServer(server.url, server.name, [...server.enabledTools])), utilityMcpTools: [], tools: false, ...(input.timeoutMs === null ? {promptTimeoutMs:null} : {}), ephemeral: true, changed: () => {}, usage: event => this.observeUsage({ ...event, agentId: agent.id }) });
    this.auxiliary.add(session);
    const abort = () => { void session.interrupt().catch(() => session.close()); };
    input.signal?.addEventListener('abort', abort, { once: true });
    try {
      input.signal?.throwIfAborted();
      if (this.closed) throw new Error('Antigravity host is closed.');
      const selection = input.selectModel?.(antigravityModels(session.configuration)) ?? input.selection;
      if (selection?.model) await session.setModel(selection.model);
      if (selection?.reasoningEffort) {
        // Asked for by name: a level the model does not offer is refused, where a conversation's lingering default is only left out.
        const offered = antigravityModels(session.configuration).find(candidate => candidate.isDefault)?.supportedReasoningEfforts ?? [];
        if (!offered.some(level => level.reasoningEffort === selection.reasoningEffort)) throw new Error('Antigravity does not offer this thinking level for the selected model.');
        await session.setReasoningEffort(selection.reasoningEffort);
      }
      await session.setMode('default');
      // The prompt is the consumer's; this provider adds no wording of its own.
      const prompt = [input.developerInstructions, input.prompt].filter(Boolean).join('\n\n');
      const attachments = await acpAttachments(input.attachments ?? []);
      input.signal?.throwIfAborted();
      const turn = session.prompt(prompt, [{type:'text',text:prompt}, ...attachments]);
      await turn.completion;
      input.signal?.throwIfAborted();
      if (session.snapshot.turns[0]?.status !== 'completed') throw new Error(session.snapshot.error ?? 'Antigravity text generation failed.');
      const text = session.snapshot.messages.filter(message => message.role === 'assistant')
        .flatMap(message => message.parts.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n');
      if (!text.trim()) throw new Error('Antigravity returned no text.');
      return { text };
    } finally { input.signal?.removeEventListener('abort', abort); this.auxiliary.delete(session); await session.close(); }
  }

  async disposeScopedSession(agent: Context, scopedSession: ProviderSessionData): Promise<void> {
    if (scopedSession.kind !== this.provider) throw new Error('Antigravity cannot dispose another provider execution.');
    const session = this.sessions.get(agent.id);
    if (session && session.sessionId !== scopedSession.conversationId) throw new Error('Antigravity execution session changed.');
    await this.releaseConversation(agent.id);
  }

  async respondToAgentRequest(response: AgentRequestResponse): Promise<void> {
    const session = response.agentId ? this.sessions.get(response.agentId)
      : [...this.sessions.values()].find(candidate => candidate.snapshot.clientRequests.some(request => request.id === response.id));
    if (!session) throw new Error('Antigravity request is no longer pending.');
    session.respond(response);
  }

  async loadConversation(agent: Context): Promise<ProviderSessionData | null> {
    if (!agent.providerSession && !this.sessions.has(agent.id)) return null;
    const session = await this.ensure(agent);
    this.publishSnapshot(agent.id, session);
    return this.reference(session);
  }

  async resumeConversation(agent: Context, target: ConversationResumeTarget) {
    if (target.ref.provider !== this.provider || target.storageState !== 'active') throw new Error('Invalid Antigravity conversation target.');
    if (target.ref.subagentId !== undefined) throw new Error('Antigravity subagent transcripts are read-only.');
    if (target.ref.folder !== agent.folder) throw new Error('Antigravity conversation belongs to another workspace.');
    const existing = this.sessions.get(agent.id);
    if (existing?.snapshot.busy || this.opening.has(agent.id) || this.resuming.has(agent.id)) throw new Error('Finish the current Antigravity operation before resuming history.');
    // Open and validate complete replay before replacing the visible conversation.
    const generation = this.generations.get(agent.id) ?? 0;
    let finishResume!: () => void;
    this.resuming.set(agent.id, new Promise<void>(resolve => { finishResume = resolve; }));
    try {
      const next = await this.open(agent, target.ref.conversationId);
      if (this.closed || generation !== (this.generations.get(agent.id) ?? 0)) { await next.close(); throw new Error('Antigravity session was released during history loading.'); }
      await this.releaseConversation(agent.id);
      this.sessions.set(agent.id, next);
      this.publishSnapshot(agent.id, next);
      return { providerSession: this.reference(next) };
    } finally { this.resuming.delete(agent.id); finishResume(); }
  }

  async listConversations(agent: Context, input?: ConversationListInput): Promise<ConversationSummary[]> {
    await mkdir(this.workingDirectory(agent), { recursive: true });
    const runtime = await AcpRuntime.open({ ...this.nativeRuntimeOptions(), cwd: this.workingDirectory(agent),
      onRequest: async () => { throw new Error('No active Antigravity conversation.'); }, onNotification: () => {}, onClose: () => {},
    });
    try {
      await runtime.authenticate();
      const query = input?.searchTerm?.trim().toLocaleLowerCase();
      const cwd = await realpath(this.workingDirectory(agent));
      const home = (this.options.home?.() ?? antigravityHome(this.options.stateDirectory?.()));
      const entries = await Promise.all((await listAcpSessions(runtime.connection)).map(async entry => ({ ...entry, cwd: await realpath(entry.cwd).catch(() => null),
        ephemeral: await AcpPromptJournal.isEphemeral(home, entry.sessionId, this.options.client?.metadataDirectory) })));
      return entries
        .filter(entry => !entry.ephemeral)
        .filter(entry => entry.cwd === cwd)
        .filter(entry => !query || `${entry.title} ${entry.sessionId}`.toLocaleLowerCase().includes(query))
        .slice(0, input?.limit ?? 100)
        .map(entry => ({ id: entry.sessionId, sessionId: entry.sessionId, title: entry.title,
          updatedAt: entry.updatedAt, messageCount: 0, storageState: 'active',
          ref: { provider: this.provider, folder: agent.folder, conversationId: entry.sessionId } }));
    } catch (error) { if (error instanceof NativeLoginRequired) this.authState(false); throw error; }
    finally { await runtime.close(); }
  }

  async readConversationMessages(ref: ProviderConversationRef, agentId: string) {
    if (ref.provider !== this.provider) throw new Error('Antigravity cannot read another provider conversation.');
    const current = this.sessions.get(agentId);
    if (ref.subagentId !== undefined) {
      const cwd = this.workingDirectory({ id: agentId, folder: ref.folder });
      const home = current?.home ?? this.options.home?.() ?? this.nativeRuntimeOptions().home ?? antigravityHome();
      const child = await readAntigravitySubagent(home, ref.conversationId, ref.subagentId);
      if (!child) throw new Error('Antigravity subagent is not registered to this parent conversation.');
      const replay = await this.openSession({ agentId, cwd: child.cwd ?? cwd, home, sessionId: child.id, parent: { sessionId: ref.conversationId, cwd },
        mcpServers: [], tools: false, changed: () => {} });
      try { return structuredClone(replay.snapshot.messages); } finally { await replay.close(); }
    }
    if (current?.sessionId === ref.conversationId) {
      if (await realpath(current.cwd) !== await realpath(this.workingDirectory({ id: agentId, folder: ref.folder }))) throw new Error('Antigravity conversation belongs to another workspace.');
      return structuredClone(current.snapshot.messages);
    }
    const session = await this.openSession({ agentId, cwd: this.workingDirectory({ id: agentId, folder: ref.folder }), sessionId: ref.conversationId, mcpServers: [], changed: () => {} });
    try { return structuredClone(session.snapshot.messages); } finally { await session.close(); }
  }

  async readConversationSummary(agent: Context, ref: ProviderConversationRef): Promise<ConversationSummary | null> {
    if (ref.provider !== this.provider || ref.folder !== agent.folder || ref.subagentId !== undefined) return null;
    return (await this.listConversations(agent)).find(entry => entry.sessionId === ref.conversationId) ?? null;
  }

  async listModels(agent: Context): Promise<ProviderModelOption[]> {
    const resuming = this.resuming.get(agent.id);
    if (resuming) await resuming;
    // Read the adopted session; a cancelled resume must not reopen the caller's old reference.
    const session = resuming ? this.sessions.get(agent.id) : await this.ensure(agent);
    if (!session || session.isClosed) throw new Error('Antigravity session was released during model loading.');
    return antigravityModels(session.configuration);
  }

  async setPermissionMode(agent: Context, mode: string) {
    await (await this.ensure(agent)).setMode(mode);
    this.emit({ type: 'conversation.settingsUpdated', provider: this.provider, agentId: agent.id, payload: { settings: { permission: mode } } });
    return { providerDefaults: { ...(agent.providerDefaults?.kind === this.provider ? agent.providerDefaults : {}), kind: this.provider, permission: mode } };
  }

  async releaseConversation(agentId: string): Promise<void> {
    this.generations.set(agentId, (this.generations.get(agentId) ?? 0) + 1);
    const session = this.sessions.get(agentId); this.sessions.delete(agentId);
    this.subagents.get(agentId)?.monitor.close(); this.subagents.delete(agentId);
    this.executionScopes.delete(agentId);
    await session?.close();
  }
  async close(): Promise<void> {
    this.closed = true;
    this.auth?.abort.abort();
    await this.authentication?.close();
    await Promise.all([...this.auxiliary].map(session => session.close()));
    await Promise.all([...this.sessions.keys()].map(id => this.releaseConversation(id)));
    await Promise.allSettled(this.opening.values());
  }

  private async ensure(agent: Context, scope?: HarnessPromptScope, servers?: unknown[]): Promise<AcpSession> {
    if (this.closed) throw new Error('Antigravity host is closed.');
    if (this.resuming.has(agent.id)) throw new Error('Antigravity history is still loading.');
    const previous = this.sessions.get(agent.id);
    const changingCatalog = !!previous && !previous.isClosed && !!servers && !previous.hasMcpServers(servers);
    if (changingCatalog || !sameScope(this.executionScopes.get(agent.id), scope)) {
      if (this.sessions.get(agent.id)?.snapshot.busy || this.opening.has(agent.id)) throw new Error('Antigravity collaboration scope cannot change during a turn.');
      await this.releaseConversation(agent.id);
    }
    const current = this.sessions.get(agent.id);
    if (current && !current.isClosed) return current;
    const pending = this.opening.get(agent.id);
    if (pending) return pending;
    const generation = this.generations.get(agent.id) ?? 0;
    const sessionId = agent.providerSession?.kind === this.provider ? agent.providerSession.conversationId : changingCatalog ? previous?.sessionId : current?.sessionId;
    if (scope) this.executionScopes.set(agent.id, scope);
    const work = this.open(agent, sessionId, scope, servers).then(async session => {
      if (this.closed || generation !== (this.generations.get(agent.id) ?? 0)) { await session.close(); throw new Error('Antigravity session was released during startup.'); }
      this.sessions.set(agent.id, session);
      this.publishSnapshot(agent.id, session);
      return session;
    }).finally(() => this.opening.delete(agent.id));
    this.opening.set(agent.id, work);
    return work;
  }

  private async open(agent: Context, sessionId?: string, scope?: HarnessPromptScope, servers?: unknown[]): Promise<AcpSession> {
    const cwd = this.workingDirectory(agent);
    if (!agent.folder) await mkdir(cwd, { recursive: true, mode: 0o700 });
    const mcpServers = scope ? (scope.mcpServers ?? []).map(server => sessionMcpServer(server.url, server.name, server.enabledTools ? [...server.enabledTools] : undefined)) : servers ?? this.options.mcpServers?.(agent) ?? [];
    return this.openSession({ agentId: agent.id, cwd, sessionId, mcpServers, ephemeral: Boolean(scope),
      changed: event => this.conversationEvent(event), usage: event => this.observeUsage(event),
      subagentOperationChanged: operation => {
        this.emit({ type: 'subagent.operationChanged', agentId: agent.id, provider: this.provider,
          conversationId: operation.senderConversationId, turnId: operation.turnId, occurredAt: operation.occurredAt,
          payload: { rootConversationId: operation.senderConversationId, operation, agentStates: {} } });
        this.subagents.get(agent.id)?.monitor.start(true);
      },
    });
  }

  private async openSession(options: Parameters<typeof AcpSession.open>[0]): Promise<AcpSession> {
    try { return await AcpSession.open({ ...options, home: options.home ?? this.options.home?.(), client: this.options.client, presentToolCall: this.options.presentToolCall, runtimeOptions: { ...this.nativeRuntimeOptions(), ...options.runtimeOptions } }); }
    catch (error) { if (error instanceof NativeLoginRequired) this.authState(false); throw error; }
  }
  private nativeRuntimeOptions(): Partial<Parameters<typeof AcpRuntime.open>[0]> {
    return { client: this.options.client, ...(this.options.resolveRuntime ? { runtime: this.options.resolveRuntime() ?? undefined } : {}), ...this.options.runtimeOptions?.() };
  }

  private workingDirectory(agent: Pick<Context, 'folder' | 'id'>): string {
    return agent.folder ?? path.join((this.options.stateDirectory?.() ?? defaultRuntimeDirectory()), 'antigravity-quick-chats', encodeURIComponent(agent.id));
  }

  private conversationEvent(event: AntigravityConversationEvent): void {
    const identity = { agentId: event.agentId, provider: this.provider, providerSessionId: event.sessionId, conversationId: event.sessionId, turnId: event.turnId };
    this.emit({ ...identity, type: 'antigravity.conversationEventReceived', payload: { revision: this.nextRevision(event.agentId), event } });
    if (event.type === 'request.created') this.emit({ ...identity, type: 'agentRequest.created', payload: { request: requestFromClientRequest(event.payload.request, { conversationId: event.sessionId, turnId: event.turnId }) } });
    else if (event.type === 'request.resolved') this.emit({ ...identity, type: 'agentRequest.resolved', payload: event.payload });
    if (event.type === 'request.created') {
      // The turn now waits on the person: an approval for a tool call, or an answer.
      this.emit({ ...identity, type: 'agent.statusChanged', payload: { type: 'awaitingInput', reason: event.payload.request.kind === 'confirm_tool' ? 'approval' : 'input' } });
    } else if (event.type === 'request.resolved') {
      const snapshot = this.sessions.get(event.agentId)?.snapshot;
      const pending = snapshot?.clientRequests.find(request => request.id !== event.payload.id);
      if (pending) this.emit({ ...identity, type: 'agent.statusChanged', payload: { type: 'awaitingInput', reason: pending.kind === 'confirm_tool' ? 'approval' : 'input' } });
      else if (snapshot?.busy) this.emit({ ...identity, type: 'agent.statusChanged', payload: { type: 'working' } });
    }
    else if (event.type === 'turn.started') this.emit({ ...identity, type: 'agent.statusChanged', payload: { type: 'working' } });
    else if (event.type === 'turn.completed') this.emit({ ...identity, type: 'agent.statusChanged', payload: event.payload.turn.status === 'failed' ? { type: 'error', message: event.payload.error ?? 'Antigravity turn failed.' } : { type: 'idle' } });
  }
  private publishSnapshot(agentId: string, session: AcpSession): void {
    this.emit({ type: 'antigravity.conversationSnapshotChanged', agentId, provider: this.provider, providerSessionId: session.sessionId, conversationId: session.sessionId,
      payload: { revision: this.nextRevision(agentId), snapshot: session.snapshot } });
    const observer = this.subagents.get(agentId);
    if (observer?.session === session) { observer.monitor.start(); return; }
    observer?.monitor.close();
    const rootConversationId = session.sessionId;
    const monitor = new AntigravitySubagentMonitor(session.home, rootConversationId, (child, previous) => {
      const identity = { agentId, provider: this.provider, conversationId: rootConversationId, occurredAt: new Date().toISOString() };
      if (!previous) {
        this.emit({ ...identity, type: 'subagent.activityChanged', payload: {
          rootConversationId, parentConversationId: rootConversationId,
          activity: { id: child.id, conversationId: child.id, agentPath: `${rootConversationId}/${child.id}`, kind: 'started',
            lifecycle: 'started', occurredAt: identity.occurredAt },
        } });
      }
      if (!previous || child.name !== previous.name || child.role !== previous.role) {
        this.emit({ ...identity, type: 'subagent.identityChanged', payload: { rootConversationId, conversationId: child.id,
          agentNickname: child.name, agentRole: child.role } });
      }
      if (child.status && child.status !== previous?.status) {
        this.emit({ ...identity, type: 'subagent.statusChanged', payload: { rootConversationId, conversationId: child.id, status: child.status } });
      }
    });
    this.subagents.set(agentId, { session, monitor });
    monitor.start();
  }
  private reference(session: AcpSession): ProviderSessionData { return { kind: this.provider, conversationId: session.sessionId }; }
  private nextRevision(agentId: string): number { const revision = (this.revisions.get(agentId) ?? 0) + 1; this.revisions.set(agentId, revision); return revision; }
  private authState(connected: boolean): ProviderAuthentication {
    const state: ProviderAuthentication = { kind: this.provider, connected, state: { loggedIn: connected, homePath: (this.options.home?.() ?? antigravityHome(this.options.stateDirectory?.())) } };
    this.emit({ type: 'provider.authenticationChanged', provider: this.provider, payload: state }); return state;
  }
  private emit(event: ProviderEvent): void { for (const listener of this.listeners) listener(event); }
}

