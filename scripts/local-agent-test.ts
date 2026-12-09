// Checks local adapter credentials and OpenCode delivery without a model account.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters, TEAM_MCP_ENV } from "../server/adapters";
import type { SessionBackend } from "../server/backends/types";
import type { Hub } from "../server/hub";
import { teamMcpToken } from "../server/paths";
import { Sessions } from "../server/sessions";
import { loadConfig, newAgent } from "../server/store";
import { detectRepo } from "../server/repo";

const dir = mkdtempSync(join(tmpdir(), "hq-local-agent-"));
const token = "workspace-must-not-contain-this-token";
try {
  execFileSync("git", ["init", "-q", dir]);
  const { config } = loadConfig(await detectRepo(dir), 7420);
  for (const cli of ["agy", "opencode"] as const) {
    const agent = { ...newAgent(cli, cli, "Lead", "#ff77a8", true), cli, mode: "local" as const };
    await adapters[cli].writeFiles(dir, agent, config, token);
    const file = cli === "agy" ? ".agents/mcp_config.json" : "opencode.jsonc";
    const contents = readFileSync(join(dir, file), "utf8");
    assert(contents.includes(TEAM_MCP_ENV), `${cli} should read its MCP credential from the environment`);
    assert(!contents.includes(token), `${cli} must not write the project token to the workspace`);
  }
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), "");
  assert.notEqual(teamMcpToken(token, "agy"), teamMcpToken(token, "opencode"));
  assert.notEqual(teamMcpToken(token, "agy"), token);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const hub = { slug: "local-agent-test", cfg: () => ({ cli: "opencode" }) } as unknown as Hub;
const sessions = new Sessions(hub, token);
const prompt = "[HQ] Please explain esc stop.";
const footer = "planner · ctrl+p menu";
let pastes = 0;
let reads = 0;
let enters = 0;
const fake: Pick<SessionBackend, "screenText" | "type" | "enter"> = {
  async screenText() {
    if (!pastes) return `┃\n${footer}`;
    if (enters) return "┃\nesc stop · planner";
    if (++reads <= 12) return `┃ [HQ] Please\n${footer}`;
    return `┃ [HQ] Please explain\n┃ esc stop.\n${footer}`;
  },
  async type() { pastes++; return true; },
  async enter() { enters++; return true; },
};
Object.assign(sessions, { backend: fake });
assert.equal(await sessions.typeInto("worker", prompt), true);
assert.equal(pastes, 1);
assert.equal(enters, 1);
assert(reads > 12, "The draft should still be pending after the previous timeout");
console.log("✓ local adapter credentials and delayed OpenCode draft delivery");
