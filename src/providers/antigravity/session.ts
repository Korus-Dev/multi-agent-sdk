import { isDeepStrictEqual } from 'node:util';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AgentRequestResponse } from '../../conversations/agent-request';
import type { AntigravityConversationEvent, AntigravityConversationSnapshot } from '../../contracts/antigravity-conversation';
import { AcpRuntime } from './acp-runtime';
import { record } from '../../acp/acp-connection';
import { antigravityConversationDirectory, antigravityHome } from './runtime';
import { AcpTranscript } from './transcript';
import { permissionRequest } from './permissions';
import { handleAcpFileRequest } from './filesystem';
import { validateAcpSession } from './catalog';
import { AcpPromptJournal } from './prompt-journal';
import { acpConsumption, selectedModel } from './consumption';
import type { MessagePart, SubagentOperation } from '../../contracts/index';
import type { ExecutionObservation } from '../../contracts/usage';
import type { HarnessOptions } from '../../options';

type SessionOptions = {
  client?: { metadataDirectory?: string; trustedMcpServerName?: string; trustedMcpServerNames?: readonly string[] };
  runtimeOptions?: Partial<Parameters<typeof AcpRuntime.open>[0]>;
  agentId: string; cwd: string; home?: string; sessionId?: string;
  /** Child replay uses the registered parent as its workspace/catalog authority. */
  parent?: { sessionId: string; cwd: string };
  mcpServers: unknown[];
  presentToolCall?: HarnessOptions['presentToolCall'];
  tools?: boolean;
  promptTimeoutMs?: number | null;
  utilityMcpTools?: readonly {server: string; tools: readonly string[]}[];
  /** Not a user conversation: persist no prompts and hide it from history. */
  ephemeral?: boolean;
  changed(event: AntigravityConversationEvent): void;
  subagentOperationChanged?(operation: SubagentOperation): void;
  requestChanged?(event: AntigravityConversationEvent): void;
  closed?(error: Error): void;
  usage?(event: ExecutionObservation): void;
};
type PendingPermission = ReturnType<typeof permissionRequest> & { resolve(value: unknown): void };

/** One active turn owns completion and usage. Only an explicit steer may overlap its prompt. */
export class AcpSession {
  private runtime!: AcpRuntime;
  private transcript!: AcpTranscript;
  private initialization: unknown[] = [];
  private loading = true;
  private disposed = false;
  private interrupted = false;
  private promptSent = false;
  private active?: Promise<void>;
  private pendingSteer?: { response: Promise<unknown>; accept(): void; reject(error: unknown): void };
  // Serialize follow-ups behind the initial write, never behind the original prompt's completion.
  private steerTail: Promise<void> = Promise.resolve();
  private readonly pending = new Map<string, PendingPermission>();
  private config: Record<string, unknown> = {};
  private journal!: AcpPromptJournal;
  private planMarkdown?: string;
  private turnStartedAt = 0;
  private currentMode?: string;
  private readonly registeredServers: readonly string[];
  private constructor(private readonly options: SessionOptions) {
    this.registeredServers = options.mcpServers.flatMap(server => record(server) && typeof server.name === 'string' ? [server.name] : []);
  }

