import { ConversationNotFoundError } from '../../errors';
import { claudeHarnessCapabilities } from '../../capabilities';
import { validateMcpPolicy } from '../../mcp-policy';
import type { ProviderHistoryLoadResult, HarnessPromptScope } from '../../driver';
import { promptContentDispatchText, type PromptPart } from '../../core/prompt-content';
import type { ClaudeToolPartOptions } from './claude-tool-part-adapter';
export type ClaudeHistoryLoadResult = ProviderHistoryLoadResult<Extract<ProviderEvent, { type: 'claude.conversationEventReceived' }> & { seq: number; occurredAt: string }>;
export type ClaudePromptConfiguration = { cwd?: string; title?: string; appendSystemPrompt?: string; mcpServerUrl?: string | null; mcpServerName?: string; hostedMcpServerUrls?: Record<string, string>; alwaysLoadMcpServers?: readonly string[]; allowedTools?: string[]; enabledMcpTools?: Record<string, readonly string[]>; formatPrompt?: (prompt: string, content: readonly PromptPart[] | undefined) => string };
export type ClaudeHostOptions<Context extends Agent = Agent> = {
  homeDir?: string;
  contextForConversation?: (ref: Extract<ProviderConversationRef, { provider: 'claude' }>, agentId: string) => Context;
  configurePrompt?: (context: Context, content?: readonly PromptPart[]) => ClaudePromptConfiguration;
  authentication?: { check: typeof getLocalClaudeAuthentication; logout: typeof logoutLocalClaude };
  readAccountUsage?: typeof getClaudeAccountUsage;
  toolOptions?: ClaudeToolPartOptions;
  log?: (level: 'warn', component: string, message: string, details?: Record<string, unknown>) => void;
};
function scopedConfiguration(scope: HarnessPromptScope): ClaudeScopedTurnConfiguration {
  validateMcpPolicy(scope.mcpServers ?? [], 'claude', claudeHarnessCapabilities);
  const [primary, ...hosted] = scope.mcpServers ?? [];
  return { mcpServerUrl: primary?.url ?? null, mcpServerName: primary?.name,
    alwaysLoadMcpServers: (scope.mcpServers ?? []).filter(server => server.alwaysLoad === true).map(server => server.name),
    hostedMcpServerUrls: Object.fromEntries(hosted.map(server => [server.name, server.url])),
    enabledMcpTools: Object.fromEntries((scope.mcpServers ?? []).filter(server => server.enabledTools !== undefined).map(server => [server.name, server.enabledTools!])),
    allowedTools: scope.allowedTools ?? (scope.mcpServers ?? []).filter(server => server.approval === 'auto').flatMap(server => (server.enabledTools ?? ['*']).map(tool => `mcp__${server.name}__${tool}`)),
    ...(scope.developerInstructions === undefined ? {} : { appendSystemPrompt: scope.developerInstructions }),
  };
}
import { validConsumption, type Consumption, type ExecutionObservation, type RequestObservation } from '../../contracts/usage';

import path from 'node:path';
import { cp, rm } from 'node:fs/promises';


import { promptContentDirectory, restorePromptContent, savePromptContent } from './prompt-content';


import { randomUUID } from 'node:crypto';
import { getLocalClaudeAuthentication, logoutLocalClaude } from './authentication';
import { getClaudeAccountUsage } from './account-usage';
import { requestFromClientRequest, clientResponseFromAgentResponse, type AgentRequestResponse } from '../../conversations/agent-request';
import type {
  AccountRateLimits,
  Agent,
  ProviderConversationRef,
  ProviderModelOption,
  ProviderRuntimeStatus,
  ProviderSessionData,
  ProviderSkillSummary,
  ClientRequest, ClaudeConversationEvent,
  ClaudeConversationSnapshot,
  ClaudeConversationTurn,
  ConversationResumeTarget,
  ConversationSummary,
  Message,
  ToolPart,
  SendPromptOptions,
  ThreadGoal,
} from '../../contracts/index';
import {
  createClaudeConversationReplica,
  type ClaudeConversationReplica,
} from '../../conversations/claude-conversation-replica';
import { createUserMessage } from '../../conversations/claude-conversation-transcript';
import { type ProviderDriver, type ProviderScopedPromptInput, type ProviderScopedPromptResult, type ProviderConversationResumeResult, type ProviderEvent, type ProviderPermissionModeResult, type ProviderSendResult } from '../../driver';
import { claudeWorkingDirectory } from './working-directory';
import { claudeConfigDirectory, claudeConfigDirectoryOverride } from './config-directory';


import { ClaudeAgentSdkTransport } from './agent-sdk-transport';
import {
  type ClaudePermissionRequest,
  type ClaudeContextUsage,
  type ClaudeTurnHandle,
  type ClaudeTurnParams,
  type ClaudeTurnTransport,
  type ClaudeTurnCallbacks,
} from './transport';
import { ClaudeProviderCatalog } from './claude-provider-catalog';
import { listClaudeTranscriptSummaries, loadClaudeTranscriptHistory, type ClaudeTranscriptHistory } from './transcript-history-adapter';
import { ClaudeHistoryWindow } from './history-window';
import { ClaudeTaskPlan } from './claude-task-plan';
import { ClaudeSubagents } from './claude-subagents';
import { claudeToolResultText } from './claude-tool-result';
import {
  claudeToolFileActivity,
  claudeMcpToolName,
  claudeToolPart,
  claudeToolPartInputUpdate,
  completedClaudeToolPart,
  claudeToolOutput,
  type ClaudeToolFileActivity,
} from './claude-tool-part-adapter';
import {
  claudeMessageContentBlocks,
  claudeStreamThinkingDelta,
  claudeThinkingText,
  claudeMessageSessionId,
  claudeCompactionEvent,
  claudeResultErrorMessage,
  claudeStreamTextDelta,
  claudeStreamToolInputDelta,
  claudeStreamToolUseStart,
  type ClaudeSdkContentBlock,
  type ClaudeSdkMessage,
} from './protocol';
import { finalAnswerText } from '../../conversations/final-answer';

type StreamedClaudeTool = {
  id: string;
  name: string;
  inputJson: string;
  emitted: boolean;
  planContent: string;
};

type ActiveClaudeTurn = {
  observedAt?:number;
  requestCoverage?: "complete" | "partial";
  consumption?:Consumption;
  agentId: string;
  cwd: string;
  turnId: string;
  sessionId: string | null;
  transcriptFolder?: string;
  model: string | null;
  reasoningEffort: ClaudeTurnParams['effort'];
  serviceTier: 'fast' | null;
  handle: ClaudeTurnHandle;
  planMode: boolean;
  completed: boolean;
  interrupted: boolean;
  streamedText: string;
  /** Thinking streamed in the message being received, until its finished message repeats it. */
  streamedThinking: string;
  /** The reasoning item thinking is being added to, and how many items the turn has had. */
  thinkingItem?: string;
  reasoningItems: number;
  streamedToolsByIndex: Map<number, StreamedClaudeTool>;
  toolPartsById: Map<string, ToolPart>;
  fileActivitiesById: Map<string, ClaudeToolFileActivity>;
  completedPlanMarkdown: string | null;
  compactionStarted: boolean;
  compactionCompleted: boolean;
  resolveStart: (result: ProviderSendResult) => void;
  rejectStart: (error: Error) => void;
  startResolved: boolean;
  /** The session and settings last announced for this turn, so each is reported once. */
  announcedSessionId?: string;
  announcedSettings?: string;
  error: Error | null;
  authenticationFailed?: boolean;
  rateLimit?: import('../../contracts/rate-limit').RateLimitDetails;
  rateLimitMessage?: string;
};

type EventListener = (event: ProviderEvent) => void;
type UnsequencedClaudeConversationEvent<Event extends ClaudeConversationEvent = ClaudeConversationEvent> =
  Event extends ClaudeConversationEvent
    ? Omit<Event, 'seq' | 'occurredAt'> & { occurredAt?: string }
    : never;
export type ClaudeHistoryLoader<Context extends Agent = Agent> = (agent: Context, options?: import('./transcript-history-adapter').ClaudeTranscriptHistoryOptions) => Promise<ClaudeTranscriptHistory | null>;


type ClaudeScopedTurnConfiguration = { mcpServerUrl?: string | null; mcpServerName?: string; hostedMcpServerUrls?: Record<string, string>; alwaysLoadMcpServers?: readonly string[]; allowedTools: string[]; enabledMcpTools?: Record<string, readonly string[]>; appendSystemPrompt?: string };

export class ClaudeHost<Context extends Agent = Agent> implements ProviderDriver<Context, ProviderEvent, Extract<ProviderEvent, { type: 'claude.conversationEventReceived' }>> {
  async authenticate(request: import('../../contracts/authentication').ProviderAuthenticationAction): Promise<import('../../contracts/authentication').ProviderAuthentication> {
    if (request.action === 'cancel') throw new Error('Manage Claude authentication through its CLI.');
    const state = await (request.action === 'logout' ? (this.driverOptions.authentication?.logout ?? logoutLocalClaude)() : (this.driverOptions.authentication?.check ?? getLocalClaudeAuthentication)());
    return { kind: 'claude', connected: state.loggedIn, state };
  }
  readonly provider = 'claude' as const;

  private readonly listeners = new Set<EventListener>();
  private readonly requestUsageListeners = new Set<(observation: RequestObservation) => void>();
  private readonly usageListeners = new Set<(observation:ExecutionObservation)=>void>();
  private accountLimits: AccountRateLimits = {
    limitId: 'claude', limitName: null, primary: null, secondary: null,
    credits: null, individualLimit: null, planType: null, rateLimitReachedType: null,
  };
  private readonly activeTurnsByAgentId = new Map<string, ActiveClaudeTurn>();
  /** The turn each conversation last ran, which a turn Claude starts on its own continues from. */
  private readonly lastTurnsByAgentId = new Map<string, ActiveClaudeTurn>();
  private readonly forkingAgentIds = new Set<string>();
  private readonly turnBoundariesByAgentId = new Map<string, Map<string, string>>();
  private readonly goalsByAgentId = new Map<string, ThreadGoal>();
  private readonly goalRefreshIds = new Map<string, symbol>();
  private readonly conversationReplicasByAgentId = new Map<string, ClaudeConversationReplica>();
  private readonly taskPlansByAgentId = new Map<string, ClaudeTaskPlan>();
  private readonly conversationRevisionsByAgentId = new Map<string, number>();
  private readonly historyWindows = new Map<string, ClaudeHistoryWindow>();
  private readonly pendingOlderHistory = new Map<string, { window: ClaudeHistoryWindow; promise: Promise<ClaudeHistoryLoadResult> }>();
  private readonly historyLoads = new Map<string, { token: symbol; sessionId: string | null }>();
  private readonly pendingRequestOwners = new Map<string, ActiveClaudeTurn>();
  private readonly liveSessionIdsByAgentId = new Map<string, string>();
  private readonly subagents = new ClaudeSubagents(event => this.emit(event));
  private readonly catalog: ClaudeProviderCatalog;
  private readonly contextUsageRefreshesByAgentId = new Map<string, Promise<void>>();
  private readonly contextUsageSessionIdsByAgentId = new Map<string, string>();
  private turnCounter = 0;
  private readonly promptContentWrites = new Map<string, Set<Promise<void>>>();

  private readonly historyLoader: ClaudeHistoryLoader<Context>;

  constructor(
    private readonly transport: ClaudeTurnTransport = new ClaudeAgentSdkTransport(),
    historyLoader: ClaudeHistoryLoader<Context> | undefined = undefined,
    private readonly driverOptions: ClaudeHostOptions<Context> = {},
  ) {
    this.historyLoader = historyLoader ?? ((agent, options) => loadClaudeTranscriptHistory(agent, { projectsRoot: this.claudeProjectsRoot(), ...options, toolOptions: driverOptions.toolOptions }));
    this.catalog = new ClaudeProviderCatalog({
      transport,
      homeDir: driverOptions.homeDir,
      emit: (event) => this.emit(event),
    });
    transport.onSelfStartedTurn?.((sessionId, handle) => this.takeSelfStartedTurn(sessionId, handle));
  }

  getRuntimeStatus(): ProviderRuntimeStatus {
    return this.catalog.getRuntimeStatus();
  }

  getCapabilities(_agent?: Context) {
    return this.catalog.getCapabilities();
  }

