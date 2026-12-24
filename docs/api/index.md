# API reference

## Entry points

| Import | Contract |
| --- | --- |
| `@korus-dev/multi-agent-sdk` | `createHarness`, `HarnessUnsupportedError`, `TypedEventBus`, `TtlCache` and the public types |
| `/prompt` | Pure prompt authoring helpers for browser consumers. |
| `/runtime` | Node helpers that find a provider's executable and build the search path it runs with. |
| `/testing` | Harnesses over scripted providers, for testing an application without a real provider. |
| `/contracts` | Capability tables, session patches, guards and data helpers with no Node dependencies, for code that runs in a browser. |
| `/codex`, `/claude`, `/cursor`, `/antigravity` | That provider's own types, for apps that deliberately read provider-specific detail. |

Paths in this table are appended to `@korus-dev/multi-agent-sdk`. An explicit exports map resolves the root and extensionless subpaths directly into the published build. Use root `import type` declarations for public types.

```ts
import { createHarness } from '@korus-dev/multi-agent-sdk';
import type { HarnessEvent } from '@korus-dev/multi-agent-sdk';
import { normalizePromptContent } from '@korus-dev/multi-agent-sdk/prompt';
```

Browser code imports from `/contracts`, which loads no provider code or Node modules:

| Group | Exports |
| --- | --- |
| Session patches | `applySessionPatch`, `SessionPatchGapError`, `SessionPatchInvalidError` |
| Capabilities | `codexHarnessCapabilities`, `claudeHarnessCapabilities`, `cursorHarnessCapabilities`, `antigravityHarnessCapabilities` |
| Providers | `harnessProviders`, `isHarnessProvider` |
| Conversation identity | `sessionConversationId`, `sessionConversationRef`, `sessionHasConversation`, `conversationSessionData`, `conversationRefId`, `sameConversationRef`, `isProviderSessionData`, `isProviderConversationRef` |
| Subagents | `subagentRef`, `subagentOfRef` and the `subagent*` kind and status lists |
| Requests | `AgentRequest` conversions such as `requestFromClientRequest` and `clientResponseFromAgentResponse` |
| Safety and tools | `isProviderSafetyReview`, `providerSafetyBlockMessage`, `toolOutputText` |

## Shared contracts

The common application API is `Harness`, created by `createHarness`. Every provider (Codex, Claude, Cursor, Antigravity) is reached through it.
Shared contracts are provider-neutral: `Message`, `MessagePart`, `AgentRequest`,
`AgentRequestResponse`, `ProviderApprovalRequest`, `ProviderApprovalDecision`, `Turn`,
`PromptPart`, `PromptReferenceAttachment` and `ModelOption`.
Codex's own message and request shapes are available as `CodexConversationMessage` and
`CodexClientRequest` from `/codex`, for apps that read Codex snapshots and events.

`TtlCache` and its `TtlCacheOptions`, `TtlCacheRecord`, `TtlCacheScheduler`,
`TtlCacheTimer` and `TtlCacheEvictionContext` types are available from the root.
The caller supplies cache identity, eviction policy and cleanup callbacks.

## Factory

`createHarness(provider, options): Harness`

Providers are `codex`, `claude`, `cursor`, and `antigravity`. `options.client.name` is required. Optional fields include `home`, `stateDirectory`, context-dependent `instructions` and `mcpServers`, `formatPrompt`, `isAppPlugin`, `presentToolCall`, and named provider options. `isAppPlugin(id)` says which plugin mentions name a plugin the app provides itself: such a mention is never sent to the harness as one of its own plugins, and reaches the model through the prompt text. `presentToolCall({ server, tool, input, result, state, agentId, turnId })` lets the app title its own MCP tool calls: it is asked when a call starts and when it ends, with the input and result as the harness reported them, and a string it returns becomes the call's `metadata.displayTitle`. Native provider configuration remains in those named options rather than becoming generic policy.

The optional `agentId` identifies the host session’s agent and `turnId` identifies the call’s own turn. On replay, use the IDs of the message being presented. Older calls can lack a turn ID. These fields are available to the callback only and do not change stored messages or events.

`mcpServers(context, content?: readonly PromptPart[])` returns the complete catalog for each ordinary prompt. Setup and history loads can call it without content. `trustedMcpServerNames?: readonly string[]` adds exact, app-owned names to `trustedMcpServerName`. Each trusted server can run tools without prompting. Reserve those names for endpoints the app controls.

`HarnessMcpEndpoint` and `HarnessMcpServer` accept `alwaysLoad?: boolean` for conversation, scoped, and text generation servers. Set it to `true` to request upfront tool definitions. Omit it or use `false` to keep native defaults. `getCapabilities(session).mcpAlwaysLoad` reports whether the adapter forwards the hint. Callers can pass it regardless of that flag.

Antigravity uses `presentToolCall` when its updates identify the MCP server and tool. The hook receives the reported tool arguments when available.

Antigravity omits native `read_file` calls whose initial absolute `Path` matches `<home>/antigravity-cli/mcp/<registered-server>/<tool>.json` from transcript parts and tool activity. This includes explicit reads of those same schema files. Failed reads remain visible. Replays use the servers registered for that load, so history opened without registrations retains the reads.

Each provider runs the CLI installed on the machine. To use another executable, name it in that provider's options: `cursor.command`, `antigravity.command`, or `claude.launch`.

Use `createHarness('cursor', options)` for both Grok Build and legacy Cursor. `cursor.command` can select an explicit installation. The runtime helper `cursorVersion` returns a sortable numeric key for supported version formats and `null` for unknown formats. Unified 2.x builds sort after date-based Cursor builds.

## Harness operations

