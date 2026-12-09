// Per-CLI differences: which files HQ writes into the agent's folder and how
// the agent is launched. Claude Code and Codex share lifecycle hooks.

import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { agentPath, agentRead, agentWrite } from "./lib/agentFs";
import type { AgentCli, AgentConfig, HqConfig } from "../src/data/types";
import { adoptRoleFile, excludeFromGit, HOOK_SCRIPT, type RoleExtras, hookCommand, hookScriptFor, hqUrl, MCP_CONFIG, roleMd, writeClaudeFiles, writeHookScript } from "./agentFiles";
import { run, shq } from "./lib/exec";

export interface Launch {
  sbxAgent?: string; // agent name for `sbx run`, absent for Local-only CLIs
  args: string[]; // the CLI's own arguments (not shell-quoted)
}

export interface CliAdapter {
  /** Writes HQ's files into the agent's folder (all git-excluded). */
  writeFiles(dir: string, agent: AgentConfig, cfg: HqConfig, token: string, extras?: RoleExtras): Promise<void>;
  launch(agent: AgentConfig): Launch;
}

// ---------------------------------------------------------------- Claude Code

const claude: CliAdapter = {
  async writeFiles(dir, agent, cfg, token, extras = {}) {
    const ownRole = await adoptRoleFile(dir);
    writeClaudeFiles(dir, agent, cfg, token, { ...extras, ownRole });
  },
  launch(agent) {
    // "Opus" / "Sonnet" / "Haiku" → Claude Code's aliases; anything else is passed as a full model id.
    const m = agent.model.trim();
    const model = !m || /^default$/i.test(m) ? null : /^(opus|sonnet|haiku)$/i.test(m) ? m.toLowerCase() : m;
    // Relative to the agent's folder, where it starts. An absolute path would be the host's, and on
    // Windows the folder has a different path inside the sandbox (C:\x on the host, /c/x in the sandbox).
    return { sbxAgent: "claude", args: ["--mcp-config", MCP_CONFIG, ...(model ? ["--model", model] : [])] };
  },
};

// ---------------------------------------------------------------- Codex

export const CODEX_CONFIG = ".codex/config.toml";
const CODEX_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "Stop", "SessionEnd"];

/** TOML basic string (JSON's escaping is valid TOML for these characters). */
const t = (s: string) => JSON.stringify(s);

export function codexConfig(agent: AgentConfig, cfg: HqConfig, token: string, dir: string, extras: RoleExtras = {}): string {
  const url = hqUrl(agent, cfg.project.hqPort);
  const script = hookScriptFor(agent, dir);
  const lines = [
    "# Written by JSM HQ for this agent (git-excluded). Codex loads it once you trust this folder.",
    `developer_instructions = ${t(roleMd(agent, cfg, extras))}`,
    "",
    "[features]",
    "hooks = true",
    "",
    "[mcp_servers.hq]",
    `url = ${t(`${url}/mcp`)}`,
    `http_headers = { Authorization = ${t(`Bearer ${token}`)}, "X-HQ-Agent" = ${t(agent.id)} }`,
  ];
  for (const event of CODEX_EVENTS)
    lines.push("", `[[hooks.${event}]]`, `[[hooks.${event}.hooks]]`, 'type = "command"', `command = ${t(hookCommand(url, token, agent.id, event, script))}`);
  return lines.join("\n") + "\n";
}

const codex: CliAdapter = {
  async writeFiles(dir, agent, cfg, token, extras = {}) {
    // A repo that commits its own Codex config can't take HQ's without changing a tracked file.
    const tracked = await run("git", ["ls-files", "--error-unmatch", CODEX_CONFIG], { cwd: dir });
    if (tracked.ok) throw new Error(`This repo commits ${CODEX_CONFIG}, so HQ can't add its Codex settings without changing a tracked file. Use Claude Code for this agent, or remove that file from the repo.`);
    // The role goes in the config (developer_instructions); the folder's own ROLE.md is included, never overwritten.
    const ownRole = await adoptRoleFile(dir);
    agentWrite(dir, CODEX_CONFIG, codexConfig(agent, cfg, token, dir, { ...extras, ownRole }), { mode: 0o600 });
    if (hookScriptFor(agent, dir)) writeHookScript(dir);
    excludeFromGit(dir, [CODEX_CONFIG, HOOK_SCRIPT]);
  },
  launch(agent) {
    const model = agent.model.trim() && !/^default$/i.test(agent.model.trim()) ? agent.model.trim() : null;
    return { sbxAgent: "codex", args: model ? ["-m", model] : [] };
  },
};

// ---------------------------------------------------------------- Local CLIs

const generated = "// Written by JSM HQ (git-excluded)";
const agyRole = ".jsmhq-agy-role.mjs";
const agyHooks = ".agents/hooks.json";
const agyMcp = ".agents/mcp_config.json";
const openCodeRole = ".jsmhq-opencode-role.md";
const openCodeConfig = "opencode.jsonc";

async function excludeLocalFiles(dir: string, paths: string[]) {
  const tracked = await run("git", ["ls-files", "--", ...paths], { cwd: dir });
  if (!tracked.ok || tracked.stdout.trim()) throw new Error("HQ can't write its integration files over tracked files in this workspace.");
  excludeFromGit(dir, paths);
  for (const file of paths) {
    const ignored = await run("git", ["check-ignore", "--", file], { cwd: dir });
    if (!ignored.ok) throw new Error(`HQ can't exclude ${file} from Git. Use a managed clone or add it to your local Git excludes.`);
  }
}