  async listModels(agent: Context): Promise<ProviderModelOption[]> {
    return this.catalog.listModels(agent);
  }

  async listSkills(agent: Context): Promise<ProviderSkillSummary[]> {
    return this.catalog.listSkills(agent);
  }

  async generateText(agent: Context, input: import('../../generation').HarnessTextGenerationInput) {
    if (!this.transport.generateText) throw new Error('Claude text generation is unavailable.');
    const selected = input.selectModel ? input.selectModel(await this.catalog.listModels(agent)) : input.selection ?? {};
    const { selectModel: _policy, selection: _selection, ...nativeInput } = input;
    return this.transport.generateText(nativeInput, { model: selected.model, ...(selected.reasoningEffort ? { effort: claudeEffort(selected.reasoningEffort) } : {}) });
  }

  async cancelScopedPrompt(agent: Context): Promise<void> {
    const turn = this.activeTurnsByAgentId.get(agent.id);
    if (turn && !turn.startResolved) turn.rejectStart(new DOMException('Scoped execution was aborted.', 'AbortError'));
    try { if (turn) await this.interrupt(agent, turn.turnId); }
    finally { await this.releaseConversation(agent.id); }
  }

  async executeScopedPrompt(agent: Context, input: ProviderScopedPromptInput): Promise<ProviderScopedPromptResult> {
    input.signal?.throwIfAborted();
    if (input.session && input.session.kind !== 'claude') {
      throw new Error('Claude cannot continue a non-Claude scope conversation.');
    }
    const scopedContext = { ...agent, folder: input.cwd, providerSession: input.session };
    let targetTurnId: string | null = null;
    const completedBeforeTarget = new Map<string, Error | null>();
    let resolveCompletion: (() => void) | null = null;
    let rejectCompletion: ((error: Error) => void) | null = null;
    const completion = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    const errorsByTurnId = new Map<string, string>();
    const unsubscribe = this.onEvent((event) => {
      if (event.agentId !== agent.id || event.type !== 'claude.conversationEventReceived') return;
      const providerEvent = event.payload.event;
      if (providerEvent.type === 'error') {
        if (providerEvent.turnId) errorsByTurnId.set(providerEvent.turnId, providerEvent.payload.message);
        return;
      }
      if (providerEvent.type !== 'turn.completed') return;
      const error = errorsByTurnId.get(providerEvent.turnId);
      const result = error ? new Error(error) : null;
      if (providerEvent.turnId === targetTurnId) {
        if (result) rejectCompletion?.(result);
        else resolveCompletion?.();
      } else {
        completedBeforeTarget.set(providerEvent.turnId, result);
      }
    });
    try {
      const started = await this.sendPromptWithConfiguration(scopedContext, input.prompt, input.options ?? {}, scopedConfiguration(input.scope), false, false, () => input.signal?.throwIfAborted());
      input.signal?.throwIfAborted();
      targetTurnId = started.turnId ?? null;
      if (!targetTurnId) throw new Error('Claude did not start the scope turn.');
      if (completedBeforeTarget.has(targetTurnId)) {
        const error = completedBeforeTarget.get(targetTurnId);
        if (error) throw error;
      } else {
        await completion;
      }
      input.signal?.throwIfAborted();
      const sessionId = started.providerSession.kind === 'claude'
        ? started.providerSession.conversationId
        : null;
      if (!sessionId) throw new Error('Claude did not create a scope conversation.');
      const snapshot = this.conversationReplicasByAgentId.get(agent.id)?.getSnapshot();
      const text = snapshot ? finalAnswerText(snapshot.messages, targetTurnId) : '';
      return {
        text,
        session: { kind: 'claude', conversationId: sessionId, transport: 'stdio' },
      };
    } finally {
      unsubscribe();
    }
  }

  async disposeScopedSession(agent: Context, scopedSession: ProviderSessionData): Promise<void> {
    if (scopedSession.kind !== 'claude') throw new Error('Claude cannot dispose a non-Claude scope conversation.');
    if (this.transport.deleteSession) {
      await this.transport.deleteSession(scopedSession.conversationId, scopedSession.transcriptFolder ?? claudeWorkingDirectory(agent));
    } else {
      await this.transport.closeSession?.(scopedSession.conversationId);
    }
  }

  async deleteAgentConversation(agent: Context): Promise<void> {
    const sessionId = claudeSessionId(agent);
    if (!sessionId) return;
    await this.flushPromptContent(sessionId);
    if (this.transport.deleteSession) {
      await this.transport.deleteSession(sessionId, agent.providerSession?.kind === 'claude' ? agent.providerSession.transcriptFolder ?? claudeWorkingDirectory(agent) : claudeWorkingDirectory(agent));
    } else {
      await this.transport.closeSession?.(sessionId);
    }
    await rm(promptContentDirectory(this.promptContentHome(), sessionId), { recursive: true, force: true });
  }

  async setPermissionMode(agent: Context, mode: string): Promise<ProviderPermissionModeResult> {
    return this.catalog.setPermissionMode(agent, mode);
  }

  tryHandlePromptCommand(agent: Context, prompt: string): Promise<ProviderSendResult> | null {
    return /^\/(?:compact|goal)(?:\s+.*)?$/s.test(prompt) ? this.sendPrompt(agent, prompt) : null;
  }

  async setGoal(agent: Context, objective: string): Promise<import('../../driver').ProviderGoalResult> {
    const condition = objective.trim();
    if (!condition || /^(?:clear|stop|off|reset|none|cancel)$/i.test(condition)) throw new Error('Enter a goal condition instead of a clear command.');
    if (condition.length > 4000) throw new Error('Claude goal conditions must be at most 4,000 characters, including assignment context.');
    const now = Date.now() / 1000;
    const started = await this.sendPrompt(agent, `/goal ${condition}`, { recordUserMessage: false });
    if (started.providerSession.kind !== 'claude') throw new Error('Claude did not return a session.');
    const goal: ThreadGoal = { threadId: started.providerSession.conversationId, objective: condition, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: now, updatedAt: now };
    this.goalsByAgentId.set(agent.id, goal);
    return { providerSession: started.providerSession, ...(started.turnId ? { turnId: started.turnId } : {}), goal };
  }

  async clearGoal(agent: Context): Promise<import('../../driver').ProviderGoalResult> {
    if (this.activeTurnsByAgentId.has(agent.id)) await this.interrupt(agent);
    const started = await this.sendPromptWithConfiguration(agent, '/goal clear', { recordUserMessage: false }, undefined, true);
    this.goalRefreshIds.delete(agent.id);
    this.goalsByAgentId.delete(agent.id);
    return { providerSession: started.providerSession, cleared: true };
  }

  async sendPrompt(agent: Context, prompt: string, options: SendPromptOptions = {}): Promise<ProviderSendResult> {
    return this.sendPromptWithConfiguration(agent, prompt, options);
  }

  async continueInterruptedTurn(agent: Context): Promise<import('../../driver').ProviderTurnActionResult> {
    if (agent.providerSession?.kind !== 'claude') throw new Error('No Claude session to continue.');
    if (!this.conversationReplicasByAgentId.has(agent.id)) await this.loadConversation(agent);
    const result = await this.sendPromptWithConfiguration(agent, 'continue', {}, undefined, false, true);
    return { providerSession: result.providerSession, activeTurnId: result.turnId ?? null };
  }

  async steerPrompt(agent: Context, prompt: string, options: SendPromptOptions = {}): Promise<ProviderSendResult> {
    const turn = this.activeTurnsByAgentId.get(agent.id);
    if (!turn) return this.sendPrompt(agent, prompt, options);
    if (!turn.sessionId) throw new Error('Claude has not initialized its session yet.');
    if (!turn.handle.steer) throw new Error('This Claude transport does not support steering.');
    const messageId = randomUUID();
    if (options.content !== undefined) await savePromptContent(this.promptContentHome(), turn.sessionId, messageId, options.content);
    if (!await turn.handle.steer(this.driverOptions.configurePrompt?.(agent)?.formatPrompt?.(prompt, options.content) ?? (options.content === undefined ? prompt : promptContentDispatchText(options.content, prompt)), options.attachments, messageId)) return this.sendPrompt(agent, prompt, options);
    // Match the native history adapter's identity so guest authorship survives reload.
    const canonicalMessageId = `user-${turn.sessionId}-${messageId}`;
    if (options.recordUserMessage !== false) {
      const createdAt = new Date().toISOString();
      this.emitConversation({
        type: 'message.userSubmitted', agentId: agent.id, provider: 'claude',
        providerSessionId: turn.sessionId ?? undefined, turnId: turn.turnId, occurredAt: createdAt,
        payload: { message: { ...createUserMessage(agent.id, prompt, createdAt, `steer-${messageId}`, turn.turnId, options.attachments, options.content), id: canonicalMessageId } },
      });
    }
    return { providerSession: claudeProviderSession(turn.sessionId, turn.model, turn.reasoningEffort, turn.transcriptFolder), turnId: turn.turnId, ...(options.recordUserMessage !== false ? { messageId: canonicalMessageId } : {}) };
  }