| Group | Methods |
| --- | --- |
| Session lifecycle | `open`, `readSession`, `readSessionSnapshot`, `syncSession`, `updateDefaults`, `release`, `close` |
| Restoration | `getSessionData`, `restoreSession`, `getConversationRef`, `getRefData`, `restoreRef` |
| Runtime and account | `getRuntimeStatus`, `authenticate`, `getAccountRateLimits`, `getBankedResets`, `useBankedReset`, `getCapabilities`, `getProviderCapabilities` |
| Catalogs | `listModels`, `listSkills`, `listPlugins` |
| Prompting | `run`, `sendPrompt`, `steerPrompt`, `interrupt`, `continueInterruptedTurn`, `respondToRequest`, `setPermission`, `handlePromptCommand`, `preparePromptOptions` |
| History | `listConversations`, `resumeConversation`, `loadConversation`, `loadOlderHistory`, `loadTurnHistory`, `readConversationMessages`, `readConversationSummary`, `readConversationImage`, `readConversationContent`, `readConversationUsage`, `reconcileConversations` |
| Conversations and turns | `setConversationTitle`, `archiveConversation`, `deleteConversation`, `setConversationStorage`, `forkConversation`, `deleteTurn`, `editTurn`, `retryTurn` |
| Goals and reviews | `setGoal`, `clearGoal`, `startReview` |
| Scoped work and generation | `openScope`, `executeScopedPrompt`, `disposeScopedSession`, `generateText`, `generateImage` |
| Realtime and remote control | `startRealtime`, `getRemoteControl`, `setRemoteControl`, `startDevicePairing`, `checkDevicePairing`, `listPairedDevices`, `revokePairedDevice` |
| Events | `onEvent` returns an unsubscribe function |

`loadConversation(session): Promise<boolean>` rejects with `ConversationNotFoundError` (code `CONVERSATION_NOT_FOUND`) when the provider confirms that stored history is missing. Import the class from the package root or match the code across process boundaries. A `false` result alone does not establish absence.

`deleteConversation(session): Promise<void>` requires `conversationDelete`. Claude Code accepts a repeat deletion when the transcript is already absent. Permission failures and other deletion errors reject the promise.

`readConversationImage(session, { contentId: string }): Promise<string>` returns a complete base64 data URL for a current image. The 24 MiB limit includes the prefix. Supported image MIME subtypes are AVIF, BMP, GIF, HEIC, HEIF, JPEG, JPG, PNG and WebP. The read rejects unavailable references, non-image content and images outside these limits. Both this method and `readConversationContent(session, { contentId, offset })` use the `conversationContent` capability. The latter returns up to 64 KiB of content bytes per call as base64, with `totalBytes` and `nextOffset` (null at the end).

Every session operation takes a handle owned by that harness. Every optional operation has a capability flag; an operation a provider does not support rejects with `HarnessUnsupportedError`. `run` returns a `Run`: its `events` and a `result` that settles when the turn ends. `sendPrompt` returns `Admission`, independently of terminal turn status. `executeScopedPrompt` returns only the turn's final answer as text. Request responses carry an ID and an explicit decision, answers, or cancellation outcome.

## Capabilities

Antigravity supports native steering through ACP. `steerPrompt` and `run.steer` target the active turn, retain its settings, and return its turn ID. A visible steer has its own message ID and `kind: 'steer'`. The turn stays active across overlapping prompts and reports usage once when the last prompt settles. An idle session rejects steering.

Cursor offers steering when `cursor.steeringFallback` returns `true`. It interrupts the running turn and sends the instruction as a new turn. With the fallback disabled, `getCapabilities(session).steerPrompt` is false and `steerPrompt` rejects with `HarnessUnsupportedError` before loading a stored conversation.

`getCapabilities(session)` says what the session's harness supports, in the same shape for every provider. Among the fields:

| Field | Meaning |
| --- | --- |
| `permissions` | The provider's own permission modes, each `{ id, dangerous? }`. `defaults.permission` holds one of them and `setPermission` changes it. |
| `folderScopedConversations` | Whether conversations belong to a working folder, so their references carry a `folder`. |
| `subagentTranscripts` | `'inline'`, `'separate'` or `'none'`: where a subagent's transcript can be read. |
| `login` | The managed login methods `authenticate` can start. |
| `workPhases` | Text parts can carry `commentary` for progress, `partial_answer` for a reply during a turn, or `final_answer` for a closing answer. When phases are absent, the app groups the turn's work itself. A text part's optional `deliveredAt` is the ISO 8601 UTC time the harness reported for that reply. |
| `turnHistory` | Turns can arrive as summaries, and `loadTurnHistory` loads one turn's full items. |

Antigravity exposes parent-side `spawnAgent` calls through `subagent.operationChanged`. It discovers child identities and statuses independently from the provider's local records. `subagentRef(parent, childId)` addresses a registered child for read-only transcript access.

When `getProviderCapabilities().persistedUsage` is true, `readConversationUsage(conversationId)` reads available `PersistedExecutionUsage` records for the root and its workers. Each record contains a native session ID and execution ID, a start time in epoch milliseconds, whether a user prompt started the execution, and normalized token counts. A later read can contain more counts for the same execution. Use the session and execution IDs together when storing the records. An empty result indicates unavailable evidence.

## Conversation identity and account

Session data and conversation references name the conversation `conversationId` on every harness; Claude session data may also carry `transcriptConversationId`. `authenticate` returns `account`, the signed-in account for every harness:

```ts
type Account = { kind: 'subscription' | 'apiKey' | 'cloud'; email?: string; plan?: string; team?: string };
```

See the [consumer contract](../consumer-contract.md) for detailed lifecycle rules and the published declarations for exact parameter/result types. Guides cover [state/events](../guide/events.md), [sessions](../guide/sessions.md), and [tools](../guide/tools.md).