  static async open(options: SessionOptions): Promise<AcpSession> {
    const session = new AcpSession(options);
    try {
      session.runtime = await AcpRuntime.open({ ...options.runtimeOptions, cwd: options.cwd, home: options.home ?? options.runtimeOptions?.home, filesystem: options.tools !== false,
        onRequest: (method, params) => session.request(method, params),
        onNotification: (method, params) => session.notification(method, params),
        onClose: error => session.closed(error),
      });
      await session.runtime.authenticate();
      if (options.sessionId) await validateAcpSession(session.runtime.connection, options.parent?.sessionId ?? options.sessionId, options.parent?.cwd ?? options.cwd);
      const result = await session.runtime.connection.request(options.sessionId ? 'session/load' : 'session/new', {
        ...(options.sessionId ? { sessionId: options.sessionId } : {}), cwd: options.cwd, mcpServers: options.mcpServers,
        // ACP 1.4.2+ writes skills/system/run-workflow/SKILL.md into the workspace unless the tool is disabled.
        _meta: { antigravity: { disabledTools: ['run_workflow'] }, ...(options.tools === false ? { agy: { enabledTools: [] } } : {}) },
      }, 120_000);
      if (!record(result)) throw new Error('Invalid Antigravity session response.');
      const id = options.sessionId ?? result.sessionId;
      if (typeof id !== 'string' || !id || (result.sessionId !== undefined && result.sessionId !== id)) throw new Error('Antigravity session identity mismatch.');
      session.config = result;
      if (record(result.modes) && typeof result.modes.currentModeId === 'string') session.currentMode = result.modes.currentModeId;
      const home = options.home ?? options.runtimeOptions?.home ?? antigravityHome();
      session.journal = options.ephemeral ? await AcpPromptJournal.ephemeral(home, id, options.client?.metadataDirectory) : await AcpPromptJournal.open(home, id, options.client?.metadataDirectory);
      session.transcript = new AcpTranscript(options.agentId, id, home, event => {
        if (!session.loading) {
          options.changed(event);
          if (event.type === 'request.created' || event.type === 'request.resolved') options.requestChanged?.(event);
        }
      }, text => session.journal.display(text), options.presentToolCall, session.registeredServers);
      for (const params of session.initialization) session.update(params);
      session.initialization = [];
      session.transcript.finish('completed');
      session.loading = false;
      return session;
    } catch (error) { await session.close(); throw error; }
  }

  get snapshot(): AntigravityConversationSnapshot { return this.transcript.replica.getSnapshot(); }
  get configuration(): Record<string, unknown> { return this.config; }
  get sessionId(): string { return this.snapshot.sessionId; }
  get home(): string { return this.options.home ?? this.options.runtimeOptions?.home ?? antigravityHome(); }
  hasMcpServers(servers: unknown[]) { return isDeepStrictEqual(this.options.mcpServers ?? [], servers); }
  get isClosed(): boolean { return this.disposed; }
  get cwd(): string { return this.options.cwd; }
  /** The mode the session is in: a permission mode, or `plan` while it plans. */
  get mode(): string | undefined { return this.currentMode; }
  /** The modes this CLI offers; one that names none takes the modes every version has. */
  private get modes(): string[] {
    const offered = record(this.config.modes) && Array.isArray(this.config.modes.availableModes) ? this.config.modes.availableModes.flatMap(mode => record(mode) && typeof mode.id === 'string' ? [mode.id] : []) : [];
    return offered.length ? offered : ['default', 'accept-edits', 'plan'];
  }
  /**
   * The plan the last turn wrote. The CLI keeps a conversation's files, a plan among them, in its own folder; an
   * older one may hand the plan to the client to write instead.
   */
  async writtenPlan(): Promise<string | undefined> {
    if (this.planMarkdown) return this.planMarkdown;
    const directory = antigravityConversationDirectory(this.options.home ?? antigravityHome(), this.sessionId);
    const names = await readdir(directory).catch(() => [] as string[]);
    const written = (await Promise.all(names.filter(name => name.toLowerCase().endsWith('.md')).map(async name => {
      const file = path.join(directory, name);
      const modified = await stat(file).then(value => value.mtimeMs, () => 0);
      return { file, modified };
    }))).filter(candidate => candidate.modified >= this.turnStartedAt).sort((a, b) => b.modified - a.modified)[0];
    return written ? readFile(written.file, 'utf8').catch(() => undefined) : undefined;
  }