  private async sendPromptWithConfiguration(
    agent: Context,
    prompt: string,
    options: SendPromptOptions,
    scope?: ClaudeScopedTurnConfiguration,
    waitForCompletion = false,
    waitForInputReplay = false,
    admissionGuard?: () => void,
  ): Promise<ProviderSendResult> {
    admissionGuard?.();
    if (this.forkingAgentIds.has(agent.id)) throw new Error('Claude conversation is being forked.');
    if (this.activeTurnsByAgentId.has(agent.id)) {
      throw new Error('Claude already has an active turn for this agent.');
    }
    const history = this.historyWindows.get(agent.id);
    if (history?.hasDeferredArchive) {
      // New work needs the complete native task/goal state, independently of how far the user scrolled.
      await history.loadEarlier(true);
      if (this.historyWindows.get(agent.id) !== history || history.sessionId !== claudeSessionId(agent)
        || this.historyLoads.has(agent.id) && this.historyLoads.get(agent.id)!.sessionId !== history.sessionId) {
        throw new Error('Claude conversation changed while restoring its state.');
      }
      if (this.activeTurnsByAgentId.has(agent.id) || this.forkingAgentIds.has(agent.id)) throw new Error('Claude conversation is already in use.');
    }
    admissionGuard?.();
    if (history) this.restoreHistoryState(agent, history);
    const folder = claudeWorkingDirectory(agent);
    const goalRefreshId = Symbol();
    this.goalRefreshIds.set(agent.id, goalRefreshId);
    const turnId = this.nextTurnId();
    const existingSessionId = claudeSessionId(agent);
    const liveSessionId = this.liveSessionIdsByAgentId.get(agent.id);
    if (liveSessionId && liveSessionId !== existingSessionId) {
      await this.transport.closeSession?.(liveSessionId);
      this.liveSessionIdsByAgentId.delete(agent.id);
    }
    admissionGuard?.();
    let activeTurn: ActiveClaudeTurn | null = null;
    const messageId = options.content === undefined ? undefined : randomUUID();
    const started = new Promise<ProviderSendResult>((resolve, reject) => {
      const defaults = claudeTurnParams(agent, prompt, options, existingSessionId, this.driverOptions.configurePrompt?.(agent, scope ? undefined : options.content));
      const turnParams: ClaudeTurnParams = scope
        ? { ...defaults, ...scope, ...(scope.appendSystemPrompt === undefined ? { appendSystemPrompt: defaults.appendSystemPrompt } : {}) }
        : defaults;
      if (messageId) turnParams.messageId = messageId;
      if (waitForInputReplay) turnParams.waitForInputReplay = true;
      const callbacks = this.turnCallbacks(() => activeTurn);
      const handle = this.transport.startTurn(turnParams, callbacks.onMessage, callbacks.onPermissionRequest, callbacks.onPermissionCancelled, callbacks.onRequestUsage);
      activeTurn = {
        agentId: agent.id,
        cwd: folder,
        turnId,
        sessionId: existingSessionId,
        ...(agent.providerSession?.kind === 'claude' && agent.providerSession.transcriptFolder ? { transcriptFolder: agent.providerSession.transcriptFolder } : {}),
        model: turnParams.model ?? null,
        reasoningEffort: turnParams.effort ?? null,
        serviceTier: turnParams.fastMode ? 'fast' : null,
        handle,
        planMode: Boolean(options.planMode),
        completed: false,
        interrupted: false,
        streamedText: '',
        streamedThinking: '',
        reasoningItems: 0,
        streamedToolsByIndex: new Map(),
        toolPartsById: new Map(),
        fileActivitiesById: new Map(),
        completedPlanMarkdown: null,
        compactionStarted: false,
        compactionCompleted: false,
        resolveStart: result => {
          if (messageId && options.content && result.providerSession.kind === 'claude') {
            const sessionId = result.providerSession.conversationId;
            const pending = this.promptContentWrites.get(sessionId) ?? new Set<Promise<void>>();
            this.promptContentWrites.set(sessionId, pending);
            const write = savePromptContent(this.promptContentHome(), sessionId, messageId, options.content)
              .catch(error => this.driverOptions.log?.('warn', 'claude', 'Prompt mention metadata could not be saved.', { message: String(error) }));
            pending.add(write);
            void write.finally(() => { pending.delete(write); if (!pending.size) this.promptContentWrites.delete(sessionId); });
          }
          resolve(result);
        },
        rejectStart: reject,
        startResolved: false,
        error: null,
      };
      this.activeTurnsByAgentId.set(agent.id, activeTurn);
      this.lastTurnsByAgentId.set(agent.id, activeTurn);
      if (existingSessionId) {
        this.resolveTurnStart(activeTurn, existingSessionId);
      }

      this.ensureConversationReplica(agent);
      this.emitConversation({
        agentId: agent.id,
        provider: this.provider,
        providerSessionId: existingSessionId ?? undefined,
        turnId,
        type: 'turn.started',
        payload: { turn: { id: turnId, provider: this.provider } },
      });
      const taskPlan = this.taskPlansByAgentId.get(agent.id)?.startTurn(turnId);
      if (taskPlan) {
        this.emitConversation({ agentId: agent.id, provider: 'claude',
          providerSessionId: existingSessionId ?? undefined, turnId,
          type: 'turn.executionPlanUpdated', payload: { plan: taskPlan.plan } });
      }
      this.emit({
        agentId: agent.id,
        type: 'agent.statusChanged',
        payload: { type: 'working' },
      });
      if (options.recordUserMessage !== false && !/^\/compact(?:\s+.*)?$/s.test(prompt)) {
        const createdAt = new Date().toISOString();
        this.emitConversation({
          agentId: agent.id,
          provider: this.provider,
          providerSessionId: existingSessionId ?? undefined,
          turnId,
          type: 'message.userSubmitted',
          payload: {
            message: createUserMessage(
              agent.id,
              prompt,
              createdAt,
              'message',
              turnId,
              options.attachments,
              options.content,
            ),
          },
          occurredAt: createdAt,
        });
      }
      void handle.done
        .then(() => this.finishProcess(activeTurn as ActiveClaudeTurn))
        .catch((error: unknown) => this.failProcess(activeTurn as ActiveClaudeTurn, error))
        .then(() => this.refreshGoal(agent, activeTurn as ActiveClaudeTurn, goalRefreshId));
    });

    const result = await started.catch((error: unknown) => {
      const normalizedError = normalizeProcessError(error);
      if (isClaudeAuthenticationError(normalizedError.message)) this.markAuthenticationFailed(activeTurn ?? undefined);
      throw normalizedError;
    });
    const turn = activeTurn as ActiveClaudeTurn | null;
    if (waitForCompletion && turn) {
      await turn.handle.done;
      if (turn.error) throw turn.error;
    }
    return result;
  }

  async interrupt(agent: Context, expectedTurnId?: string): Promise<ProviderSendResult> {
    const activeTurn = this.activeTurnsByAgentId.get(agent.id);
    if (!activeTurn) {
      throw new Error('No active Claude turn to interrupt.');
    }
    if (expectedTurnId && activeTurn.turnId !== expectedTurnId) throw new Error('The requested Claude task turn is no longer active.');

    activeTurn.interrupted = true;
    await activeTurn.handle.interrupt();
    this.completeTurn(activeTurn);
    if (this.activeTurnsByAgentId.get(agent.id) === activeTurn) this.activeTurnsByAgentId.delete(agent.id);

    return {
      providerSession: claudeProviderSession(
        activeTurn.sessionId ?? claudeSessionId(agent) ?? agent.id,
        activeTurn.model,
        activeTurn.reasoningEffort,
        activeTurn.transcriptFolder,
      ),
      turnId: activeTurn.turnId,
    };
  }

  async respondToAgentRequest(response: AgentRequestResponse): Promise<void> {
    if (!this.transport.respondToPermissionRequest) {
      throw new Error('Claude permission responses are not supported by the active transport.');
    }
    const matches = [...this.pendingRequestOwners].filter(([key, turn]) => (
      key === JSON.stringify([turn.agentId, response.id]) && (!response.agentId || response.agentId === turn.agentId)
    ));
    if (matches.length > 1) throw new Error('Agent identity is required for this request.');
    const [key, owner] = matches[0] ?? [];
    if (!owner) {
      throw new Error(`Claude permission request '${response.id}' is no longer pending.`);
    }
    await this.transport.respondToPermissionRequest(response.id, clientResponseFromAgentResponse(response).payload ?? {}, owner.agentId);
    if (this.pendingRequestOwners.get(key!) !== owner) return;
    this.pendingRequestOwners.delete(key!);
    this.emitConversation({
      agentId: owner.agentId,
      provider: this.provider,
      providerSessionId: owner.sessionId ?? undefined,
      turnId: owner.turnId,
      type: 'clientRequest.resolved',
      payload: { id: response.id, ...(response.outcome.kind === 'answered' ? { answers: response.outcome.answers } : {}) },
    }, response.outcome);
    this.resumeStatusAfterRequest(owner);
  }

  async releaseConversation(agentId: string): Promise<void> {
    this.subagents.release(agentId);
    this.historyWindows.delete(agentId);
    this.pendingOlderHistory.delete(agentId);
    this.historyLoads.delete(agentId);
    this.turnBoundariesByAgentId.delete(agentId);
    this.goalRefreshIds.delete(agentId);
    this.goalsByAgentId.delete(agentId);
    this.conversationReplicasByAgentId.delete(agentId);
    this.taskPlansByAgentId.delete(agentId);
    this.conversationRevisionsByAgentId.delete(agentId);
    this.lastTurnsByAgentId.delete(agentId);
    const sessionId = this.liveSessionIdsByAgentId.get(agentId);
    this.contextUsageSessionIdsByAgentId.delete(agentId);
    if (!sessionId) return;
    this.liveSessionIdsByAgentId.delete(agentId);
    await this.transport.closeSession?.(sessionId);
  }


  async loadConversation(agent: Context): Promise<ProviderSessionData | null> {
    const sessionId = claudeSessionId(agent);
    const load = { token: Symbol(), sessionId };
    this.historyLoads.set(agent.id, load);
    const startingRevision = this.conversationRevisionsByAgentId.get(agent.id);
    const hasLiveSession = () => sessionId !== null && this.liveSessionIdsByAgentId.get(agent.id) === sessionId;
    const cachedWindow = this.historyWindows.get(agent.id);
    const cached = this.conversationReplicasByAgentId.get(agent.id)?.getSnapshot();
    if (!hasLiveSession() && cached?.sessionId === sessionId && cachedWindow && await cachedWindow.isCurrent()) {
      if (this.historyLoads.get(agent.id) !== load || this.conversationRevisionsByAgentId.get(agent.id) !== startingRevision) return null;
      this.publishConversationSnapshot(cached);
      return agent.providerSession ?? null;
    }
    const history = hasLiveSession() ? null : await this.loadHistory(agent, true);
    if (this.historyLoads.get(agent.id) !== load) return null;
    const current = this.conversationReplicasByAgentId.get(agent.id)?.getSnapshot();
    // A turn can start while history is being read. Keep its live message identities.
    if (hasLiveSession() && current?.sessionId === sessionId) {
      this.publishConversationSnapshot(current);
      return agent.providerSession ?? null;
    }
    if (this.conversationRevisionsByAgentId.get(agent.id) !== startingRevision && current) return null;
    if (!history || claudeSessionId(agent) !== sessionId) return null;
    if (history.transcriptMissing) throw new ConversationNotFoundError();

    this.resetConversationReplica(
      agent,
      history.providerSession.kind === 'claude' ? history.providerSession.conversationId : null,
      history.messages,
      history.taskPlan,
      history.turns,
      history.source,
    );
    for (const event of history.subagentEvents ?? []) this.emit(event);

    if (history.providerSession.kind === 'claude') {
      this.publishGoal(agent.id, history.goal);
      this.queueHydratedContextUsageRefresh(agent, history.providerSession);
    }

    return history.providerSession;
  }

  async loadOlderHistory(agent: Context): Promise<ClaudeHistoryLoadResult> {
    const window = this.historyWindows.get(agent.id);
    const snapshot = this.conversationReplicasByAgentId.get(agent.id)?.getSnapshot();
    if (!window || !snapshot || window.sessionId !== claudeSessionId(agent) || snapshot.sessionId !== window.sessionId) {
      throw new Error('Claude history is no longer open. Reload the conversation.');
    }
    const existing = this.pendingOlderHistory.get(agent.id);
    if (existing?.window === window) return existing.promise;
    const promise = (async () => {
      await window.loadEarlier();
      const latest = this.conversationReplicasByAgentId.get(agent.id)?.getSnapshot();
      if (this.historyWindows.get(agent.id) !== window || latest?.sessionId !== snapshot.sessionId
        || this.historyLoads.has(agent.id) && this.historyLoads.get(agent.id)!.sessionId !== snapshot.sessionId) {
        throw new Error('Claude history is no longer open. Reload the conversation.');
      }
      this.restoreHistoryState(agent, window);
      const page = window.older();
      for (const turn of window.pageTurns(page.messages)) {
        if (!latest.turns.some(current => current.id === turn.id)) this.emitConversation({
          agentId: agent.id, provider: 'claude', providerSessionId: window.sessionId ?? undefined,
          type: 'turn.historyUpdated', payload: { turn },
        });
      }
      const frame = this.emitConversation({ agentId: agent.id, provider: 'claude', providerSessionId: window.sessionId ?? undefined,
        type: 'history.prepended', payload: page });
      return { hasOlder: page.hasOlder, frame };
    })();
    this.pendingOlderHistory.set(agent.id, { window, promise });
    try { return await promise; }
    finally { if (this.pendingOlderHistory.get(agent.id)?.promise === promise) this.pendingOlderHistory.delete(agent.id); }
  }

  private restoreHistoryState(agent: Context, window: ClaudeHistoryWindow): void {
    const state = window.takeRecoveredState();
    if (!state || this.liveSessionIdsByAgentId.get(agent.id) === window.sessionId || this.activeTurnsByAgentId.has(agent.id)) return;
    const taskPlan = state.taskPlan ?? new ClaudeTaskPlan();
    this.taskPlansByAgentId.set(agent.id, taskPlan);
    this.emitConversation({ agentId: agent.id, provider: 'claude', providerSessionId: window.sessionId ?? undefined,
      type: 'turn.executionPlanUpdated', payload: { plan: taskPlan.plan } });
    this.publishGoal(agent.id, state.goal);
    for (const event of state.subagentEvents ?? []) this.emit(event);
  }

  private contentWindow(agent: Context, sessionId: string) {
    const window = this.historyWindows.get(agent.id);
    if (!window || sessionId !== claudeSessionId(agent)) throw new Error('Conversation content is no longer available.');
    return window;
  }

  async readConversationImage(agent: Context, input: import('../../core/conversation-image').ConversationImageInput) {
    return this.contentWindow(agent, input.sessionId).readImage(input);
  }

  async readConversationContent(agent: Context, input: import('../../contracts/conversation').ConversationContentInput) {
    return this.contentWindow(agent, input.sessionId).read(input);
  }

  async listConversations(agent: Context): Promise<ConversationSummary[]> {
    return listClaudeTranscriptSummaries(agent, {
      projectsRoot: this.claudeProjectsRoot(),
    });
  }

