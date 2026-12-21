import { createHarness, type HarnessProvider } from '@korus-dev/multi-agent-sdk';

const [provider = 'codex', ...words] = process.argv.slice(2);
if (!['codex', 'claude', 'cursor', 'antigravity'].includes(provider)) {
  throw new Error('Choose codex, claude, cursor, or antigravity.');
}
const url = process.env.EXAMPLE_MCP_URL;
const harness = createHarness(provider as HarnessProvider, {
  client: { name: 'sdk-example' },
  ...(url ? { mcpServers: () => [{ name: 'example', url, alwaysLoad: true }] } : {}),
});
const session = harness.open({ id: 'chat', folder: process.cwd() });
const run = harness.run(session, words.join(' ') || 'Describe this project in one paragraph.');
const stop = () => { void run.interrupt().catch(() => {}); };
process.once('SIGINT', stop);
try {
  for await (const event of run.events) {
    if (event.type === 'request.created') {
      // This console example never grants a permission silently.
      console.error(`The agent asked for ${event.request.kind}; use a host that can answer requests.`);
      stop();
    }
  }
  const { status, error, messages } = await run.result;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.parts) {
      if (part.type === 'media' && process.env.EXAMPLE_IMAGE_PREVIEWS === '1' && harness.getCapabilities(session).conversationContent) {
        const match = /^conversation-image:([^:]+):([a-f0-9]{64})$/.exec(part.media.url);
        if (match && match[1] === encodeURIComponent(harness.getSessionData(session).data.conversationId)) {
          const src = await harness.readConversationImage(session, { contentId: match[2]! });
          console.log(`Image preview (${src.slice(5, src.indexOf(';'))}, ${src.length} bytes)`);
        }
      }
      if (part.type !== 'text') continue;
      const time = part.phase === 'partial_answer' && part.deliveredAt
        ? new Date(part.deliveredAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : undefined;
      console.log(time ? `${part.text}  ${time}` : part.text);
    }
  }
  if (status !== 'completed') { console.error(error?.message ?? `Turn ${status}.`); process.exitCode = 1; }
} finally {
  process.removeListener('SIGINT', stop);
  await harness.close();
}
