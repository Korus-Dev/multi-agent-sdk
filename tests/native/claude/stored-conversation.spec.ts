import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ConversationNotFoundError, HarnessUnsupportedError } from '../../../src';
import { createInternalHarness } from '../../../src/internal';
import { ClaudeAgentSdkTransport } from '../../../src/providers/claude/agent-sdk-transport';
import { promptContentDirectory } from '../../../src/providers/claude/prompt-content';

// Use the installed SDK's local deleteSession, with no CLI or account access.
async function chat() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'claude-delete-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  const home = path.join(root, '.claude');
  const transport = new ClaudeAgentSdkTransport();
  vi.spyOn(transport, 'readContextUsage').mockResolvedValue(null);
  const harness = createInternalHarness('claude', { client: { name: 'deletion' }, home, claude: { transport } });
  onTestFinished(async () => {
    try { await harness.close(); }
    finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
  const conversationId = randomUUID();
  const session = harness.restoreSession({ id: 'chat', folder: null }, {
    provider: 'claude', role: 'main', data: { kind: 'claude', conversationId, transport: 'stdio' },
  });
  const project = path.join(home, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  const transcript = path.join(project, conversationId + '.jsonl');
  const content = promptContentDirectory(home, conversationId);
  await mkdir(content, { recursive: true });
  return { harness, session, project, transcript, content, root, conversationId };
}

it('reports missing stored history and still removes its saved prompt content', async () => {
  const { harness, session, content } = await chat();
  const ref = harness.getConversationRef(session)!;
  expect(await harness.listConversations(session)).toEqual([]);
  await expect(harness.readConversationSummary(session, ref)).rejects.toBeInstanceOf(HarnessUnsupportedError);
  expect(await harness.readConversationMessages(session, ref)).toEqual([]);
  await expect(harness.loadConversation(session)).rejects.toBeInstanceOf(ConversationNotFoundError);
  expect(harness.readSession(session).messages).toEqual([]);
  await harness.deleteConversation(session);
  await expect(stat(content)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('distinguishes a new chat, a missing transcript and a valid empty transcript across retries', async () => {
  const { harness, session, project, transcript } = await chat();
  const fresh = harness.open({ id: 'new', folder: null });
  expect(await harness.loadConversation(fresh)).toBe(false);
  await mkdir(project, { recursive: true });
  await expect(harness.loadConversation(session)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
  await writeFile(transcript, '');
  expect(await harness.loadConversation(session)).toBe(true);
  expect(harness.readSession(session).messages).toEqual([]);
  await rm(transcript);
  await expect(harness.loadConversation(session)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
});

it('keeps storage errors retryable and loads the original session after repair', async () => {
  const { harness, session, project, transcript } = await chat();
  await mkdir(path.dirname(project), { recursive: true });
  await writeFile(project, 'not a directory');
  await expect(harness.loadConversation(session)).rejects.toMatchObject({ code: 'ENOTDIR' });
  await rm(project);
  await mkdir(project);
  await writeFile(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: 'Recovered' } }) + '\n');
  expect(await harness.loadConversation(session)).toBe(true);
  expect(harness.readSession(session).messages[0]?.parts).toContainEqual({ type: 'text', text: 'Recovered' });
});

it('finds an indexed transcript outside the default project directory before reporting absence', async () => {
  const { harness, session, project, root, conversationId } = await chat();
  const alternate = path.join(path.dirname(project), 'relocated');
  const fullPath = path.join(alternate, conversationId + '.jsonl');
  await mkdir(alternate, { recursive: true });
  await writeFile(fullPath, '');
  const index = path.join(alternate, 'sessions-index.json');
  await writeFile(index, '{"entries":[');
  await expect(harness.loadConversation(session)).rejects.toThrow(/index/i);
  await writeFile(index, JSON.stringify({
    entries: [{ sessionId: conversationId, projectPath: root, fullPath }],
  }));
  expect(await harness.loadConversation(session)).toBe(true);
  await rm(fullPath);
  await expect(harness.loadConversation(session)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
});

it('deletes only the selected transcript and can repeat the deletion', async () => {
  const { harness, session, project, transcript } = await chat();
  const other = path.join(project, randomUUID() + '.jsonl');
  await mkdir(project, { recursive: true });
  await writeFile(transcript, '{}\n');
  await writeFile(other, 'keep');
  await harness.deleteConversation(session);
  await expect(stat(transcript)).rejects.toMatchObject({ code: 'ENOENT' });
  await harness.deleteConversation(session);
  expect(await readFile(other, 'utf8')).toBe('keep');
});

it('preserves the native error when an empty transcript still exists', async () => {
  const { harness, session, project, transcript, content } = await chat();
  await mkdir(project, { recursive: true });
  await writeFile(transcript, '');
  await expect(harness.deleteConversation(session)).rejects.toThrow();
  expect((await stat(content)).isDirectory()).toBe(true);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps prompt content when Claude cannot list the project or unlink the transcript', async () => {
  const { harness, session, project, transcript, content } = await chat();
  await mkdir(project, { recursive: true });
  await writeFile(transcript, '{}\n');
  try {
    for (const mode of [0o500, 0o000]) {
      await chmod(project, mode);
      if (mode === 0o000) await expect(harness.loadConversation(session)).rejects.toMatchObject({ code: 'EACCES' });
      await expect(harness.deleteConversation(session)).rejects.toMatchObject({ code: 'EACCES' });
      expect((await stat(content)).isDirectory()).toBe(true);
    }
  } finally { await chmod(project, 0o700); }
  expect(await readFile(transcript, 'utf8')).toBe('{}\n');
});