  async resumeConversation(agent: Context, target: ConversationResumeTarget): Promise<ProviderConversationResumeResult> {
    const ref = target.ref;
    if (ref.provider !== 'claude') {
      throw new Error('Claude cannot resume non-Claude conversation history.');
    }
    const currentTranscriptFolder = agent.providerSession?.kind === 'claude' && agent.providerSession.conversationId === ref.conversationId ? agent.providerSession.transcriptFolder : undefined;
    if (ref.folder !== agent.folder && ref.folder !== currentTranscriptFolder) {
      throw new Error('Claude conversation folder does not match the agent folder.');
    }

    const providerSession = claudeProviderSession(ref.conversationId, undefined, undefined, currentTranscriptFolder);
    const load = { token: Symbol(), sessionId: ref.conversationId };
    this.historyLoads.set(agent.id, load);
    const revision = this.conversationRevisionsByAgentId.get(agent.id);
    const history = await this.loadHistory({
      ...agent,
      providerSession,
    }, true);
    if (this.historyLoads.get(agent.id) !== load || this.conversationRevisionsByAgentId.get(agent.id) !== revision) {
      throw new Error('Claude conversation changed while loading history.');
    }
    const resolvedProviderSession = history?.providerSession ?? providerSession;
    this.resetConversationReplica(
      agent,
      resolvedProviderSession.kind === 'claude' ? resolvedProviderSession.conversationId : ref.conversationId,
      history?.messages ?? [],
      history?.taskPlan,
      history?.turns,
      history?.source,
    );
    if (resolvedProviderSession.kind === 'claude') {
      this.turnBoundariesByAgentId.delete(agent.id);
      this.goalRefreshIds.delete(agent.id);
      this.publishGoal(agent.id, history?.goal ?? null);
      this.queueHydratedContextUsageRefresh({ ...agent, providerSession: resolvedProviderSession }, resolvedProviderSession);
    }
    return {
      providerSession: resolvedProviderSession,
    };
  }

  async forkConversation(agent: Context, targetAgent: Context, turnId?: string): Promise<import('../../driver').ProviderConversationForkResult | null> {
    const sessionId = claudeSessionId(agent);
    if (!sessionId) throw new Error('Claude needs an existing conversation to fork.');
    const snapshot = this.conversationReplicasByAgentId.get(agent.id)?.getSnapshot();
    const running = this.activeTurnsByAgentId.has(agent.id) || Boolean(snapshot?.busy);
    // A turn still running has no stable end: its last message can be a tool call whose result has not arrived.
    if (running && turnId !== undefined && (turnId === snapshot?.activeTurnId || snapshot?.turns.some(turn => turn.id === turnId && turn.status !== 'completed') || this.activeTurnsByAgentId.get(agent.id)?.turnId === turnId)) return null;
    if (agent.folder !== targetAgent.folder || running) {
      // Another folder, or a running source, needs the native fork that keeps the transcript resumable from elsewhere.
      return this.forkElsewhere(agent, sessionId, turnId, running && turnId === undefined ? snapshot?.turns ?? [] : undefined);
    }
    if (this.forkingAgentIds.has(agent.id)) throw new Error('Claude must be idle before forking.');
    if (!this.transport.forkSession) throw new Error('Native Claude forks are unavailable.');
    this.forkingAgentIds.add(agent.id);
    try {
      const boundary = turnId ? await this.turnBoundary(agent, turnId) : undefined;
      const storageFolder = agent.providerSession?.kind === 'claude' ? agent.providerSession.transcriptFolder : undefined;
      const childId = await this.transport.forkSession(sessionId, claudeWorkingDirectory(agent), boundary, ...(storageFolder ? [storageFolder] : []));
      await this.copyPromptContent(sessionId, childId);
      const providerSession = claudeProviderSession(childId,
        agent.providerSession?.kind === 'claude' ? agent.providerSession.model : undefined,
        agent.providerSession?.kind === 'claude' ? agent.providerSession.reasoningEffort as ClaudeTurnParams['effort'] : undefined, storageFolder);
      return { providerSession, ...(turnId === undefined ? {} : { forkedFromTurnId: turnId }) };
    } finally { this.forkingAgentIds.delete(agent.id); }
  }

  /**
   * Forks for another folder or from a running source: at the selected turn, else at the last completed turn while it runs.
   * Resolves null when there is nothing to fork from yet, or when the transport has no cross-folder fork.
   */
  private async forkElsewhere(agent: Context, sessionId: string, turnId: string | undefined, runningTurns: readonly { id: string; status: string }[] | undefined): Promise<import('../../driver').ProviderConversationForkResult | null> {
    if (!this.transport.forkWorktreeSession) return null;
    if (this.forkingAgentIds.has(agent.id)) throw new Error('Claude conversation is being forked.');
    let boundary: string | undefined;
    let forkedFromTurnId = turnId;
    if (runningTurns) {
      const completed = [...runningTurns].reverse().find(turn => turn.status === 'completed');
      boundary = completed ? this.turnBoundariesByAgentId.get(agent.id)?.get(completed.id) : undefined;
      if (!completed || !boundary) return null;
      forkedFromTurnId = completed.id;
    }
    this.forkingAgentIds.add(agent.id);
    try {
      if (turnId) boundary = await this.turnBoundary(agent, turnId);
      const storageFolder = agent.providerSession?.kind === 'claude' ? agent.providerSession.transcriptFolder : undefined;
      const childId = await this.transport.forkWorktreeSession(sessionId, claudeWorkingDirectory(agent), boundary, storageFolder);
      await this.copyPromptContent(sessionId, childId);
      // The target resumes the provider-owned fork with its own folder, permissions, model, system appendix and MCP servers.
      return { providerSession: claudeProviderSession(childId, undefined, undefined, storageFolder ?? claudeWorkingDirectory(agent)),
        ...(forkedFromTurnId ? { forkedFromTurnId } : {}) };
    } finally { this.forkingAgentIds.delete(agent.id); }
  }

  /** The native message a turn ends at, resolved through loaded history; throws for a turn Claude cannot locate. */
  private async turnBoundary(agent: Context, turnId: string): Promise<string> {
    const history = await this.loadHistory(agent);
    const liveBoundary = this.turnBoundariesByAgentId.get(agent.id)?.get(turnId);
    const historicalTurnId = liveBoundary ? history?.nativeMessageTurnIds?.[liveBoundary] : turnId;
    const boundary = historicalTurnId ? history?.turnBoundaries?.[historicalTurnId] : undefined;
    if (!boundary) throw new Error('Native Claude message boundary is unavailable for this turn. Reload the conversation and retry.');
    return boundary;
  }

  private async copyPromptContent(sessionId: string, childId: string): Promise<void> {
    await this.flushPromptContent(sessionId);
    await cp(promptContentDirectory(this.promptContentHome(), sessionId), promptContentDirectory(this.promptContentHome(), childId), { recursive: true }).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }

  async readConversationMessages(ref: ProviderConversationRef, agentId: string): Promise<Message[]> {
    if (ref.provider !== 'claude') {
      throw new Error('Claude cannot read non-Claude conversation history.');
    }

    const current = this.conversationReplicasByAgentId.get(agentId)?.getSnapshot();
    if (ref.subagentId === undefined && current?.sessionId === ref.conversationId) return this.historyWindows.get(agentId)?.readMessages(current.messages) ?? structuredClone(current.messages);

    const historyAgent = this.driverOptions.contextForConversation?.(ref, agentId);
    const context: Agent = historyAgent ?? {
      id: agentId, name: agentId, folder: ref.folder, provider: 'claude',
      providerSession: { kind: 'claude', conversationId: ref.conversationId, transport: 'stdio' },
    };
    const history = ref.subagentId === undefined && historyAgent ? await this.loadHistory(historyAgent)
      : await loadClaudeTranscriptHistory(context, { projectsRoot: this.claudeProjectsRoot(), subagentId: ref.subagentId, toolOptions: this.driverOptions.toolOptions });
    return history?.messages ?? [];
  }

  private promptContentHome(): string {
    return this.driverOptions.homeDir ? path.join(this.driverOptions.homeDir, '.claude') : claudeConfigDirectory();
  }

  private async flushPromptContent(sessionId?: string): Promise<void> {
    await Promise.all(sessionId ? [...this.promptContentWrites.get(sessionId) ?? []] : [...this.promptContentWrites.values()].flatMap(writes => [...writes]));
  }

  private async loadHistory(agent: Context, recent = false): Promise<ClaudeTranscriptHistory | null> {
    const history = this.historyLoader === loadClaudeTranscriptHistory
      ? await loadClaudeTranscriptHistory(agent, {
        projectsRoot: this.claudeProjectsRoot(), recent,
      }) : await this.historyLoader(agent, { recent });
    if (history?.providerSession.kind === 'claude') {
      await this.flushPromptContent(history.providerSession.conversationId);
      await restorePromptContent(this.promptContentHome(), history.providerSession.conversationId, history.messages);
      const source = history.source;
      if (source) {
        const home = this.promptContentHome(); const sessionId = history.providerSession.conversationId;
        const restore = async (messages: Message[]) => { await restorePromptContent(home, sessionId, messages); return messages; };
        const restoredSource = (original: import('./history-source').ClaudeHistorySource): import('./history-source').ClaudeHistorySource => ({
          ...original, readAll: async () => restore(await original.readAll()),
          ...(original.loadEarlier ? { loadEarlier: async (complete?: boolean) => {
            const archive = await original.loadEarlier!(complete);
            return { ...archive, messages: await restore(archive.messages), source: restoredSource(archive.source) };
          } } : {}),
        });
        history.source = restoredSource(source);
      }
    }
    return history;
  }

  private async refreshGoal(agent: Context, turn: ActiveClaudeTurn, refreshId: symbol): Promise<void> {
    if (!turn.sessionId || this.goalRefreshIds.get(agent.id) !== refreshId) return;
    try {
      let goal: ThreadGoal | null | undefined;
      let verified = false;
      // The CLI can emit result before its goal_status attachment reaches disk.
      // Bound the retry and invalidate it when a newer turn or release wins.
      for (const delay of [0, 100, 200, 400, 800]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (this.goalRefreshIds.get(agent.id) !== refreshId) return;
        const history = await this.loadHistory({ ...agent, providerSession: claudeProviderSession(turn.sessionId, undefined, undefined, turn.transcriptFolder) });
        if (this.goalRefreshIds.get(agent.id) !== refreshId) return;
        const pending = this.goalsByAgentId.get(agent.id);
        verified = history?.goal !== undefined;
        goal = history?.goal !== undefined ? history.goal : pending;
        if (goal && pending?.status === 'active' && goal.createdAt < pending.createdAt) { goal = pending; verified = false; }
        if (goal?.status !== 'active' || turn.error || turn.interrupted) break;
      }
      if (goal?.status === 'active' && (turn.error || turn.interrupted || !verified)) {
        goal = { ...goal, status: turn.interrupted ? 'paused' : 'blocked', updatedAt: Date.now() / 1000 };
      }
      this.publishGoal(agent.id, goal);
    } catch {
      // History is best effort; an unreadable transcript must not claim success.
      const goal = this.goalsByAgentId.get(agent.id);
      if (goal && this.goalRefreshIds.get(agent.id) === refreshId) this.publishGoal(agent.id, { ...goal, status: 'blocked' });
    }
  }

  private publishGoal(agentId: string, goal: ThreadGoal | null | undefined): void {
    if (goal === undefined) return;
    if (goal === null) {
      this.goalsByAgentId.delete(agentId);
      this.emit({ agentId, type: 'conversation.goalCleared', payload: {} });
    } else {
      this.goalsByAgentId.set(agentId, goal);
      this.emit({ agentId, type: 'conversation.goalUpdated', payload: { goal } });
    }
  }

  private claudeProjectsRoot(): string | undefined {
    return this.driverOptions.homeDir ? path.join(this.driverOptions.homeDir, '.claude', 'projects') : undefined;
  }

  onRequestUsage(listener: (observation: RequestObservation) => void): () => void { this.requestUsageListeners.add(listener); return () => this.requestUsageListeners.delete(listener); }

  onUsage(listener:(observation:ExecutionObservation)=>void):()=>void { this.usageListeners.add(listener); return ()=>this.usageListeners.delete(listener); }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  async getAccountRateLimits(): Promise<AccountRateLimits | null> {
    const limits = await (this.driverOptions.readAccountUsage ?? getClaudeAccountUsage)();
    if (limits) this.accountLimits = limits;
    return limits;
  }

