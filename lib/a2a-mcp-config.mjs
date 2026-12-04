// a2a-mcp-config.mjs — per-harness MCP configuration blocks for lib/a2a-mcp.mjs. PRINT-ONLY: nothing here (or its callers) edits a user's
// harness configuration; the operator pastes the block. Shapes follow each harness's documented MCP format; docs/a2a-mcp.md says that none of
// the non-Codex ones is verified against a real binary yet.
//
// Launch-bound harnesses (everything but Codex) read the one-time bind file path from the ENVIRONMENT of the harness process
// (A2A_MCP_BIND_FILE), which whatever launches the harness session sets (`a2a-mcp.mjs bind` prints it). The path is a pointer, not a secret:
// the nonce inside is single-use and consumed by the MCP process at startup.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HARNESSES = ['codex', 'opencode', 'goose', 'gemini', 'cline', 'generic'];
export const TOOL_NAMES = ['a2a_read', 'a2a_reply', 'a2a_ack', 'a2a_share_upload', 'a2a_share_extract', 'a2a_share_fetch'];
// Auto-approved where a harness supports a per-tool list: never upload/fetch (data leaves the host / untrusted bytes arrive), the operator approves those.
export const AUTO_APPROVE = ['a2a_read', 'a2a_reply', 'a2a_ack', 'a2a_share_extract'];
const here = fileURLToPath(new URL('.', import.meta.url));
const q = (s) => JSON.stringify(String(s));   // a JSON string is also a valid TOML basic string / YAML double-quoted scalar for these inputs

const NOTES = {
  codex: 'Codex: identity comes from the turn metadata Codex writes itself; the session must be registered (a2a-bridge.sh register --harness codex). "approve" auto-approves every a2a tool, including upload/fetch: public uploads stay off unless share.mcp.allow_public_upload; set share.mcp.enabled=false to drop the share tools.',
  opencode: 'Merge under "mcp" in opencode.json. The launcher that starts OpenCode for this session must export A2A_MCP_BIND_FILE (a2a-mcp.mjs bind). {env:VAR} is OpenCode\'s placeholder syntax; check your version.',
  goose: 'Add under "extensions" in ~/.config/goose/config.yaml (or `goose configure`). The launcher must export A2A_MCP_BIND_FILE; if your Goose does not expand env values in envs, start it through an ACP adapter, which passes the binding in session/new.',
  gemini: 'Merge under "mcpServers" in .gemini/settings.json. Gemini expands $VAR in env values. Keep "trust" false so each call is approved, or allow exactly these tools.',
  cline: 'Merge under "mcpServers" in cline_mcp_settings.json. autoApprove lists the message tools and extract only; upload and fetch stay operator-approved.',
  generic: 'Any MCP client: the standard mcpServers shape. ACP clients pass the same {command,args,env} in session/new "mcpServers" with env A2A_MCP_BIND_FILE set to the file printed by `a2a-mcp.mjs bind`.',
};

export function configBlock(harness, { project, node = process.execPath, mcp = join(here, 'a2a-mcp.mjs'), bridgeDir } = {}) {
  if (!HARNESSES.includes(harness)) throw new Error(`unknown harness "${String(harness).slice(0, 20)}" (${HARNESSES.join('|')})`);
  if (typeof project !== 'string' || !project.startsWith('/')) throw new Error('project must be an absolute path');
  const args = [mcp, '--project', project, '--auth', harness === 'codex' ? 'codex' : 'launch'];
  const bridgeEnv = bridgeDir ? { A2A_BRIDGE_DIR: bridgeDir } : {};
  let body;
  if (harness === 'codex') {
    body = `[mcp_servers.a2a]\ncommand = ${q(node)}\nargs = [${args.map(q).join(', ')}]\ndefault_tools_approval_mode = "approve"${bridgeDir ? `\nenv = { A2A_BRIDGE_DIR = ${q(bridgeDir)} }` : ''}`;
  } else if (harness === 'opencode') {
    body = JSON.stringify({ mcp: { a2a: { type: 'local', command: [node, ...args], environment: { ...bridgeEnv, A2A_MCP_BIND_FILE: '{env:A2A_MCP_BIND_FILE}' }, enabled: true } } }, null, 2);
  } else if (harness === 'goose') {
    const envs = Object.entries({ ...bridgeEnv, A2A_MCP_BIND_FILE: '${A2A_MCP_BIND_FILE}' }).map(([k, v]) => `      ${k}: ${q(v)}`).join('\n');
    body = `extensions:\n  a2a:\n    type: stdio\n    name: a2a\n    enabled: true\n    cmd: ${q(node)}\n    args: [${args.map(q).join(', ')}]\n    envs:\n${envs}\n    timeout: 300`;
  } else if (harness === 'gemini') {
    body = JSON.stringify({ mcpServers: { a2a: { command: node, args, env: { ...bridgeEnv, A2A_MCP_BIND_FILE: '$A2A_MCP_BIND_FILE' }, trust: false, includeTools: TOOL_NAMES } } }, null, 2);
  } else if (harness === 'cline') {
    body = JSON.stringify({ mcpServers: { a2a: { command: node, args, env: { ...bridgeEnv, A2A_MCP_BIND_FILE: '${A2A_MCP_BIND_FILE}' }, disabled: false, autoApprove: AUTO_APPROVE } } }, null, 2);
  } else {
    body = JSON.stringify({ mcpServers: { a2a: { command: node, args, env: { ...bridgeEnv, A2A_MCP_BIND_FILE: '${A2A_MCP_BIND_FILE}' } } } }, null, 2);
  }
  return { harness, note: NOTES[harness], body, text: `# ${harness}: ${NOTES[harness]}\n${body}\n` };
}
