import type { ProviderSessionData } from './contracts';
import type { HarnessDiagnostic } from './diagnostics';
import type { HarnessMcpEndpoint, HarnessMcpServer } from './generation';
import type { HarnessContext, ModelOption } from './consumer-types';
import type { PromptPart } from './contracts/prompt';

/** Where and how to start a provider's command-line runtime. */
export type HarnessLaunch = { command?: string; env?: Record<string, string | undefined> };

export type HarnessLogLevel = 'debug' | 'info' | 'warn';
export type HarnessLog = (level: HarnessLogLevel, component: string, message: string, details?: Record<string, unknown>) => void;

/** One finished request to a provider runtime, for apps that trace latency. */
export type HarnessRequestRecord = { id: number | string; method: string; outcome: 'ok' | 'error' | 'timeout'; startedAt: number; durationMs: number };

/** What the app adds to a conversation when it starts or resumes. */
export type HarnessConversationConfig = {
  /** Provider configuration keys, as the provider's own settings file names them. */
  config?: Record<string, string | number | boolean>;
  developerInstructions?: string;
};

/** An MCP tool call, as the app is asked to title it. */
export type McpToolCall = {
  /** Host agent ID of the owning session, when known. */
  agentId?: string;
  /** Turn owning the call, including when presenting an earlier message. */
  turnId?: string;
  server: string;
  tool: string;
  input: unknown;
  /** What the tool returned. Absent while the call is running. */
  result?: unknown;
  state: 'running' | 'completed' | 'failed';
};

export type HarnessOptions = {
  /** Identity the provider sees. `title` is the display name; `entrypoint` and `clientApp` label embedded Claude sessions. */
  client: { name: string; title?: string; version?: string; metadataDirectory?: string; temporaryDirectory?: string; entrypoint?: string; clientApp?: string };
  /** Provider home. When set the provider runs against it instead of the user's standard home. */
  home?: string;
  stateDirectory?: () => string;
  /** `planMode` is true when the provider needs the plan-only rule spelled out in its instructions. */
  instructions?: (context: HarnessContext, options: { planMode: boolean }) => string | undefined;
  /** Resolve the complete catalog for this prompt. Setup and plain prompts may omit content. */
  mcpServers?: (context: HarnessContext, content?: readonly PromptPart[]) => readonly HarnessMcpEndpoint[];
  formatPrompt?: (prompt: string, content: readonly PromptPart[] | undefined) => string;
  /**
   * Whether a plugin mention names a plugin the app provides itself, such as one it adds to its own suggestions. The
   * harness knows nothing of that plugin, so its mention is never sent as one of the harness's own plugins: it reaches
   * the model through the prompt text, which `formatPrompt` shapes, and stays in the stored message.
   */
  isAppPlugin?: (pluginId: string) => boolean;
  /**
   * Titles an MCP tool call the way the app wants it shown. It is asked when the call starts and again when it ends, with
   * what the tool was called with and returned as the harness reported it, and a string it returns becomes the call's
   * `metadata.displayTitle`. Returning nothing leaves the call as the harness described it. Only MCP tools are asked about.
   * The hook belongs to the host app and sees the call unfiltered.
   */
  presentToolCall?: (call: McpToolCall) => string | undefined;
  /** The app's own MCP server. Its tools run without a permission prompt. */
  trustedMcpServerName?: string;
  /** Additional app-owned MCP servers with the same trust as the primary server. */
  trustedMcpServerNames?: readonly string[];
  log?: HarnessLog;
  onDiagnostic?: (record: HarnessDiagnostic) => void;
  /** Rejects or rewrites the MCP servers a text generation may use. */
  generationMcpServers?: (servers: unknown) => readonly HarnessMcpServer[];

  codex?: {
    launch?: HarnessLaunch;
    /** `key=value` overrides for every conversation, in order. */
    config?: readonly string[];
    /** Per-conversation additions, evaluated each time a conversation starts or resumes. */
    conversationConfig?: (context: HarnessContext, scope?: { mcpServerUrl?: string }) => HarnessConversationConfig | Promise<HarnessConversationConfig>;
    defaultModel?: { model: string; reasoningEffort?: string };
    /** Codex may read the workspace but never write to it or ask for approval. */
    readOnly?: boolean;
    /** Whether the conversation title follows the session name. */
    syncTitle?: (context: HarnessContext) => boolean;
    /** Sessions to keep alive for a context, such as reviewers. */
    retainedSessions?: (context: HarnessContext) => readonly ProviderSessionData[];
    imageModel?: (models: readonly ModelOption[]) => { model: string; reasoningEffort?: string };
    onRequestSettled?: (record: HarnessRequestRecord) => void;
  };
  claude?: {
    launch?: (command: string | undefined, env: NodeJS.ProcessEnv | undefined) => { command?: string; env: NodeJS.ProcessEnv };
    disallowedTools?: readonly string[];
    /** Decides a tool call before the consumer is asked. Return nothing to let it through to a permission request. */
    decideTool?: (tool: string, input: Record<string, unknown>) => { behavior: 'deny'; message: string } | undefined;
  };
  cursor?: {
    command?: () => string | null;
    /** Interrupt and resend when the person steers a running turn. */
    steeringFallback?: () => boolean;
  };
  antigravity?: {
    /** The Antigravity CLI to run, in place of the `agy` found on the machine. */
    command?: string;
  };
};

/** Options every harness takes, without any provider's own block. */
export type SharedHarnessOptions = Omit<HarnessOptions, import('./contracts/shared').HarnessProvider>;
/** Options for one harness: the shared options plus that provider's own block. A provider union accepts each of its blocks. */
export type HarnessOptionsFor<P extends import('./contracts/shared').HarnessProvider> = SharedHarnessOptions & Pick<HarnessOptions, P>;
