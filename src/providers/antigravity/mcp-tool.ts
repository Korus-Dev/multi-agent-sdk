import path from 'node:path';
import { record } from '../../acp/acp-connection';

type McpIdentity = { server: string; tool: string };

/** Only the native read target is evidence. Titles and relative paths can describe ordinary project files. */
export function isMcpSchemaRead(call: Record<string, unknown>, home: string, registeredServers: readonly string[]): boolean {
  if (call.name !== 'read_file' || !record(call.rawInput)) return false;
  if (record(call._meta) && (call._meta.is_mcp_tool_call || call._meta.mcp)) return false;
  const file = call.rawInput.Path;
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const server = path.basename(path.dirname(file));
  const schema = path.basename(file);
  return registeredServers.includes(server) && /^[\w.-]+\.json$/.test(schema)
    && file === path.join(home, 'antigravity-cli', 'mcp', server, schema);
}

export function mcpToolIdentity(call: Record<string, unknown>, registeredServers: readonly string[]): McpIdentity | undefined {
  const meta = call._meta;
  const mcp = record(meta) && meta.mcp;
  if (record(mcp) || (record(meta) && meta.is_mcp_tool_call === true)) {
    return record(meta) && meta.is_mcp_tool_call === true && record(mcp) &&
      typeof mcp.server === 'string' && mcp.server.trim() && typeof mcp.tool === 'string' && mcp.tool.trim()
      ? { server: mcp.server, tool: mcp.tool } : undefined;
  }

  const input = call.rawInput;
  if (call.kind === 'execute' && call.name === 'call_mcp_tool') {
    return record(input) && typeof input.ServerName === 'string' && input.ServerName.trim() && typeof input.ToolName === 'string' && input.ToolName.trim()
      ? { server: input.ServerName, tool: input.ToolName } : undefined;
  }

  const name = directMcpToolName(call);
  if (!name) return;
  // Eager calls flatten the server and tool names. Require a unique match
  // against the session registrations before giving the call a server identity.
  const matches = registeredServers.filter(server => {
    const prefix = `mcp_${server}_`;
    return name.startsWith(prefix) && name.length > prefix.length;
  });
  if (matches.length !== 1) return;
  const server = matches[0]!;
  return { server, tool: name.slice(`mcp_${server}_`.length) };
}

/** The native call name can be shown without inferring which server owns it. */
export function directMcpToolName(call: Record<string, unknown>): string | undefined {
  if (call.kind !== 'other' && call.kind !== 'execute') return;
  const input = call.rawInput;
  if (record(input) && ['CommandLine', 'command', 'executable', 'ServerName', 'ToolName'].some(key => key in input)) return;
  const name = typeof call.title === 'string' ? /^Run (mcp_[A-Za-z0-9_.-]+)\??$/.exec(call.title)?.[1] : undefined;
  if (!name || (call.name != null && call.name !== name)) return;
  if (call.name !== name && (!record(input) || typeof input.toolSummary !== 'string')) return;
  return name;
}