  async close(): Promise<void> {
    this.goalRefreshIds.clear();
    this.goalsByAgentId.clear();
    this.turnBoundariesByAgentId.clear();
    const interrupts: Promise<void>[] = [];
    for (const activeTurn of this.activeTurnsByAgentId.values()) {
      activeTurn.interrupted = true;
      interrupts.push(activeTurn.handle.interrupt());
    }
    this.activeTurnsByAgentId.clear();
    this.lastTurnsByAgentId.clear();
    this.conversationReplicasByAgentId.clear();
    this.taskPlansByAgentId.clear();
    this.historyWindows.clear();
    this.pendingOlderHistory.clear();
    this.historyLoads.clear();
    this.conversationRevisionsByAgentId.clear();
    this.liveSessionIdsByAgentId.clear();
    await Promise.allSettled(interrupts);
    await this.flushPromptContent();
    await this.transport.close();
  }

  private handleSdkMessage(activeTurn: ActiveClaudeTurn, message: ClaudeSdkMessage): void {
    if (activeTurn.completed) {
      if (activeTurn.sessionId && this.liveSessionIdsByAgentId.get(activeTurn.agentId) === activeTurn.sessionId) {
        this.subagents.observe(activeTurn.agentId, activeTurn.sessionId, message);
      }
      return;
    }
    if (message.type === 'rate_limit_event') {
      const info = 'rate_limit_info' in message ? message.rate_limit_info : undefined;
      if (!info || typeof info !== 'object') return;
      const { rateLimitType, utilization, resetsAt, status } = info as Record<string, unknown>;
      if (status === 'rejected' && typeof resetsAt === 'number' && Number.isFinite(resetsAt)) activeTurn.rateLimit = { resumeAt: resetsAt * 1000 };
      const slot = rateLimitType === 'five_hour' ? 'primary' : rateLimitType === 'seven_day' ? 'secondary' : null;
      // Model-specific and overage limits must not replace the overall weekly quota.
      if (!slot || typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0) return;
      this.accountLimits = { ...this.accountLimits, [slot]: {
        usedPercent: utilization * 100,
        windowDurationMins: slot === 'primary' ? 300 : 10_080,
        resetsAt: typeof resetsAt === 'number' && Number.isFinite(resetsAt) ? resetsAt : null,
      } };
      this.emit({ type: 'account.rateLimitsUpdated', provider: 'claude', payload: { rateLimits: this.accountLimits } });
      return;
    }
    const sessionId = claudeMessageSessionId(message);
    if (sessionId) {
      this.resolveTurnStart(activeTurn, sessionId);
    }
    if (activeTurn.sessionId && this.subagents.observe(activeTurn.agentId, activeTurn.sessionId, message)) return;

    if (activeTurn.sessionId && !activeTurn.observedAt && (message.type === 'assistant' || message.type === 'stream_event' || message.type === 'result' || message.type === 'system' && message.subtype === 'init')) {
      activeTurn.observedAt = Date.now();
      // The SDK init model is execution evidence. Requested defaults alone are not.
      activeTurn.model = message.type === 'system' && typeof message.model === 'string' ? message.model : null;
      this.emitUsage(activeTurn,'started');
    }
    if (message.type === 'system') {
      if ((message as Record<string, unknown>).subtype === 'init') {
        void this.catalog.refreshModels().catch(() => undefined);
        this.queueContextUsageRefresh(activeTurn);
      }
      this.handleCompactionEvent(activeTurn, message);
      this.emitPermissionModeStatus(activeTurn, message);
      return;
    }

    if (message.type === 'assistant') {
      if (typeof message.error === 'string' && message.error.trim()) {
        if (message.error === 'rate_limit') activeTurn.rateLimitMessage = claudeMessageContentBlocks(message).flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') || 'Usage limit reached';
        if (message.error === 'authentication_failed') this.markAuthenticationFailed(activeTurn);
        return;
      }

      this.rememberTurnBoundary(activeTurn, message);
      this.emitAssistantMessage(activeTurn, message);
      return;
    }

    if (message.type === 'stream_event') {
      this.emitStreamEvent(activeTurn, message);
      return;
    }

    if (message.type === 'user') {
      this.rememberTurnBoundary(activeTurn, message);
      this.emitToolResults(activeTurn, message);
      return;
    }

    if (message.type === 'result') {
      activeTurn.requestCoverage = message.executionRequestCoverage === 'complete' ? 'complete' : 'partial';
      if (message.executionModel !== undefined) activeTurn.model = typeof message.executionModel === 'string' && message.executionModel.length <= 200 ? message.executionModel : null;
      if (validConsumption(message.executionConsumption)) activeTurn.consumption=message.executionConsumption;
      const errorMessage = claudeResultErrorMessage(message) ?? activeTurn.rateLimitMessage;
      if (errorMessage) {
        this.failTurn(activeTurn, new Error(normalizeClaudeErrorMessage(activeTurn.authenticationFailed ? 'authentication_failed' : errorMessage)));
      } else {
        this.completeTurn(activeTurn);
      }
      if (!activeTurn.compactionCompleted) {
        this.queueContextUsageRefresh(activeTurn);
      }
      this.activeTurnsByAgentId.delete(activeTurn.agentId);
    }
  }

  private rememberTurnBoundary(turn: ActiveClaudeTurn, message: ClaudeSdkMessage): void {
    if (!('uuid' in message) || typeof message.uuid !== 'string') return;
    let boundaries = this.turnBoundariesByAgentId.get(turn.agentId);
    if (!boundaries) this.turnBoundariesByAgentId.set(turn.agentId, boundaries = new Map());
    boundaries.set(turn.turnId, message.uuid);
  }

  private handleCompactionEvent(activeTurn: ActiveClaudeTurn, message: ClaudeSdkMessage): void {
    const event = claudeCompactionEvent(message);
    if (!event) return;
    if (event.phase === 'started') {
      this.emitCompactionStarted(activeTurn);
      return;
    }
    if (event.phase === 'failed') {
      if (event.error) {
        this.emitConversation({
          agentId: activeTurn.agentId,
          provider: this.provider,
          providerSessionId: activeTurn.sessionId ?? undefined,
          turnId: activeTurn.turnId,
          type: 'error',
          payload: { message: `Claude context compaction failed: ${event.error}` },
        });
      }
      return;
    }
    this.emitCompactionStarted(activeTurn);
    if (!activeTurn.compactionCompleted) {
      activeTurn.compactionCompleted = true;
      this.emitConversation({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: activeTurn.sessionId ?? undefined,
        turnId: activeTurn.turnId,
        type: 'context.compactionCompleted',
        payload: {},
      });
    }
    this.queueContextUsageRefresh(activeTurn);
  }