  prompt(text: string, content: unknown[] = [{ type: 'text', text }], parts: MessagePart[] = [], metadata?: import('../../contracts/index').Message['metadata']): { turnId: string; completion: Promise<void> } {
    if (this.disposed) throw new Error('Antigravity session is closed.');
    if (this.active) throw new Error('Antigravity is still finishing the previous turn. Queue the next prompt.');
    this.interrupted = false;
    this.promptSent = false;
    this.planMarkdown = undefined;
    this.turnStartedAt = Date.now();
    const turnId = this.transcript.start(text, parts, metadata);
    const wireText = record(content[0]) && typeof content[0].text === 'string' ? content[0].text : text;
    let startedAt: number | undefined;
    let outcome: "completed" | "failed" | "interrupted" = "failed";
    let tokens: ReturnType<typeof acpConsumption> = null;
    const observe = (
      phase: "started" | "completed" | "failed" | "interrupted",
    ) => {
      try {
        this.options.usage?.({
          provider: "antigravity",
          agentId: this.options.agentId,
          sessionId: this.sessionId,
          turnId,
          phase,
          at: Date.now(),
          model: selectedModel(this.config),
          tokens: phase === "started" ? null : tokens,
          // The ACP reports per-turn token totals for the selected model, not
          // billable request identities or the model/tier actually served.
          requestCoverage: "partial",
          requestCoverageReason: "acp-request-evidence-unavailable",
          ...(phase !== "started" && startedAt !== undefined
            ? { durationMs: Math.max(0, Date.now() - startedAt) }
            : {}),
        });
      } catch {
        /* Numeric observation must not change ACP execution. */
      }
    };
    this.steerTail = this.journal.append({ wireText, text, parts, ...(metadata ? { metadata } : {}) });
    const completion = this.steerTail.then(async () => {
      if (this.interrupted) return { stopReason: 'cancelled' };
      this.promptSent = true;
      startedAt = Date.now();
      observe('started');
      let response = this.send(content);
      for (;;) {
        const result = await response;
        if (!record(result) || typeof result.stopReason !== 'string') throw new Error('Invalid Antigravity turn completion.');
        const usage = acpConsumption(result.usage);
        if (usage) {
          if (!tokens) tokens = usage;
          else {
            for (const key of ['input', 'output', 'total', 'cacheRead', 'cacheWrite', 'reasoning'] as const) tokens[key] += usage[key];
          }
        }
        const steer = this.pendingSteer;
        if (!steer) {
          this.promptSent = false;
          return result;
        }
        // Antigravity can return the older request when a steer lands. The newer
        // request then owns the stream, including any subsequent permission calls.
        this.pendingSteer = undefined;
        response = steer.response;
        steer.accept();
      }
    })
      .then(result => {
        const status = this.interrupted || result.stopReason === 'cancelled' ? 'interrupted'
          : result.stopReason === 'end_turn' ? 'completed' : 'failed';
        outcome = status;
        this.transcript.finish(status, status === 'failed' ? `Antigravity stopped: ${result.stopReason}.` : undefined);
      }).catch(error => {
        this.pendingSteer?.reject(error);
        this.pendingSteer = undefined;
        outcome = this.interrupted ? 'interrupted' : 'failed';
        this.transcript.finish(this.interrupted ? 'interrupted' : 'failed', this.interrupted ? undefined : safeError(error));
      }).finally(() => {
        if (startedAt !== undefined) observe(outcome);
        this.cancelPermissions();
        if (this.active === completion) this.active = undefined;
      });
    this.active = completion;
    return { turnId, completion };
  }

  private send(prompt: unknown[]) {
    return this.runtime.connection.request('session/prompt', { sessionId: this.sessionId, prompt },
      this.options.promptTimeoutMs === undefined ? 30 * 60_000 : this.options.promptTimeoutMs);
  }