function readWorkspaceJson(dir: string, path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(agentRead(dir, path) ?? "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must contain a JSON object.`);
  return value as Record<string, unknown>;
}

function writeLocalConfig(dir: string, file: string, contents: string) {
  agentWrite(dir, file, contents, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(agentPath(dir, file), 0o600);
}

export const TEAM_MCP_ENV = "JSMHQ_TEAM_MCP_TOKEN";
const modelArgs = (agent: AgentConfig) => {
  const model = agent.model.trim();
  return model && !/^default$/i.test(model) ? ["--model", model] : [];
};

// Antigravity's workspace MCP headers do not expand environment variables.
const agyMcpBridge = `
const { createInterface } = require("node:readline");
const [url, agent] = process.argv.slice(1);
const token = process.env.${TEAM_MCP_ENV};
if (!token) process.exit(1);
const headers = {
  authorization: "Bearer " + token,
  "x-hq-agent": agent,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
(async () => {
  for await (const line of createInterface({ input: process.stdin })) {
    let request;
    try { request = JSON.parse(line); } catch { continue; }
    try {
      const response = await fetch(url, { method: "POST", headers, body: line, signal: AbortSignal.timeout(15000) });
      if (response.status === 202 || response.status === 204) continue;
      if (!response.ok) throw new Error();
      console.log(JSON.stringify(await response.json()));
    } catch {
      if (request?.id !== undefined)
        console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "HQ Team MCP request failed" } }));
    }
  }
})();
`;

// The official Shell sandbox gives Antigravity a persistent guest home.
const agySandboxLaunch = [
  'if ! test -x "$HOME/.local/bin/agy"; then',
  '  installer=$(mktemp) || exit 1',
  `  trap 'rm -f "$installer"' EXIT`,
  '  if ! curl -fSL --max-time 120 https://antigravity.google/cli/install.sh -o "$installer" || ! bash "$installer"; then',
  '    echo "Antigravity installation failed. Check this sandbox’s network policy and restart the agent." >&2',
  '    exit 1',
  '  fi',
  '  rm -f "$installer"',
  '  trap - EXIT',
  'fi',
  'exec "$HOME/.local/bin/agy" "$@"',
].join("\n");

const agy: CliAdapter = {
  async writeFiles(dir, agent, cfg, _token, extras = {}) {
    await excludeLocalFiles(dir, [agyRole, agyHooks, agyMcp]);
    const hooks = readWorkspaceJson(dir, agyHooks);
    const mcp = readWorkspaceJson(dir, agyMcp);
    const ownRole = await adoptRoleFile(dir);
    const inject = { injectSteps: [{ systemMessage: { systemMessage: roleMd(agent, cfg, { ...extras, ownRole }) } }] };
    const script = agent.mode === "sandbox" ? `./${agyRole}` : join(dir, agyRole);
    const command = agent.mode === "local" && process.platform === "win32" ? `node "${script}"` : `node ${shq(script)}`;
    hooks["jsmhq-role"] = { SessionStart: [{ type: "command", command, timeout: 5 }] };
    const servers = (mcp.mcpServers ?? {}) as Record<string, unknown>;
    mcp.mcpServers = { ...servers, hq: { command: "node", args: ["-e", agyMcpBridge, `${hqUrl(agent, cfg.project.hqPort)}/mcp`, agent.id] } };
    agentWrite(dir, agyRole, `${generated}\nconsole.log(JSON.stringify(${JSON.stringify(inject)}));\n`);
    agentWrite(dir, agyHooks, JSON.stringify(hooks, null, 2) + "\n", { mode: 0o600 });
    writeLocalConfig(dir, agyMcp, JSON.stringify(mcp, null, 2) + "\n");
  },
  launch(agent) {
    return agent.mode === "sandbox"
      ? { sbxAgent: "shell", args: ["-c", agySandboxLaunch, "jsmhq-agy", ...modelArgs(agent)] }
      : { args: modelArgs(agent) };
  },
};

const opencode: CliAdapter = {
  async writeFiles(dir, agent, cfg, _token, extras = {}) {
    await excludeLocalFiles(dir, [openCodeConfig, openCodeRole]);
    const current = agentRead(dir, openCodeConfig);
    if (existsSync(join(dir, "opencode.json")) || (current !== null && !current.startsWith(generated)))
      throw new Error("This workspace has its own OpenCode config. Select a workspace without an OpenCode project config to enable HQ's Team MCP.");
    const ownRole = await adoptRoleFile(dir);
    const config = {
      instructions: [openCodeRole],
      skills: ["./.agents/skills"],
      mcp: { servers: { hq: { type: "remote", url: `${hqUrl(agent, cfg.project.hqPort)}/mcp`, oauth: false, protocol: "legacy", codemode: false, headers: { Authorization: `Bearer {env:${TEAM_MCP_ENV}}`, "X-HQ-Agent": agent.id } } } },
    };
    agentWrite(dir, openCodeRole, roleMd(agent, cfg, { ...extras, ownRole }));
    writeLocalConfig(dir, openCodeConfig, `${generated}\n${JSON.stringify(config, null, 2)}\n`);
  },
  launch(agent) {
    return { sbxAgent: "opencode", args: ["mini", "--standalone", ...modelArgs(agent)] };
  },
};

export const adapters: Record<AgentCli, CliAdapter> = { claude, codex, agy, opencode };