  private emitCompactionStarted(activeTurn: ActiveClaudeTurn): void {
    if (activeTurn.compactionStarted) return;
    activeTurn.compactionStarted = true;
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'context.compactionStarted',
      payload: {},
    });
  }

  private queueContextUsageRefresh(activeTurn: ActiveClaudeTurn): void {
    const sessionId = activeTurn.sessionId;
    if (!sessionId || !this.transport.getContextUsage) return;
    const previous = this.contextUsageRefreshesByAgentId.get(activeTurn.agentId) ?? Promise.resolve();
    const refresh = previous
      .catch(() => undefined)
      .then(async () => {
        const usage = await this.transport.getContextUsage?.(sessionId);
        if (!usage || this.liveSessionIdsByAgentId.get(activeTurn.agentId) !== sessionId) return;
        this.emitContextUsage(activeTurn.agentId, sessionId, usage, activeTurn.turnId);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.contextUsageRefreshesByAgentId.get(activeTurn.agentId) === refresh) {
          this.contextUsageRefreshesByAgentId.delete(activeTurn.agentId);
        }
      });
    this.contextUsageRefreshesByAgentId.set(activeTurn.agentId, refresh);
  }

  private queueHydratedContextUsageRefresh(agent: Context, providerSession: Extract<ProviderSessionData, { kind: 'claude' }>): void {
    if (!this.transport.readContextUsage) return;
    const sessionId = providerSession.conversationId;
    this.contextUsageSessionIdsByAgentId.set(agent.id, sessionId);
    const previous = this.contextUsageRefreshesByAgentId.get(agent.id) ?? Promise.resolve();
    const refresh = previous
      .catch(() => undefined)
      .then(async () => {
        const turnParams = claudeTurnParams({ ...agent, providerSession }, '', {}, sessionId, this.driverOptions.configurePrompt?.({ ...agent, providerSession }));
        const { prompt: _prompt, attachments: _attachments, ...params } = turnParams;
        const usage = await this.transport.readContextUsage?.({ ...params, sessionId });
        if (!usage || this.contextUsageSessionIdsByAgentId.get(agent.id) !== sessionId) return;
        this.emitContextUsage(agent.id, sessionId, usage);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.contextUsageRefreshesByAgentId.get(agent.id) === refresh) {
          this.contextUsageRefreshesByAgentId.delete(agent.id);
        }
      });
    this.contextUsageRefreshesByAgentId.set(agent.id, refresh);
  }

  private emitContextUsage(agentId: string, sessionId: string, usage: ClaudeContextUsage, turnId?: string): void {
    const contextUsage = {
      totalTokens: usage.totalTokens,
      inputTokens: usage.totalTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      lastTotalTokens: usage.totalTokens,
      modelContextWindow: usage.maxTokens,
      usedPercent: usage.percentage,
    };
    this.emit({
      agentId,
      provider: this.provider,
      providerSessionId: sessionId,
      threadId: sessionId,
      ...(turnId ? { turnId } : {}),
      type: 'conversation.contextUsageUpdated',
      payload: { contextUsage },
    });
    const current = this.conversationReplicasByAgentId.get(agentId)?.getSnapshot();
    if (current?.sessionId === sessionId) this.emitConversation({ agentId, provider: 'claude', providerSessionId: sessionId,
      type: 'context.usageUpdated', payload: { contextUsage } });
  }

  private emitAssistantMessage(activeTurn: ActiveClaudeTurn, message: ClaudeSdkMessage): void {
    for (const block of claudeMessageContentBlocks(message)) {
      const thinking = claudeThinkingText(block);
      if (thinking) {
        this.emitFinishedThinking(activeTurn, thinking);
        continue;
      }

      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        const text = finalAssistantTextDelta(activeTurn, block.text);
        if (text) {
          this.emitTextDelta(activeTurn, text);
        }
        continue;
      }

      if (isClaudeToolUseBlock(block)) {
        if (this.handlePlanToolBlock(activeTurn, block)) {
          continue;
        }

        this.emitClaudeToolPart(activeTurn, block);
      }
    }
    activeTurn.streamedThinking = '';
  }

  /** The reasoning item thinking is added to: a new one for each block of thinking Claude starts. */
  private newReasoningItem(activeTurn: ActiveClaudeTurn): string {
    activeTurn.thinkingItem = `${activeTurn.turnId}-reasoning-${++activeTurn.reasoningItems}`;
    return activeTurn.thinkingItem;
  }

  private emitReasoningDelta(activeTurn: ActiveClaudeTurn, delta: string, itemId: string): void {
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'reasoning.delta',
      payload: { itemId, delta },
    });
  }

  /** A block of thinking from the finished message: only what did not already stream in, in the item it streamed into. */
  private emitFinishedThinking(activeTurn: ActiveClaudeTurn, text: string): void {
    const streamed = activeTurn.streamedThinking;
    if (streamed && text.startsWith(streamed)) {
      activeTurn.streamedThinking = '';
      const rest = text.slice(streamed.length);
      if (rest) this.emitReasoningDelta(activeTurn, rest, activeTurn.thinkingItem ?? this.newReasoningItem(activeTurn));
      return;
    }
    if (streamed && streamed.startsWith(text)) {
      activeTurn.streamedThinking = streamed.slice(text.length);
      return;
    }
    this.emitReasoningDelta(activeTurn, text, this.newReasoningItem(activeTurn));
  }

  private emitStreamEvent(activeTurn: ActiveClaudeTurn, message: ClaudeSdkMessage): void {
    const event = message.type === 'stream_event' ? message.event as Record<string, unknown> | undefined : undefined;
    if (event?.type === 'message_start') this.emitUsage(activeTurn, 'usage', 'started');
    else if (event?.type === 'message_stop') this.emitUsage(activeTurn, 'usage', 'ended');
    else if (event?.type === 'content_block_start') {
      const block = event.content_block as Record<string, unknown> | undefined;
      // Hidden thinking can stream only a signature, without any thinking_delta.
      if (block?.type === 'thinking' || block?.type === 'redacted_thinking') this.emitUsage(activeTurn, 'usage', 'output');
      if (block?.type === 'thinking') this.newReasoningItem(activeTurn);
    } else if (event?.type === 'content_block_delta') {
      const delta = event.delta as Record<string, unknown> | undefined;
      if (delta && ['text_delta', 'thinking_delta', 'input_json_delta'].includes(String(delta.type))
        && [delta.text, delta.thinking, delta.partial_json].some(value => typeof value === 'string' && value.length > 0)) {
        this.emitUsage(activeTurn, 'usage', 'output');
      }
    }
    const thinking = claudeStreamThinkingDelta(message);
    if (thinking) {
      activeTurn.streamedThinking += thinking;
      this.emitReasoningDelta(activeTurn, thinking, activeTurn.thinkingItem ?? this.newReasoningItem(activeTurn));
      return;
    }

    const delta = claudeStreamTextDelta(message);
    if (delta) {
      activeTurn.streamedText += delta;
      this.emitTextDelta(activeTurn, delta);
      return;
    }

    const toolUseStart = claudeStreamToolUseStart(message);
    if (toolUseStart) {
      const suppressToolPart = this.shouldSuppressPlanTool(activeTurn, toolUseStart.name);
      activeTurn.streamedToolsByIndex.set(toolUseStart.index, {
        id: toolUseStart.id,
        name: toolUseStart.name,
        inputJson: '',
        emitted: !suppressToolPart,
        planContent: '',
      });
      if (suppressToolPart) {
        return;
      }

      this.emitClaudeToolPart(activeTurn, {
        type: 'tool_use',
        id: toolUseStart.id,
        name: toolUseStart.name,
        input: toolUseStart.input,
      });
      return;
    }

    const toolInputDelta = claudeStreamToolInputDelta(message);
    if (toolInputDelta) {
      this.emitToolInputDelta(activeTurn, toolInputDelta.index, toolInputDelta.partialJson);
    }
  }

  private emitTextDelta(activeTurn: ActiveClaudeTurn, delta: string): void {
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'message.delta',
      payload: { delta },
    });
  }

  private turnToolOptions({ agentId, turnId, cwd }: ActiveClaudeTurn): ClaudeToolPartOptions {
    return { ...this.driverOptions.toolOptions, agentId, turnId, cwd };
  }

  private emitToolResults(activeTurn: ActiveClaudeTurn, message: ClaudeSdkMessage): void {
    for (const block of claudeMessageContentBlocks(message)) {
      if (!isClaudeToolResultBlock(block)) {
        continue;
      }

      const existingToolPart = activeTurn.toolPartsById.get(block.tool_use_id);
      const status = block.is_error ? 'failed' : 'completed';
      const body = claudeToolResultText(block.content);
      const toolOutput = existingToolPart ? claudeToolOutput(existingToolPart, block.content, message.type === 'user' ? message.tool_use_result : undefined) : block.content;
      const completedToolPart = existingToolPart
        ? completedClaudeToolPart(existingToolPart, status, toolOutput, body, this.turnToolOptions(activeTurn))
        : null;
      if (completedToolPart) {
        activeTurn.toolPartsById.set(completedToolPart.id, completedToolPart);
      }
      this.emitConversation({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: activeTurn.sessionId ?? undefined,
        turnId: activeTurn.turnId,
        type: 'item.updated',
        payload: {
          itemId: block.tool_use_id,
          status,
          ...(completedToolPart?.statusText ? { statusText: completedToolPart.statusText } : {}),
          ...(typeof completedToolPart?.metadata?.displayTitle === 'string' ? { metadata: { displayTitle: completedToolPart.metadata.displayTitle } } : {}),
          output: toolOutput,
          body,
        },
      });
      this.emitClaudeFileActivity(activeTurn, block.tool_use_id, status);
      const tasks = this.taskPlansByAgentId.get(activeTurn.agentId);
      const output = message.type === 'user' ? message.tool_use_result : undefined;
      if (completedToolPart && tasks?.apply(completedToolPart, output ?? block.content,
        activeTurn.sessionId ?? activeTurn.agentId, activeTurn.turnId, new Date().toISOString())) {
        this.emitConversation({ agentId: activeTurn.agentId, provider: 'claude',
          providerSessionId: activeTurn.sessionId ?? undefined, turnId: activeTurn.turnId,
          type: 'turn.executionPlanUpdated', payload: { plan: tasks.plan } });
      }
    }
  }

  private emitToolInputDelta(activeTurn: ActiveClaudeTurn, index: number, partialJson: string): void {
    const streamedTool = activeTurn.streamedToolsByIndex.get(index);
    if (!streamedTool) {
      return;
    }

    streamedTool.inputJson += partialJson;
    const input = parseJsonObject(streamedTool.inputJson);
    if (this.handlePlanToolInput(activeTurn, streamedTool, input)) {
      return;
    }
    if (!streamedTool.emitted) {
      return;
    }

    if (!input) {
      this.emitConversation({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: activeTurn.sessionId ?? undefined,
        turnId: activeTurn.turnId,
        type: 'item.updated',
        payload: {
          itemId: streamedTool.id,
          statusText: JSON.stringify({ source: 'claude', action: 'prepare', phase: 'running', params: {} }),
        },
      });
      return;
    }

    this.emitClaudeToolPart(activeTurn, {
      type: 'tool_use',
      id: streamedTool.id,
      name: streamedTool.name,
      input,
    });
  }

  private emitClaudeToolPart(
    activeTurn: ActiveClaudeTurn,
    block: Extract<ClaudeSdkContentBlock, { type: 'tool_use' }>,
  ): void {
    const toolPart = claudeToolPart(block, this.turnToolOptions(activeTurn));
    const existing = activeTurn.toolPartsById.get(toolPart.id);
    activeTurn.toolPartsById.set(toolPart.id, toolPart);
    if (existing) {
      this.emitConversation({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: activeTurn.sessionId ?? undefined,
        turnId: activeTurn.turnId,
        type: 'item.updated',
        payload: claudeToolPartInputUpdate(toolPart),
      });
    } else {
      this.emitConversation({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: activeTurn.sessionId ?? undefined,
        turnId: activeTurn.turnId,
        type: 'item.started',
        payload: { toolPart },
      });
    }
    this.emitClaudeFileActivity(activeTurn, toolPart.id, 'running');
  }

  private emitClaudeFileActivity(
    activeTurn: ActiveClaudeTurn,
    itemId: string,
    status: ToolPart['status'],
  ): void {
    const toolPart = activeTurn.toolPartsById.get(itemId);
    if (!toolPart) {
      return;
    }
    const activity = claudeToolFileActivity(toolPart);
    if (!activity) {
      return;
    }
    const previous = activeTurn.fileActivitiesById.get(itemId);
    if (status === 'running' && previous?.path === activity.path && previous.action === activity.action) {
      return;
    }
    activeTurn.fileActivitiesById.set(itemId, activity);
    this.emit({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      threadId: claudeThreadId(activeTurn),
      turnId: activeTurn.turnId,
      type: 'workspace.fileActivityDetected',
      payload: {
        messageId: `assistant-${activeTurn.turnId}`,
        itemId,
        path: activity.path,
        action: activity.action,
        status,
      },
    });
  }

  private emitPermissionModeStatus(activeTurn: ActiveClaudeTurn, message: ClaudeSdkMessage): void {
    const messageRecord = message as Record<string, unknown>;
    const subtype = messageRecord.subtype;
    const permissionMode = messageRecord.permissionMode;
    if (subtype !== 'status' || typeof permissionMode !== 'string') {
      return;
    }

    this.emit({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      threadId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'conversation.modeUpdated',
      payload: {
        mode: permissionMode === 'plan' ? 'plan' : 'default',
        permission: permissionMode,
      },
    });
  }

  private emitPermissionRequest(activeTurn: ActiveClaudeTurn, request: ClaudePermissionRequest): void {
    if (request.kind === 'ask_user') {
      const payload: Extract<ClientRequest, { kind: 'ask_user' }> = {
        id: request.id,
        kind: 'ask_user',
        payload: {
          request: {
            itemId: request.id,
            questions: request.questions ?? [],
          },
        },
      };
      this.pendingRequestOwners.set(JSON.stringify([activeTurn.agentId, request.id]), activeTurn);
      this.emitConversation({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: activeTurn.sessionId ?? undefined,
        turnId: activeTurn.turnId,
        type: 'toolInput.requested',
        payload,
      });
      this.emit({
        agentId: activeTurn.agentId,
        type: 'agent.statusChanged',
        payload: {
          type: 'awaitingInput',
          reason: 'input',
          ...(request.questions?.[0]?.question ? { detail: request.questions[0].question } : {}),
        },
      });
      return;
    }
    const mcp = claudeMcpToolName(request.toolName);
    const payload: Extract<ClientRequest, { kind: 'confirm_tool' }> = {
      id: request.id,
      kind: 'confirm_tool',
      payload: {
        confirmation: {
          argumentsPreview: formatPermissionArguments(request),
          integrationId: mcp?.server ?? 'claude',
          integrationName: mcp?.server ?? 'claude',
          summary: permissionSummary(request),
          toolName: mcp?.tool ?? request.toolName,
          allowConversation: request.allowConversation,
          allowAlways: request.allowAlways,
        },
      },
    };
    this.pendingRequestOwners.set(JSON.stringify([activeTurn.agentId, request.id]), activeTurn);
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'approval.requested',
      payload,
    });
    this.emit({
      agentId: activeTurn.agentId,
      type: 'agent.statusChanged',
      payload: {
        type: 'awaitingInput',
        reason: 'approval',
        detail: payload.payload.confirmation.summary,
      },
    });
  }

  private shouldSuppressPlanTool(activeTurn: ActiveClaudeTurn, toolName: string): boolean {
    if (toolName === 'EnterPlanMode' || toolName === 'ExitPlanMode') {
      return true;
    }

    if (!activeTurn.planMode) {
      return false;
    }

    return toolName === 'ToolSearch' || toolName === 'Write';
  }

  private handlePlanToolBlock(
    activeTurn: ActiveClaudeTurn,
    block: Extract<ClaudeSdkContentBlock, { type: 'tool_use' }>,
  ): boolean {
    if (this.shouldSuppressPlanTool(activeTurn, block.name)) {
      const streamedTool = Array.from(activeTurn.streamedToolsByIndex.values()).find((tool) => tool.id === block.id) ?? {
        id: block.id,
        name: block.name,
        inputJson: '',
        emitted: false,
        planContent: '',
      };
      this.handlePlanToolInput(activeTurn, streamedTool, recordValue(block.input));
      return true;
    }

    return false;
  }

  private handlePlanToolInput(
    activeTurn: ActiveClaudeTurn,
    streamedTool: StreamedClaudeTool,
    input: Record<string, unknown> | null,
  ): boolean {
    if (streamedTool.name === 'EnterPlanMode') {
      return true;
    }

    if (streamedTool.name === 'ExitPlanMode') {
      const plan = typeof input?.plan === 'string' ? input.plan : '';
      if (plan.trim()) {
        this.emitProposedPlanCompleted(activeTurn, streamedTool.id, plan);
      }
      return true;
    }

    if (activeTurn.planMode && streamedTool.name === 'ToolSearch') {
      return true;
    }

    if (activeTurn.planMode && streamedTool.name === 'Write') {
      const content = isClaudePlanWriteInput(input) ? input.content : '';
      if (content) {
        this.emitProposedPlanContentDelta(activeTurn, streamedTool, content);
      }
      return true;
    }

    return false;
  }

  private emitProposedPlanContentDelta(
    activeTurn: ActiveClaudeTurn,
    streamedTool: StreamedClaudeTool,
    content: string,
  ): void {
    if (content === streamedTool.planContent) {
      return;
    }

    const delta = content.startsWith(streamedTool.planContent)
      ? content.slice(streamedTool.planContent.length)
      : content;
    streamedTool.planContent = content;
    if (!delta) {
      return;
    }

    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      threadId: claudeThreadId(activeTurn),
      turnId: activeTurn.turnId,
      type: 'turn.proposedPlanDelta',
      payload: {
        itemId: streamedTool.id,
        delta,
      },
    });
  }

  private emitProposedPlanCompleted(activeTurn: ActiveClaudeTurn, itemId: string, markdown: string): void {
    const normalizedMarkdown = markdown.trim();
    if (!normalizedMarkdown || activeTurn.completedPlanMarkdown === normalizedMarkdown) {
      return;
    }

    activeTurn.completedPlanMarkdown = normalizedMarkdown;
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      threadId: claudeThreadId(activeTurn),
      turnId: activeTurn.turnId,
      type: 'turn.proposedPlanCompleted',
      payload: {
        itemId,
        markdown: normalizedMarkdown,
      },
    });
  }

  /** What follows a turn the transport runs: its messages and requests reach the turn `getTurn` names. */
  private turnCallbacks(getTurn: () => ActiveClaudeTurn | null): Required<ClaudeTurnCallbacks> {
    return {
      onMessage: (message) => {
        const activeTurn = getTurn();
        if (activeTurn) this.handleSdkMessage(activeTurn, message);
      },
      onPermissionRequest: (request) => {
        const activeTurn = getTurn();
        if (activeTurn) this.emitPermissionRequest(activeTurn, request);
      },
      onPermissionCancelled: (requestId) => {
        const activeTurn = getTurn();
        if (activeTurn) this.cancelPermissionRequest(activeTurn, requestId);
      },
      onRequestUsage: (usage) => {
        const activeTurn = getTurn();
        if (!activeTurn?.sessionId || !activeTurn.observedAt) return;
        if (usage === null) {
          const wasComplete = activeTurn.requestCoverage === 'complete';
          activeTurn.requestCoverage = 'partial';
          if (wasComplete) this.emitUsage(activeTurn, 'usage');
          return;
        }
        const observation: RequestObservation = { ...usage, provider: 'claude', agentId: activeTurn.agentId,
          sessionId: activeTurn.sessionId, turnId: activeTurn.turnId };
        for (const listener of this.requestUsageListeners) { try { listener(observation); } catch { /* Numeric evidence must not change execution. */ } }
      },
    };
  }

  /**
   * Claude woke itself, for instance when a background job finished, and answers without a prompt. The answer is a turn of
   * the conversation that last ran in this session: it starts, shows what is said, and ends like any other.
   */
  private takeSelfStartedTurn(sessionId: string, handle: ClaudeTurnHandle): ClaudeTurnCallbacks | null {
    const agentId = [...this.liveSessionIdsByAgentId].find(([, id]) => id === sessionId)?.[0];
    const previous = agentId === undefined ? undefined : this.lastTurnsByAgentId.get(agentId);
    if (agentId === undefined || !previous || previous.sessionId !== sessionId || this.activeTurnsByAgentId.has(agentId) || !this.conversationReplicasByAgentId.has(agentId)) return null;
    const turnId = this.nextTurnId();
    const activeTurn: ActiveClaudeTurn = {
      agentId, cwd: previous.cwd, turnId, sessionId,
      ...(previous.transcriptFolder ? { transcriptFolder: previous.transcriptFolder } : {}),
      model: previous.model, reasoningEffort: previous.reasoningEffort, serviceTier: previous.serviceTier,
      handle, planMode: false, completed: false, interrupted: false,
      streamedText: '', streamedThinking: '', reasoningItems: 0, streamedToolsByIndex: new Map(), toolPartsById: new Map(), fileActivitiesById: new Map(),
      completedPlanMarkdown: null, compactionStarted: false, compactionCompleted: false,
      resolveStart: () => undefined, rejectStart: () => undefined, startResolved: true, announcedSessionId: sessionId,
      error: null,
    };
    this.activeTurnsByAgentId.set(agentId, activeTurn);
    this.lastTurnsByAgentId.set(agentId, activeTurn);
    this.emitConversation({ agentId, provider: this.provider, providerSessionId: sessionId, turnId, type: 'turn.started', payload: { turn: { id: turnId, provider: this.provider } } });
    this.emit({ agentId, type: 'agent.statusChanged', payload: { type: 'working' } });
    void handle.done
      .then(() => this.finishProcess(activeTurn))
      .catch((error: unknown) => this.failProcess(activeTurn, error));
    return this.turnCallbacks(() => activeTurn);
  }

  private resolveTurnStart(activeTurn: ActiveClaudeTurn, sessionId: string): void {
    activeTurn.sessionId = sessionId;
    this.liveSessionIdsByAgentId.set(activeTurn.agentId, sessionId);
    this.contextUsageSessionIdsByAgentId.set(activeTurn.agentId, sessionId);
    this.rebindConversationSession(activeTurn.agentId, sessionId);
    // Every message of a turn names its session; announce the conversation and its settings only when they change.
    if (activeTurn.announcedSessionId !== sessionId) {
      activeTurn.announcedSessionId = sessionId;
      activeTurn.announcedSettings = undefined;
      this.emit({
        provider: this.provider,
        type: 'provider.statusChanged',
        payload: {
          provider: this.provider,
          status: 'running',
          capabilities: this.getCapabilities(),
        },
      });
      this.emit({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: sessionId,
        type: 'agent.conversationAttached',
        conversationId: sessionId,
        payload: {},
      });
    }
    const settings = {
      ...(activeTurn.model ? { model: activeTurn.model } : {}),
      ...(activeTurn.reasoningEffort ? { reasoningEffort: activeTurn.reasoningEffort } : {}),
      serviceTier: activeTurn.serviceTier,
    };
    const announced = JSON.stringify(settings);
    if (activeTurn.announcedSettings !== announced) {
      activeTurn.announcedSettings = announced;
      this.emit({
        agentId: activeTurn.agentId, provider: this.provider, providerSessionId: sessionId,
        type: 'conversation.settingsUpdated',
        payload: { settings },
      });
    }
    if (!activeTurn.startResolved) {
      activeTurn.startResolved = true;
      activeTurn.resolveStart({
        providerSession: claudeProviderSession(sessionId, activeTurn.model, activeTurn.reasoningEffort, activeTurn.transcriptFolder),
        turnId: activeTurn.turnId,
      });
    }
  }

  private finishProcess(activeTurn: ActiveClaudeTurn): void {
    if (activeTurn.interrupted || activeTurn.completed) {
      return;
    }

    if (!activeTurn.startResolved) {
      activeTurn.rejectStart(new Error('Claude exited before reporting a session id.'));
      this.activeTurnsByAgentId.delete(activeTurn.agentId);
      return;
    }

    this.completeTurn(activeTurn);
    this.activeTurnsByAgentId.delete(activeTurn.agentId);
  }

  private failProcess(activeTurn: ActiveClaudeTurn, error: unknown): void {
    if (activeTurn.interrupted || activeTurn.completed) {
      return;
    }

    const normalizedError = normalizeProcessError(error);
    if (isClaudeAuthenticationError(normalizedError.message)) this.markAuthenticationFailed(activeTurn);
    if (!activeTurn.startResolved) {
      activeTurn.rejectStart(normalizedError);
    } else {
      this.failTurn(activeTurn, normalizedError);
    }
    this.activeTurnsByAgentId.delete(activeTurn.agentId);
  }

  private failTurn(activeTurn: ActiveClaudeTurn, error: Error): void {
    if (isClaudeAuthenticationError(error.message)) this.markAuthenticationFailed(activeTurn);
    activeTurn.error = error;
    this.emit({
      provider: this.provider,
      type: 'provider.statusChanged',
      payload: {
        provider: this.provider,
        status: 'error',
        detail: error.message,
      },
    });
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'error',
      payload: { message: error.message, ...(activeTurn.rateLimit ? { rateLimit: activeTurn.rateLimit } : {}) },
    });
    this.completeTurn(activeTurn);
  }

  private markAuthenticationFailed(activeTurn?: ActiveClaudeTurn): void {
    if (activeTurn?.authenticationFailed) return;
    if (activeTurn) activeTurn.authenticationFailed = true;
    this.emit({
      type: 'provider.authenticationChanged',
      payload: {
        kind: 'claude', connected: false,
        state: { loggedIn: false, configDirectory: claudeConfigDirectoryOverride() ?? null },
      },
    });
  }

  private emitUsage(turn:ActiveClaudeTurn,phase:ExecutionObservation['phase'],generation?:ExecutionObservation['generation']):void {
    if (!turn.observedAt || !turn.sessionId) return;
    const at=Date.now();
    const observation:ExecutionObservation={agentId:turn.agentId,sessionId:turn.sessionId,turnId:turn.turnId,provider:'claude',requestCoverage:turn.requestCoverage ?? 'partial',phase,at,model:turn.model,reasoningEffort:turn.reasoningEffort ?? null,serviceTier:turn.serviceTier ?? 'normal',...(phase!=='started' && phase!=='usage'?{durationMs:at-turn.observedAt,...(turn.consumption?{tokens:turn.consumption}:{})}:{})};
    if (generation) observation.generation = generation;
    for (const listener of this.usageListeners) { try { listener(observation); } catch { /* Observation must not change provider execution. */ } }
  }
  private completeTurn(activeTurn: ActiveClaudeTurn): void {
    if (activeTurn.completed) {
      return;
    }

    activeTurn.completed = true;
    this.emitUsage(activeTurn,activeTurn.interrupted ? 'interrupted' : activeTurn.error ? 'failed' : 'completed');
    this.resolvePendingRequests(activeTurn);
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'turn.completed',
      payload: { turn: { id: activeTurn.turnId, status: activeTurn.interrupted ? 'interrupted' : activeTurn.error ? 'failed' : 'completed' } },
    });
    this.emit({
      agentId: activeTurn.agentId,
      type: 'agent.statusChanged',
      payload: { type: 'idle' },
    });
  }

  private cancelPermissionRequest(activeTurn: ActiveClaudeTurn, requestId: string): void {
    const key = JSON.stringify([activeTurn.agentId, requestId]);
    if (this.pendingRequestOwners.get(key) !== activeTurn) return;
    this.pendingRequestOwners.delete(key);
    this.emitConversation({
      agentId: activeTurn.agentId,
      provider: this.provider,
      providerSessionId: activeTurn.sessionId ?? undefined,
      turnId: activeTurn.turnId,
      type: 'clientRequest.resolved',
      payload: { id: requestId },
    }, { kind: 'cancelled', reason: 'provider_cancelled' });
    this.resumeStatusAfterRequest(activeTurn);
  }

  private resumeStatusAfterRequest(activeTurn: ActiveClaudeTurn): void {
    if (this.activeTurnsByAgentId.get(activeTurn.agentId) === activeTurn && !activeTurn.completed
      && ![...this.pendingRequestOwners.values()].includes(activeTurn)) {
      this.emit({ agentId: activeTurn.agentId, type: 'agent.statusChanged', payload: { type: 'working' } });
    }
  }

  private resolvePendingRequests(activeTurn: ActiveClaudeTurn): void {
    for (const [requestId, owner] of this.pendingRequestOwners) {
      if (owner !== activeTurn) continue;
      this.pendingRequestOwners.delete(requestId);
      this.emitConversation({
        agentId: activeTurn.agentId,
        provider: this.provider,
        providerSessionId: activeTurn.sessionId ?? undefined,
        turnId: activeTurn.turnId,
        type: 'clientRequest.resolved',
        payload: { id: (JSON.parse(requestId) as [string, string])[1] },
      });
    }
  }

  private emit(event: ProviderEvent): void {
    const conversationId = event.conversationId ?? event.providerSessionId ?? event.threadId
      ?? (event.agentId ? this.liveSessionIdsByAgentId.get(event.agentId) : undefined);
    for (const listener of this.listeners) {
      listener(conversationId ? { ...event, conversationId } : event);
    }
  }

  private emitConversation(input: UnsequencedClaudeConversationEvent, resolution?: import('../../conversations/agent-request').AgentRequestOutcome): NonNullable<ClaudeHistoryLoadResult['frame']> {
    const revision = this.nextConversationRevision(input.agentId);
    const event = {
      ...input,
      seq: revision,
      occurredAt: input.occurredAt ?? new Date().toISOString(),
    } as ClaudeConversationEvent;
    const replica = this.conversationReplicasByAgentId.get(input.agentId);
    if (!replica) {
      throw new Error(`Claude conversation '${input.agentId}' has not been initialized.`);
    }
    replica.apply(event);
    let publishedEvent = event;
    if (input.type === 'message.delta' || input.type === 'message.userSubmitted' || input.type === 'item.started' || input.type === 'item.updated') {
      const snapshot = replica.getSnapshot();
      const itemId = input.type === 'item.started' ? input.payload.toolPart.id : input.type === 'item.updated' ? input.payload.itemId : null;
      const message = input.type === 'message.userSubmitted' ? input.payload.message
        : [...snapshot.messages].reverse().find((candidate) => candidate.role === 'assistant' && candidate.turnId === input.turnId
          && (!itemId || candidate.parts.some((part) => part.type === 'tool' && part.id === itemId)));
      const window = this.historyWindows.get(input.agentId);
      if (message && window) {
        const wasDeferred = window.isDeferred(message.id);
        const projected = window.project(message);
        if (projected !== message || wasDeferred) publishedEvent = { ...event, providerSessionId: snapshot.sessionId ?? undefined,
          type: input.type === 'message.userSubmitted' ? 'message.userSubmitted' : 'message.replaced', payload: { message: projected } };
      }
    }
    const frame: NonNullable<ClaudeHistoryLoadResult['frame']> = {
      agentId: input.agentId,
      provider: 'claude',
      type: 'claude.conversationEventReceived',
      seq: revision,
      occurredAt: event.occurredAt,
      payload: { revision, event: publishedEvent },
    };
    this.emit(frame);
    if (input.type === 'turn.completed') {
      const snapshot = replica.getSnapshot();
      const window = this.historyWindows.get(input.agentId);
      for (const message of snapshot.messages) {
        if (message.turnId !== input.turnId || !window?.isDeferred(message.id)) continue;
        const revision = this.nextConversationRevision(input.agentId);
        const update: ClaudeConversationEvent = { agentId: input.agentId, provider: 'claude', providerSessionId: snapshot.sessionId ?? undefined,
          seq: revision, occurredAt: event.occurredAt, type: 'message.replaced', payload: { message: window.project(message) } };
        // The server retains the full row; only the transport replica receives its preview.
        this.emit({ agentId: input.agentId, provider: 'claude', type: 'claude.conversationEventReceived', payload: { revision, event: update } });
      }
    }
    if (input.type === 'toolInput.requested' || input.type === 'approval.requested') {
      this.emit({
        agentId: input.agentId, provider: 'claude', type: 'agentRequest.created',
        payload: { request: requestFromClientRequest(withConfirmedItem(input.payload, replica.getSnapshot()), {
          conversationId: input.providerSessionId ?? replica.getSnapshot().sessionId ?? input.agentId,
          turnId: input.turnId,
        }) },
      });
    } else if (input.type === 'clientRequest.resolved') {
      this.emit({ agentId: input.agentId, provider: 'claude', type: 'agentRequest.resolved', payload: { id: input.payload.id, outcome: resolution ?? { kind: 'cancelled', reason: 'conversation_released' } } });
    }
    return frame;
  }

  private ensureConversationReplica(agent: Context): void {
    if (this.conversationReplicasByAgentId.has(agent.id)) return;
    this.resetConversationReplica(agent, claudeSessionId(agent), []);
  }

  private resetConversationReplica(
    agent: Context,
    sessionId: string | null,
    messages: Message[],
    taskPlan = new ClaudeTaskPlan(),
    turns: ClaudeConversationTurn[] = [],
    source?: import('./history-source').ClaudeHistorySource,
  ): void {
    this.taskPlansByAgentId.set(agent.id, taskPlan);
    const window = new ClaudeHistoryWindow(sessionId, messages, source);
    this.historyWindows.set(agent.id, window);
    const page = window.older();
    this.publishConversationSnapshot({
      agentId: agent.id,
      sessionId,
      activeTurnId: null,
      turnIds: turns.map(turn => turn.id),
      turns,
      messages: page.messages,
      answeredClientRequestIds: [],
      busy: false,
      historyLoading: false,
      historyState: { hasOlder: page.hasOlder, loadingOlder: false },
      contextUsage: agent.contextUsage ?? null,
      plan: taskPlan.plan ?? agent.plan ?? null,
      error: null,
    });
  }

  private rebindConversationSession(agentId: string, sessionId: string): void {
    const current = this.conversationReplicasByAgentId.get(agentId)?.getSnapshot();
    if (!current || current.sessionId === sessionId) return;
    const window = this.historyWindows.get(agentId);
    if (window?.sessionId === null) window.sessionId = sessionId;
    else if (window?.sessionId !== sessionId) this.historyWindows.set(agentId, new ClaudeHistoryWindow(sessionId));
    this.publishConversationSnapshot({ ...current, sessionId });
  }

  private publishConversationSnapshot(snapshot: ClaudeConversationSnapshot): void {
    const window = this.historyWindows.get(snapshot.agentId);
    let publishedSnapshot = snapshot;
    if (window) {
      publishedSnapshot = { ...snapshot, messages: window.reopen(snapshot.messages), historyState: { hasOlder: window.hasOlder, loadingOlder: false } };
      snapshot = { ...snapshot, historyState: publishedSnapshot.historyState };
    }
    const revision = this.nextConversationRevision(snapshot.agentId);
    this.conversationReplicasByAgentId.set(
      snapshot.agentId,
      createClaudeConversationReplica(snapshot),
    );
    this.emit({
      agentId: snapshot.agentId,
      provider: 'claude',
      type: 'claude.conversationSnapshotChanged',
      payload: { revision, snapshot: publishedSnapshot },
    });
  }

  private nextConversationRevision(agentId: string): number {
    const revision = (this.conversationRevisionsByAgentId.get(agentId) ?? 0) + 1;
    this.conversationRevisionsByAgentId.set(agentId, revision);
    return revision;
  }

  private nextTurnId(): string {
    this.turnCounter += 1;
    return `claude-turn-${Date.now().toString(36)}-${this.turnCounter}`;
  }

}

