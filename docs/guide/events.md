# State and events

`readSession(session)` returns the session's current state: messages, turns, pending requests, title, plan, goal and settings, in the same shape for every provider. Subscribe with `onEvent` to keep a view up to date. The function it returns removes the listener.

A message is a list of parts in the order they were written: text, tool calls, questions, media and reasoning. A `reasoning` part holds text the agent wrote as thinking, such as Codex's reasoning summaries or the narration Claude writes in a thinking block. Show it inline with the parts around it. Thinking an agent keeps hidden has no text and produces no part. A reasoning part grows as it streams, and a patch carries only the text that was added.

Keep `text` parts with `phase: 'partial_answer'` visible in conversation order as work continues. For example, Codex can answer a follow-up question while a command is running. The reply stays in the transcript alongside the closing answer. To show a time beside a reply, format its own `deliveredAt` in the reader's time zone. Leave the time blank when it is absent. Several replies can share a message, so its `createdAt` can be much earlier. For a turn restored as a summary, call `loadTurnHistory(session, turnId)` to read the earlier replies. Show an answer field only for an input request.

| Event | Use |
| --- | --- |
| `session.changed` | Render the session from its full state. |
| `session.patch` | Apply the same change as a small revisioned patch, to keep a copy of the state somewhere else. |
| `turn.started` / `turn.completed` | Follow a turn from start to end, with its status and error. |
| `turn.output` | Know a turn has started producing output. |
| `tool.updated` | Show a tool call, once per status. |
| `diff.updated` / `file.activity` | Show what the turn changed and which files it touched. |
| `session.error` | Show an error the conversation reported. |
| `request.created` / `request.resolved` | Present or retire an approval or a question. |
| `status.changed` | Show whether the session is idle, working, or waiting on an approval or an answer. |
| `plan.readyForReview` | Present a plan the provider wrote for review. |
| `recovery.required` | Reload the conversation with `loadConversation` before rendering further changes. |
| `usage.observed` / `requestUsage.observed` | Record what a turn or a request consumed. |

Render tool calls from the message parts in session state. A tool part can supply a display title in `metadata.displayTitle` or a structured status in `statusText`. Preserve the punctuation in those labels and their command targets. Antigravity reports semantic statuses for recognized native operations. Direct MCP calls with an unresolved server still report their execution state, and a server identity is supplied when it can be resolved.

Antigravity filters routine schema reads for registered MCP servers before publishing tool activity. Render the remaining reads as reported, including failed reads and project files that share a schema filename.

When titling MCP calls with `presentToolCall`, use `call.agentId` and `call.turnId` together to identify the owning turn. A snapshot can include earlier turns. If either ID is missing, use only the current call. Cursor and Antigravity can reconstruct turn IDs during replay, so treat them as local to the loaded conversation.

Antigravity reports parent-side delegation as a tool part with `kind: 'subagent'`. Use `subagent.operationChanged` for the invocation status and `subagent.activityChanged`, `subagent.identityChanged`, and `subagent.statusChanged` to populate the child list from provider records. Those records are also discovered when the parent is reopened. An idle checkpoint can occur while a child is working. The SDK uses the child's persisted final response, error, or interruption to report terminal status.

Antigravity's prompt completion can report usage for the prompted session. Input includes cached reads in SDK observations, and output includes reasoning. Delegated workers have their own sessions and their token usage is outside the parent observation.

Use `readConversationUsage(conversationId)` when `persistedUsage` is available to include delegated and background work in your app's token accounting. Repeated reads return replacement counters for each native execution, identified by its session and execution IDs.

Session and provider updates such as `conversation.settingsUpdated` and `agent.conversationAttached` arrive in the same stream, in the same shape for every provider.

Sending a prompt and finishing a turn are separate: `sendPrompt` resolves when the provider accepts the prompt. Follow the turn with `run`, or match `turn.completed` against the admission's `turnId`.

The harness ignores repeated and older native conversation revisions. After a gap, it emits `recovery.required` and continues reporting new activity once per revision while the transcript awaits a fresh snapshot.

Unknown usage, model, token, request and cost information stays unknown. Do not treat missing accounting as zero.

Use `harness.getCapabilities(session)` to decide which actions to offer. An operation a provider does not support rejects with `HarnessUnsupportedError`.

## Keep a copy of a session elsewhere

To show a session in another process, such as a browser window or a phone, send it a snapshot once and patches afterwards. Each patch carries only what changed: streamed text arrives as the text that was added.

On the side that owns the harness:

```ts
send({ snapshot: harness.readSessionSnapshot(session) });
harness.onEvent(event => {
  if (event.type === 'session.patch' && event.session === session) send({ patch: event.patch });
});
```

On the side that renders it, with no Node dependency:

```ts
import { applySessionPatch, SessionPatchGapError } from '@korus-dev/multi-agent-sdk/contracts';

let copy = received.snapshot;
function onPatch(patch) {
  try {
    copy = applySessionPatch(copy, patch);
  } catch (error) {
    if (!(error instanceof SessionPatchGapError)) throw error;
    requestSnapshot(); // A patch was missed: start again from a fresh snapshot.
  }
  render(copy.state);
}
```

Snapshots and patches are plain JSON. A patch applies only to the revision before it; `applySessionPatch` throws `SessionPatchGapError` when one was missed and `SessionPatchInvalidError` when a patch is not a valid change, and in both cases a fresh snapshot is the way forward.