  // Steers are serialized. If the newer request returns first, it acknowledges
  // just the steer and the original prompt continues to own completion.
  private sendSteer(content: unknown[]) {
    const response = this.send(content);
    return new Promise<void>((accept, reject) => {
      const steer = { response, accept, reject };
      this.pendingSteer = steer;
      response.then(result => {
        if (this.pendingSteer !== steer) return;
        this.pendingSteer = undefined;
        if (record(result) && result.stopReason === 'end_turn') accept();
        else reject(new Error('Antigravity did not accept the steer.'));
      }, error => {
        if (this.pendingSteer !== steer) return;
        this.pendingSteer = undefined;
        reject(error);
      });
    });
  }

  steer(turnId: string, prepare: () => Promise<Parameters<AcpSession['prompt']>>, visible = true) {
    const admission = this.steerTail.then(async () => {
      const [text, content = [{ type: 'text', text }], parts = [], metadata] = await prepare();
      if (this.disposed || this.interrupted || !this.promptSent || this.snapshot.activeTurnId !== turnId) {
        throw new Error('Antigravity turn changed before steering.');
      }
      const response = this.sendSteer(content);
      const message = visible ? this.transcript.steer(text, parts, metadata) : undefined;
      try {
        await response;
      } catch (error) {
        if (message && this.snapshot.activeTurnId === turnId) {
          this.transcript.event({ type: 'message.upsert', payload: { message: { ...message, status: 'error' } } });
        }
        throw error;
      }
      const wireText = record(content[0]) && typeof content[0].text === 'string' ? content[0].text : text;
      // The provider already accepted the prompt. A presentation write failure must not invite a duplicate send.
      await this.journal.append({ wireText, text, parts, metadata, steer: true }).catch(() => {});
      return message?.id;
    });
    this.steerTail = admission.then(() => {}, () => {});
    return admission;
  }

  async interrupt(expectedTurnId?: string): Promise<void> {
    if (!this.active) return;
    if (expectedTurnId && expectedTurnId !== this.snapshot.activeTurnId) throw new Error('Antigravity turn changed before cancellation.');
    this.interrupted = true;
    this.cancelPermissions();
    if (this.promptSent) this.runtime.connection.notify('session/cancel', { sessionId: this.sessionId });
    const timer = setTimeout(() => { void this.runtime.close(); }, 5_000);
    try { await this.active; } finally { clearTimeout(timer); }
  }

  respond(response: AgentRequestResponse): void {
    if (response.agentId && response.agentId !== this.options.agentId) throw new Error('Antigravity request belongs to another agent.');
    const pending = this.pending.get(response.id);
    if (!pending) throw new Error('Antigravity request is no longer pending.');
    const result = pending.answer(response);
    this.pending.delete(response.id);
    this.transcript.event({ type: 'request.resolved', payload: { id: response.id, outcome: response.outcome } });
    pending.resolve(result);
  }