function claudeTurnParams(
  agent: Agent,
  prompt: string,
  options: SendPromptOptions,
  existingSessionId: string | null,
  configuration: ClaudePromptConfiguration = {},
): ClaudeTurnParams {
  const claudeOptions = options.providerOptions?.kind === 'claude' ? options.providerOptions : undefined;
  const defaults = agent.providerDefaults?.kind === 'claude' ? agent.providerDefaults : undefined;
  const restored = agent.providerSession?.kind === 'claude' ? agent.providerSession : undefined;
  // Saved settings start a conversation; one that already ran keeps the model it ran with, and only an explicit change is sent.
  const own = existingSessionId ? restored : undefined;
  const model = options.selection?.model ?? own?.model ?? defaults?.model ?? restored?.model ?? null;
  const restoredEffort = model === restored?.model ? restored?.reasoningEffort : undefined;
  const ownEffort = own?.model !== undefined && model === own.model ? own.reasoningEffort : undefined;
  const tier = options.selection?.serviceTier !== undefined ? options.selection?.serviceTier : defaults?.serviceTier;
  if (tier != null && !['normal', 'default', 'fast'].includes(tier)) throw new Error('Unsupported Claude service tier.');
  const mcpServerUrl = configuration.mcpServerUrl ?? null;
  return {
    ownerId: agent.id,
    cwd: configuration.cwd ?? claudeWorkingDirectory(agent),
    prompt: configuration.formatPrompt?.(prompt, options.content) ?? (options.content === undefined ? prompt : promptContentDispatchText(options.content, prompt)),
    sessionId: existingSessionId ?? undefined,
    title: configuration.title ?? agent.name?.trim() ?? 'Claude',
    model,
    effort: claudeEffort(options.selection?.reasoningEffort ?? ownEffort ?? defaults?.reasoningEffort ?? restoredEffort),
    fastMode: tier === 'fast',
    permissionMode: options.planMode ? 'plan' : claudeOptions?.permissionMode ?? defaults?.permission ?? null,
    appendSystemPrompt: configuration.appendSystemPrompt,
    mcpServerUrl,
    mcpServerName: configuration.mcpServerName,
    alwaysLoadMcpServers: configuration.alwaysLoadMcpServers,
    hostedMcpServerUrls: configuration.hostedMcpServerUrls ?? {},
    allowedTools: configuration.allowedTools ?? [],
    enabledMcpTools: configuration.enabledMcpTools,
    ...(options.attachments?.length ? { attachments: [...options.attachments] } : {}),
  };
}

