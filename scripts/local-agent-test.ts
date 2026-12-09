// Checks local adapter credentials and OpenCode delivery without a model account.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters } from "../server/adapters";
import { OPENCODE_AGENT_ENV, OPENCODE_CONFIG, OPENCODE_PLUGIN } from "../server/opencode";
import type { SessionBackend } from "../server/backends/types";
import type { Hub } from "../server/hub";
import { agentSessionToken } from "../server/paths";
import { Sessions } from "../server/sessions";
import { loadConfig, newAgent } from "../server/store";
import { detectRepo } from "../server/repo";

const dir = mkdtempSync(join(tmpdir(), "hq-local-agent-"));
const token = "workspace-must-not-contain-this-token";
try {
  execFileSync("git", ["init", "-q", dir]);
  const { config } = loadConfig(await detectRepo(dir), 7420);
  const agent = { ...newAgent("worker", "OpenCode", "Developer", "#ff77a8", false), cli: "opencode" as const, mode: "local" as const };
  await adapters.opencode.writeFiles(dir, agent, config, token);
  for (const file of [OPENCODE_CONFIG, OPENCODE_PLUGIN]) {
    const contents = readFileSync(join(dir, file), "utf8");
    assert(contents.includes(OPENCODE_AGENT_ENV));
    assert(!contents.includes(token), "The project token must stay out of the workspace");
  }
  assert.deepEqual(adapters.opencode.launch(agent).args, ["mini", "--standalone"]);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), "");
  assert.notEqual(agentSessionToken(token, "agy"), agentSessionToken(token, "opencode"));
  assert.notEqual(agentSessionToken(token, "agy"), token);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const hub = { slug: "local-agent-test", cfg: () => ({ cli: "opencode", mode: "local" }) } as unknown as Hub;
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
