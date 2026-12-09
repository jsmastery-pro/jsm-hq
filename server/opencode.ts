// OpenCode (experimental, Local and Sandbox modes). OpenCode has no command hooks, but its plugins
// see its live events, so HQ writes a small plugin into the agent's folder that reports them
// to HQ's hook endpoint with the same event names Claude Code's hooks use. Verified with
// OpenCode 2.3 in `sbx run opencode`.

import type { AgentConfig, HqConfig } from "../src/data/types";
import { excludeFromGit, hqUrl, ROLE_FILE, roleMd, type RoleExtras, adoptRoleFile } from "./agentFiles";
import { agentRead, agentWrite } from "./lib/agentFs";
import { run } from "./lib/exec";

export const OPENCODE_AGENT_ENV = "JSMHQ_OPENCODE_AGENT_TOKEN";
const generated = "// Written by JSM HQ";
export const OPENCODE_CONFIG = ".opencode/opencode.jsonc";
export const OPENCODE_PLUGIN = ".opencode/plugins/jsmhq.js";

/** OpenCode's project config: the model, HQ's Team MCP and the role as instructions. */
export function opencodeConfig(agent: AgentConfig, cfg: HqConfig): string {
  const model = agent.model.trim();
  const config = {
    $schema: "https://opencode.ai/config.json",
    ...(model && !/^default$/i.test(model) ? { model } : {}),
    instructions: [ROLE_FILE],
    mcp: {
      servers: { hq: {
        type: "remote",
        url: `${hqUrl(agent, cfg.project.hqPort)}/mcp`,
        oauth: false,
        protocol: "legacy",
        codemode: false,
        headers: { Authorization: `Bearer {env:${OPENCODE_AGENT_ENV}}`, "X-HQ-Agent": agent.id },
      } },
    },
  };
  return `// Written by JSM HQ for this agent (git-excluded).\n${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The plugin. Events → HQ: a prompt starting (UserPromptSubmit), tools (Pre/PostToolUse) and the
 * turn ending (Stop). Sub-sessions (OpenCode's subagents) are ignored, so they don't flip the
 * agent's state. Stop asks HQ not to hand over queued messages in its reply: HQ types them into
 * the prompt once the agent is idle, as it does for any agent.
 */
export function opencodePlugin(agent: AgentConfig, cfg: HqConfig): string {
  const url = `${hqUrl(agent, cfg.project.hqPort)}/hook/${agent.id}`;
  return `// Written by JSM HQ (git-excluded). Reports this agent's state to HQ.
const URL = ${JSON.stringify(url)};
const TOKEN = process.env.${OPENCODE_AGENT_ENV};

function send(event, body = {}) {
  if (!TOKEN) return;
  return fetch(\`\${URL}/\${event}\`, {
    method: "POST",
    headers: { Authorization: \`Bearer \${TOKEN}\`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  }).catch(() => {});
}

export default {
  id: "jsmhq",
  async setup(ctx) {
    const children = new Set();
    let prompt = "";
    const controller = new AbortController();
    void send("SessionStart");
    (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
          const p = ev.properties ?? ev.data ?? {};
          if (ev.type === "session.created" && p.parentID) children.add(p.sessionID);
          if (p.sessionID && children.has(p.sessionID)) continue;
          if (ev.type === "session.inbox.enqueued" && p.item?.type === "user") prompt = String(p.item.payload?.text ?? "");
          else if (ev.type === "session.execution.started") void send("UserPromptSubmit", { prompt });
          else if (ev.type === "session.execution.succeeded" || ev.type === "session.execution.failed") void send("Stop", { no_reply: true });
        }
      } catch {}
    })();
    try {
      await ctx.tool.hook("execute.before", (e) => void send("PreToolUse", { tool_name: e.tool }));
      await ctx.tool.hook("execute.after", (e) => void send("PostToolUse", { tool_name: e.tool }));
    } catch {}
    return () => controller.abort();
  },
};
`;
}

export async function writeOpencodeFiles(dir: string, agent: AgentConfig, cfg: HqConfig, extras: RoleExtras = {}) {
  const paths = [ROLE_FILE, OPENCODE_CONFIG, OPENCODE_PLUGIN];
  const tracked = await run("git", ["ls-files", "--", ...paths], { cwd: dir });
  if (!tracked.ok || tracked.stdout.trim())
    throw new Error("HQ can't write OpenCode integration files over tracked files in this workspace.");
  for (const file of [OPENCODE_CONFIG, OPENCODE_PLUGIN]) {
    const prior = agentRead(dir, file);
    if (prior !== null && !prior.startsWith(generated))
      throw new Error(`HQ can't replace the existing ${file}. Use a separate workspace for this agent.`);
  }
  excludeFromGit(dir, paths);
  for (const file of paths) {
    if (!(await run("git", ["check-ignore", "--", file], { cwd: dir })).ok)
      throw new Error(`HQ can't exclude ${file} from Git. Use a managed clone or add a local Git exclude.`);
  }
  const ownRole = await adoptRoleFile(dir);
  agentWrite(dir, ROLE_FILE, roleMd(agent, cfg, { ...extras, ownRole }));
  agentWrite(dir, OPENCODE_CONFIG, opencodeConfig(agent, cfg), { mode: 0o600 });
  agentWrite(dir, OPENCODE_PLUGIN, opencodePlugin(agent, cfg), { mode: 0o600 });
}