function claudeEffort(value: string | null | undefined): ClaudeTurnParams['effort'] {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max'
    ? value
    : null;
}

function claudeSessionId(agent: Agent): string | null {
  return agent.providerSession?.kind === 'claude' ? agent.providerSession.conversationId : null;
}

function claudeProviderSession(
  sessionId: string,
  model?: string | null,
  reasoningEffort?: string | null,
  transcriptFolder?: string,
): ProviderSessionData {
  return {
    kind: 'claude',
    conversationId: sessionId,
    transport: 'stdio',
    ...(transcriptFolder ? { transcriptFolder } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function isClaudeToolUseBlock(block: ClaudeSdkContentBlock): block is Extract<ClaudeSdkContentBlock, { type: 'tool_use' }> {
  return block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string';
}

function isClaudeToolResultBlock(block: ClaudeSdkContentBlock): block is Extract<ClaudeSdkContentBlock, { type: 'tool_result' }> {
  return block.type === 'tool_result' && typeof block.tool_use_id === 'string';
}

function finalAssistantTextDelta(activeTurn: ActiveClaudeTurn, text: string): string {
  if (!activeTurn.streamedText) {
    return text;
  }

  if (text === activeTurn.streamedText) {
    activeTurn.streamedText = '';
    return '';
  }

  if (text.startsWith(activeTurn.streamedText)) {
    const suffix = text.slice(activeTurn.streamedText.length);
    activeTurn.streamedText = '';
    return suffix;
  }

  activeTurn.streamedText = '';
  return text;
}

function permissionSummary(request: ClaudePermissionRequest): string {
  const filePath = request.input.file_path ?? request.input.notebook_path ?? request.blockedPath;
  if (typeof filePath === 'string' && filePath.trim()) {
    if (request.toolName === 'Edit') return `${request.input.replace_all === true ? 'Replace all matches in' : 'Edit file'} ${filePath}?`;
    if (request.toolName === 'Write') return `Write file ${filePath}?`;
    if (request.toolName === 'NotebookEdit') return `Edit notebook ${filePath}?`;
  }
  return request.title ?? request.description ?? request.displayName ?? `Claude wants to use ${request.toolName}.`;
}

function formatPermissionArguments(request: ClaudePermissionRequest): string {
  const { input, toolName } = request;
  if (toolName === 'Edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return `Before:\n${input.old_string || '(empty)'}\n\nAfter:\n${input.new_string || '(empty)'}`;
  }
  if (toolName === 'Write' && typeof input.content === 'string') {
    return `New contents (replaces any existing file contents):\n${input.content || '(empty)'}`;
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return '[Unable to display tool arguments]';
  }
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return recordValue(parsed);
  } catch {
    return null;
  }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function claudeThreadId(activeTurn: ActiveClaudeTurn): string {
  return activeTurn.sessionId ?? activeTurn.agentId;
}

function isClaudePlanWriteInput(input: Record<string, unknown> | null): input is { file_path: string; content: string } {
  return typeof input?.file_path === 'string' &&
    (input.file_path.includes('/.claude/plans/') ||
      path.dirname(input.file_path) === path.join(claudeConfigDirectory(), 'plans')) &&
    typeof input.content === 'string';
}

function normalizeProcessError(error: unknown): Error {
  const rawMessage = error instanceof Error ? error.message : String(error);
  return new Error(normalizeClaudeErrorMessage(rawMessage));
}

function normalizeClaudeErrorMessage(message: string): string {
  const trimmedMessage = message.trim();
  if (isClaudeAuthenticationError(trimmedMessage)) {
    return 'Claude Code is not logged in. Open Claude Code and run /login, then try again.';
  }

  if (/spawn .*claude.*enoent/i.test(trimmedMessage) || /enoent/i.test(trimmedMessage)) {
    return 'Claude Code CLI was not found. Install Claude Code and make sure the claude command is available on PATH.';
  }

  return trimmedMessage || 'Claude failed to run.';
}

function isClaudeAuthenticationError(message: string): boolean {
  return /not logged in|authentication_failed|OAuth session expired and could not be refreshed/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The tool call a confirmation is about, so the request and its transcript tool part are shown once. */
function withConfirmedItem<R extends { id: string; itemId?: string }>(request: R, snapshot: ClaudeConversationSnapshot): R {
  if (request.itemId) return request;
  for (const message of snapshot.messages) for (const part of message.parts) {
    if (part.type === 'tool' && part.metadata?.confirmationRequestId === request.id) return { ...request, itemId: part.id };
  }
  return request;
}
