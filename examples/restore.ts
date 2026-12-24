import { readFile } from 'node:fs/promises';
import { ConversationNotFoundError, createHarness, type SessionData } from '@korus-dev/multi-agent-sdk';

// Run from the original workspace with a trusted file saved from getSessionData.
const file = process.argv[2];
if (!file) throw new Error('Pass the saved session JSON file.');
const saved: SessionData = JSON.parse(await readFile(file, 'utf8'));
const harness = createHarness(saved.provider, { client: { name: 'sdk-example' } });
try {
  const session = harness.restoreSession({ id: 'chat', folder: process.cwd() }, saved);
  const loaded = await harness.loadConversation(session);
  if (loaded) console.log(harness.readSession(session).messages.length, 'messages');
} catch (error) {
  if (!(error instanceof ConversationNotFoundError)) throw error;
  console.log('Chat no longer available');
} finally {
  await harness.close();
}
