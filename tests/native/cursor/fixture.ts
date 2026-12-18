import { chmod, copyFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';

export async function installCursorFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'cursor-host-'));
  vi.stubEnv('HOME', root); vi.stubEnv('PATH', root); vi.stubEnv('SHELL', path.join(root, 'missing-shell')); vi.stubEnv('CURSOR_API_KEY', 'synthetic-must-not-leak');
  vi.stubEnv('XAI_API_KEY', 'synthetic-must-not-leak'); vi.stubEnv('GROK_API_KEY', 'synthetic-must-not-leak');
  await copyFile(new URL('./fixtures/acp-agent.cjs', import.meta.url), path.join(root, 'fixture.cjs'));
  await writeFile(path.join(root, 'agent'), `#!${process.execPath}\nrequire(${JSON.stringify(path.join(root, 'fixture.cjs'))});\n`);
  await chmod(path.join(root, 'agent'), 0o700);
  await writeFile(path.join(root, 'version'), '2026.10.22-27dcf5f');
  return root;
}
