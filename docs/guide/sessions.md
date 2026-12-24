# Sessions and history

`Session` and `ConversationRef` are opaque handles owned by one harness. Do not construct them, inspect their fields, or pass them to another harness. `open` copies your context; IDs must be unique within the harness.

## Follow up during a turn

Let the sender choose for each message. To steer, check `harness.getCapabilities(session).steerPrompt` and call `run.steer(text)` while the run is active. For a queued message, keep it in the app until the run finishes and then start a new turn. A normal send during an active Antigravity turn is rejected.

```ts
const run = harness.run(session, 'Review the recent changes.')
await run.admission
if (harness.getCapabilities(session).steerPrompt) {
  await run.steer('Focus on compatibility with older clients.')
}
const result = await run.result
if (result.status === 'completed') {
  await harness.run(session, 'Summarize the review.').result
}
```

If a steer fails because the turn already ended, keep the message available for the sender to retry.

## Restore a conversation

After the conversation has started or loaded, capture detached restoration data:

```ts
const sessionData = harness.getSessionData(session);
const ref = harness.getConversationRef(session);
const refData = ref ? harness.getRefData(ref) : null;
// Save these objects using your application's storage policy.
```

In a fresh harness for the same provider and home, handle confirmed absence separately so the user can still retry temporary failures. The [restore example](https://github.com/Korus-Dev/multi-agent-sdk/blob/main/examples/restore.ts) reads the saved session from a JSON file.

```ts
import { ConversationNotFoundError } from '@korus-dev/multi-agent-sdk';

const restored = nextHarness.restoreSession({ id: 'main', folder: projectFolder }, sessionData);
try {
  await nextHarness.loadConversation(restored);
} catch (error) {
  if (!(error instanceof ConversationNotFoundError)) throw error;
  console.log('Chat no longer available');
}
```

`restoreSession` and `syncSession` copy the conversation identity. Editing the saved object later leaves the open session on its original conversation. When your app changes the stored binding, pass the new data explicitly.

```ts
nextHarness.syncSession(restored, { data: updatedSessionData.data });
```

Loading reads the provider's current state. A prompt, steer or continue on a restored or newly bound conversation loads its history first. If the read fails, the harness rejects the operation before sending anything.

Restoration data includes provider IDs and paths. Store it privately and associate it with the provider home it came from. Your app owns serialization and storage, including durable copies of attachments.

### One name for the conversation

Session data and conversation references name the conversation `conversationId` on every harness, so storage and lookup code is the same for all of them. The `/contracts` helpers read it without interpreting provider detail:

```ts
import { sameConversationRef, sessionConversationId, sessionConversationRef } from '@korus-dev/multi-agent-sdk/contracts';

const id = sessionConversationId(sessionData.data);
const sessionRef = sessionConversationRef(sessionData.data, projectFolder);
const listed = refData ? sameConversationRef(sessionRef, refData.data) : false;
```

Claude can keep a conversation's transcript under another ID than the one it continues. Its session data then also carries `transcriptConversationId`, and `sessionConversationRef` already points at that transcript.

Two capabilities describe how conversations are stored:

| Capability | Meaning |
| --- | --- |
| `folderScopedConversations` | `true` when conversations belong to a working folder, so their references carry a `folder`. `false` when one conversation list spans all folders. |
| `subagentTranscripts` | Where a subagent's transcript can be read: `'inline'` inside its parent conversation, `'separate'` as a conversation of its own, or `'none'` when the provider keeps none. |

`subagentRef` and `subagentOfRef` follow `subagentTranscripts` for you:

```ts
import { subagentRef } from '@korus-dev/multi-agent-sdk/contracts';

if (refData) {
  const subagent = subagentRef(refData.data, subagentId); // null when the provider keeps no subagent transcripts
  if (subagent) await harness.readConversationMessages(session, harness.restoreRef({ provider: refData.provider, data: subagent }));
}
```

## Browse and resume

`listConversations(session, input?)` returns summaries with opaque refs. Pass a returned ref to `resumeConversation(session, { ref, storageState })`. Preserve the summary's active/archived storage state when choosing that argument.

Codex lists non-archived conversations by default, across working folders. Pass `cwd` to filter a workspace or `archived: true` for archived conversations. Listing starts the runtime as needed. `readConversationMessages(session, ref)` reads full Codex history without selecting, resuming, unarchiving, or mutating the conversation. Explicitly resuming an archived Codex conversation makes it active; it never archives the previous chat.

A long conversation opens from its most recent turns, and `historyState.hasOlder` says there is more before them. Use `loadOlderHistory` to page back through it; each call adds an earlier page, so opening stays quick however long the conversation is. Where `capabilities.turnHistory` is set, turns can arrive as summaries (`itemsView: 'summary'`) and `loadTurnHistory` loads one turn's full items; elsewhere every turn arrives whole. `historyState` and `historyLoading` retain native evidence; absent paging flags are unknown.

## Settings and lifecycle

`SessionState.selection` and `permission` report the model, reasoning effort, speed and permission the conversation runs with. A loaded conversation keeps its own settings unless you choose others. `listModels` returns each model with the speeds it offers (`serviceTiers`, such as Fast or Ultrafast) and its default, and a speed is chosen with `updateDefaults(session, { serviceTier })`; a speed the model does not offer is refused.

Saved model settings (the `defaults` stored with the session data) apply once, when the conversation is opened. While it stays open, only an explicit selection on a prompt, or `updateDefaults`, changes them. A different Claude model does not inherit a stale reasoning effort.

```ts
harness.updateDefaults(session, { model: 'my-model', reasoningEffort: 'high' }); // sent with the next prompt
```

`release` detaches the binding. `archiveConversation` and `deleteConversation` are explicit native mutations and require the corresponding capabilities. `close` releases the provider runtime. Scoped sessions have their own continuation, cancellation, and disposal rules; see [tools and permissions](tools.md).

To remove a stored conversation, check `harness.getCapabilities(session).conversationDelete` and await `harness.deleteConversation(session)` before removing the app’s record. You can delete directly from a restored handle. An empty history alone cannot tell you whether the transcript exists.

## Load image previews

For a local preview, resolve a `conversation-image:` reference from the current message when it becomes visible. Check the owning session before passing the content ID. The result is ready to use as an image source.

```ts
if (harness.getCapabilities(session).conversationContent) {
  const match = /^conversation-image:([^:]+):([a-f0-9]{64})$/.exec(part.media.url)
  if (match && match[1] === encodeURIComponent(harness.getSessionData(session).data.conversationId)) {
    const src = await harness.readConversationImage(session, { contentId: match[2]! })
  }
}
```

A preview can be up to 24 MiB including the data URL prefix. If the read fails, show an unavailable preview or refresh the transcript. On a connection with small message limits, use `readConversationContent` starting at offset zero. Decode each chunk's base64 data to bytes and follow `nextOffset` until it is null. For an image the concatenated bytes contain the complete data URL. Use the same chunk method for deferred messages and file diffs.