  async setModel(model: string): Promise<void> {
    this.assertIdle();
    const result = await this.runtime.connection.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: model });
    if (record(result)) this.config = { ...this.config, ...result };
  }

  async setMode(modeId: string): Promise<void> {
    this.assertIdle();
    if (!this.modes.includes(modeId)) throw new Error('Unsupported Antigravity permission mode.');
    if (modeId === this.currentMode) return;
    await this.runtime.connection.request('session/set_mode', { sessionId: this.sessionId, modeId });
    this.currentMode = modeId;
  }

  /** How hard the model thinks, where the selected model offers a choice. */
  async setReasoningEffort(level: string): Promise<void> {
    this.assertIdle();
    const result = await this.runtime.connection.request('session/set_config_option', { sessionId: this.sessionId, configId: 'thought_level', value: level });
    if (record(result)) this.config = { ...this.config, ...result };
  }

  async close(): Promise<void> {
    this.disposed = true;
    this.cancelPermissions();
    await this.runtime?.close();
    await this.active;
  }

  private assertIdle(): void {
    if (this.disposed || this.active) throw new Error('Antigravity session must be idle to change settings.');
  }

  private notification(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    if (!this.transcript) {
      if (this.initialization.length >= 50_000) throw new Error('Antigravity replay exceeds the supported history limit.');
      this.initialization.push(params); return;
    }
    this.update(params);
  }

  private update(params: unknown): void {
    if (!record(params) || params.sessionId !== this.sessionId || !record(params.update)) throw new Error('Antigravity update identity mismatch.');
    if (this.disposed) return;
    const operation = this.transcript.update(params.update, this.loading);
    if (operation) this.options.subagentOperationChanged?.(operation);
    if (params.update.sessionUpdate === 'config_option_update') this.config = { ...this.config, configOptions: params.update.configOptions };
    if (params.update.sessionUpdate === 'current_mode_update' && typeof params.update.currentModeId === 'string') this.currentMode = params.update.currentModeId;
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    if (!record(params) || !this.transcript || params.sessionId !== this.sessionId || this.disposed || this.loading) throw new Error('Antigravity client request is outside an active session.');
    if (method === 'session/request_permission' && this.options.utilityMcpTools) {
      if (!this.active || this.interrupted) return {outcome: {outcome: 'cancelled'}};
      const call = record(params.toolCall) ? params.toolCall : {};
      const meta = record(call._meta) ? call._meta : {};
      const mcp = record(meta.mcp) ? meta.mcp : {};
      const registered = call.kind === 'other' && meta.is_mcp_tool_call === true
        && this.options.utilityMcpTools.some(server => server.server === mcp.server && server.tools.includes(String(mcp.tool)));
      if (registered || meta.is_mcp_tool_call === true) {
        const option = registered && Array.isArray(params.options) ? params.options.find(value => record(value) && value.kind === 'allow_once') : undefined;
        return record(option) && typeof option.optionId === 'string' ? {outcome: {outcome:'selected', optionId:option.optionId}} : {outcome:{outcome:'cancelled'}};
      }
    }
    if (this.options.tools === false) {
      if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } };
      throw new Error('Tools are unavailable during text generation.');
    }
    if (method === 'session/request_permission') {
      if (!this.active) throw new Error('Antigravity permission request has no active turn.');
      if (this.interrupted) return { outcome: { outcome: 'cancelled' } };
      const client = this.options.client;
      const trusted = this.registeredServers.filter(name => name && (name === client?.trustedMcpServerName || client?.trustedMcpServerNames?.includes(name))
        && this.registeredServers.indexOf(name) === this.registeredServers.lastIndexOf(name));
      const pending = permissionRequest(params, trusted, this.registeredServers);
      if (pending.automaticResponse) return pending.automaticResponse;
      return new Promise(resolve => {
        this.pending.set(pending.request.id, { ...pending, resolve });
        this.transcript.event({ type: 'request.created', payload: { request: pending.request } });
      });
    }
    if (!this.active) throw new Error('Antigravity file request has no active turn.');
    const result = await handleAcpFileRequest(method, params, [this.options.cwd,
      antigravityConversationDirectory(this.options.home ?? antigravityHome(), this.sessionId)]);
    if (method === 'fs/write_text_file' && typeof params.path === 'string' && /^(?:PLAN|implementation_plan)\.md$/i.test(path.basename(params.path)) && typeof params.content === 'string') this.planMarkdown = params.content;
    return result;
  }

  private closed(error: Error): void {
    this.disposed = true;
    this.cancelPermissions();
    this.transcript?.finish(this.interrupted ? 'interrupted' : 'failed', this.interrupted ? undefined : safeError(error));
    this.options.closed?.(error);
  }

  private cancelPermissions(): void {
    for (const [id, pending] of this.pending) {
      this.transcript?.event({ type: 'request.resolved', payload: { id, outcome: { kind: 'cancelled' } } });
      pending.resolve({ outcome: { outcome: 'cancelled' } });
    }
    this.pending.clear();
  }
}

function safeError(error: unknown): string { return error instanceof Error ? error.message : 'Antigravity turn failed.'; }
