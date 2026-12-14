import { expect, it } from 'vitest';
import { CodexAppServerClient } from '@korus-dev/codex-sdk';
import { CodexHost } from '../../src/providers/codex';
import { MockCodexAppServer, thread, turn } from './helpers/host-fixture';
import { agentMessageDefaults } from './helpers/protocol-defaults';

it('reads archived history across pages without resuming, selecting or changing archive state', async () => {
  const transport = new MockCodexAppServer({
    'thread/read': () => ({ thread: thread('archived', false), readState: null }),
    'thread/turns/list': params => ({
      data: [turn(params.cursor ? 'second' : 'first', 'completed', [{
        type: 'agentMessage', id: params.cursor ? 'two' : 'one',
        text: params.cursor ? 'Second answer' : 'First answer', phase: 'final_answer', ...agentMessageDefaults,
      }])], nextCursor: params.cursor ? null : 'page-2', backwardsCursor: null,
    }),
  });
  const host = new CodexHost({ client: new CodexAppServerClient(transport), autoSelectFirstConversation: false });
  try {
    const messages = await host.readConversationMessages('archived');
    expect(messages.flatMap(message => message.parts.flatMap(part => part.type === 'text' ? [part.text] : [])))
      .toStrictEqual(['First answer', 'Second answer']);
    const methods = transport.sent.flatMap(frame => 'method' in frame ? [frame.method] : []);
    expect(methods.filter(method => /^thread\/(resume|archive|unarchive|start)$/.test(method))).toStrictEqual([]);
    expect(host.getSnapshot().activeConversationId).toBeNull();
  } finally { await host.close(); }
});

it.each(['identity', 'cursor'] as const)('rejects invalid read-only history %s evidence without resuming', async mode => {
  const transport = new MockCodexAppServer({
    'thread/read': () => ({ thread: thread(mode === 'identity' ? 'foreign' : 'archived', false), readState: null }),
    'thread/turns/list': () => ({ data: [], nextCursor: 'repeated', backwardsCursor: null }),
  });
  const host = new CodexHost({ client: new CodexAppServerClient(transport), autoSelectFirstConversation: false });
  try {
    await expect(host.readConversationMessages('archived')).rejects.toThrow(mode === 'identity' ? /identity/ : /cursor/);
    expect(transport.sent.filter(frame => 'method' in frame && frame.method === 'thread/resume')).toStrictEqual([]);
  } finally { await host.close(); }
});
