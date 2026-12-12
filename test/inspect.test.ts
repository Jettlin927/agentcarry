import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { CodexSourceReader } from "../src/adapters/codex/source-reader.js";
import { createAgentCarryHandlers } from "../src/application.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture(events: object[]) {
  const home = await mkdtemp(join(tmpdir(), "agentcarry-inspect-"));
  roots.push(home);
  const cwd = join(home, "中文 workspace");
  await mkdir(cwd);
  await mkdir(join(home, "sessions"));
  execFileSync("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, "结果.txt"), "verified");
  const source = join(home, "sessions", "inspect.jsonl");
  const lines = [
    { type: "session_meta", payload: { id: "inspect-me", cwd, thread_source: "user" } },
    { type: "event_msg", payload: { type: "task_started" } },
    { type: "event_msg", payload: { type: "user_message", message: "Fix parsing." } },
    ...events,
    { type: "event_msg", payload: { type: "task_complete" } }
  ];
  const bytes = lines.map(line => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(source, bytes);
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [
    "--import", import.meta.resolve("tsx"),
    fileURLToPath(new URL("../src/cli-main.ts", import.meta.url)), ...args
  ], { cwd, env: { ...process.env, CODEX_HOME: home }, windowsHide: true });
  const handlers = createAgentCarryHandlers({ cwd, codexReader: new CodexSourceReader({ codexHome: home }) });
  return { cli, source, bytes, handlers, cwd };
}

it("inspects a redacted idle handoff with workspace hashes and no launch plan", async () => {
  const secret = "sk-" + "a".repeat(25);
  const { cli, source, bytes } = await fixture([
    { type: "event_msg", payload: { type: "agent_message", message: `First run tests, then review ${secret}.` } }
  ]);
  const { stdout, stderr } = await cli("inspect", "--session", "inspect-me", "--json");
  expect(stderr).toBe("");
  expect(stdout).not.toContain(secret);
  const result = JSON.parse(stdout);
  expect(result).toMatchObject({
    ok: true, command: "inspect",
    data: {
      source: { sessionId: "inspect-me", snapshot: { sha256: createHash("sha256").update(bytes).digest("hex") } },
      workspace: { git: { dirty: true } },
      files: [{ path: "结果.txt", kind: "created", sha256: createHash("sha256").update("verified").digest("hex") }],
      nextAction: { first: { text: "Run tests." } },
      lossReceipt: { canContinue: true }
    }
  });
  expect(result.data.lossReceipt.losses).toContainEqual(expect.objectContaining({ code: "SENSITIVE_VALUES_REDACTED" }));
  expect(result.data).not.toHaveProperty("prompt");
  expect(result.data).not.toHaveProperty("steps");
  expect(result.data).not.toHaveProperty("targetSessionId");
  expect(await readFile(source, "utf8")).toBe(bytes);
}, 20_000);

it("explains a blocked handoff without requiring a forced transfer", async () => {
  const { cli } = await fixture([]);
  const result = JSON.parse((await cli("inspect", "--json")).stdout);
  expect(result.data.lossReceipt).toMatchObject({ canContinue: false, criticalLosses: 1 });
  const { stdout } = await cli("inspect");
  expect(stdout).toContain("ASSISTANT_STATE_MISSING");
  expect(stdout).toContain("inspect-me");
  await expect(cli("inspect", "--session", "missing", "--json")).rejects.toMatchObject({
    code: 3, stdout: expect.stringContaining("SESSION_NOT_FOUND")
  });
}, 30_000);

it("carries distinct call and result evidence through a real dry-run for both Codex tool formats", async () => {
  const { cli } = await fixture([
    { type: "event_msg", payload: { type: "agent_message", message: "Running tests." } },
    { type: "response_item", payload: {
      type: "custom_tool_call", call_id: "first", name: "exec_command", input: { cmd: "npm test" }
    } },
    { type: "response_item", payload: {
      type: "custom_tool_call_output", call_id: "first", output: "11 passed, 0 failed"
    } },
    { type: "response_item", payload: {
      type: "function_call", call_id: "second", name: "exec_command",
      arguments: JSON.stringify({ cmd: "npm run integration" })
    } },
    { type: "response_item", payload: {
      type: "function_call_output", call_id: "second", output: "Process exited with code 2\n3 passed"
    } }
  ]);
  const { stdout } = await cli("continue", "--to", "claude", "--dry-run", "--json");
  const { capsule } = JSON.parse(stdout).data;
  expect(capsule.commands).toMatchObject([{ command: "npm test" }, { command: "npm run integration" }]);
  expect(capsule.validations).toMatchObject([{ status: "passed" }, { status: "failed" }]);
  expect(capsule.failedAttempts).toHaveLength(1);
  expect(capsule.nextAction.first.text).toContain("Investigate");
  const refs = [...capsule.commands, ...capsule.validations].flatMap(item => item.evidenceRefs);
  expect(new Set(refs).size).toBe(4);
  const inspection = JSON.parse((await cli("inspect", "--json")).stdout).data;
  expect(inspection.validations).toMatchObject([{ status: "passed" }, { status: "failed" }]);
  expect(inspection.nextAction).toEqual(capsule.nextAction);
  expect(inspection.capsuleId).toEqual(capsule.lineage.capsuleId);
}, 25_000);

it("invalidates a preview when a dirty file changes without a Git status change", async () => {
  const { handlers, cwd } = await fixture([
    { type: "event_msg", payload: { type: "agent_message", message: "Run tests next." } }
  ]);
  const options = { target: "claude", force: false };
  const prepared = await handlers.prepareContinue(options);
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) return;
  await writeFile(join(cwd, "结果.txt"), "revised");
  const after = await handlers.inspect({});
  expect(after.ok).toBe(true);
  if (!after.ok) return;
  expect((after.data as { capsuleId: string }).capsuleId).not.toEqual(
    (prepared.data as { capsule: { lineage: { capsuleId: string } } }).capsule.lineage.capsuleId
  );
  await expect(handlers.launchContinue(options, prepared)).resolves.toMatchObject({
    ok: false, code: "WORKSPACE_CHANGED", exitCode: 3
  });
}, 20_000);

it("invalidates a preview when the idle session receives new messages", async () => {
  const { handlers, source, bytes } = await fixture([
    { type: "event_msg", payload: { type: "agent_message", message: "Run tests next." } }
  ]);
  const options = { target: "claude", force: true };
  const prepared = await handlers.prepareContinue(options);
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) return;
  const event = { type: "event_msg", payload: { type: "user_message", message: "Stop." } };
  await writeFile(source, bytes + JSON.stringify(event) + "\n");
  await expect(handlers.launchContinue(options, prepared)).resolves.toMatchObject({
    ok: false, code: "SOURCE_CHANGED", exitCode: 3
  });
  await expect(handlers.launchContinue(options, prepared)).resolves.toMatchObject({
    ok: false, code: "TARGET_LAUNCH_PLAN_INVALID"
  });
}, 20_000);
