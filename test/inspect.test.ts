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
      type: "custom_tool_call_output", call_id: "first", output: {
        output: "11 passed, 0 failed", metadata: { exit_code: 0 }
      }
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
  expect(capsule.commands).toMatchObject([
    { command: "npm test", exitCode: 0 }, { command: "npm run integration", exitCode: 2 }
  ]);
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

it("keeps failure evidence and the user constraint when output exceeds the transfer budget", async () => {
  const secret = "sk-" + "b".repeat(28);
  const output = "Process exited with code 2\n" + "正常数据🔍\n".repeat(800)
    + "Error: src/parser.ts:42 lost separator\n" + secret + "\n"
    + "日志末段\n".repeat(800) + "4 failed, 70 passed";
  const { cli, source, bytes } = await fixture([
    { type: "event_msg", payload: { type: "agent_message", message: "Checking output." } },
    { type: "response_item", payload: {
      type: "function_call", name: "exec_command", call_id: "check", arguments: '{"cmd":"npm test"}'
    } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "check", output } }
  ]);
  const { stdout } = await cli("continue", "--to", "claude", "--dry-run", "--json");
  const { capsule, prompt, lossReceipt } = JSON.parse(stdout).data;
  expect(capsule.commands[0]).toMatchObject({ command: "npm test", exitCode: 2 });
  expect(capsule.commands[0].evidenceRefs).toContain(capsule.validations[0].evidenceRefs[0]);
  expect(capsule.validations[0].status).toBe("failed");
  expect(capsule.validations[0].summary).toContain("4 failed, 70 passed");
  expect(capsule.validations[0].summary).toContain("src/parser.ts:42");
  expect(capsule.nextAction.first.text).toContain("Investigate");
  expect(prompt).toContain("Fix parsing.");
  expect(prompt).toContain("src/parser.ts:42");
  expect(prompt).not.toContain("\uFFFD");
  expect(stdout).not.toContain(secret);
  expect(Buffer.byteLength(prompt)).toBeLessThan(10_000);
  expect(lossReceipt.losses.map((item: { code: string }) => item.code)).toEqual(
    expect.arrayContaining(["TOOL_OUTPUTS_ABRIDGED", "SENSITIVE_VALUES_REDACTED"])
  );
  expect(await readFile(source, "utf8")).toBe(bytes);
}, 20_000);

it("bounds a long handoff without dropping any command, status or evidence reference", async () => {
  const events = [];
  for (let i = 0; i < 32; i++) {
    const failed = i % 8 === 7;
    const lines = Array.from({ length: 512 }, (_, j) => "case " + i + " row " + j + " completed; parsing source\n");
    const output = "Process exited with code " + (failed ? 1 : 0) + "\n" + lines.join("")
      + (failed ? "Error: unexpected end of file near parser.ts:42\n" : "");
    events.push(
      { type: "response_item", payload: {
        type: "function_call", call_id: String(i), name: "exec_command",
        arguments: JSON.stringify({ cmd: "npm test -- case-" + i })
      } },
      { type: "response_item", payload: { type: "function_call_output", call_id: String(i), output } }
    );
  }
  const { cli, bytes } = await fixture([
    { type: "event_msg", payload: { type: "agent_message", message: "Running validation." } },
    ...events
  ]);
  const { stdout } = await cli("continue", "--to", "claude", "--dry-run", "--json");
  const { prompt, capsule } = JSON.parse(stdout).data;
  expect(Buffer.byteLength(bytes)).toBeGreaterThan(700_000);
  expect(Buffer.byteLength(prompt)).toBeLessThan(48 * 1024);
  expect(capsule.commands).toHaveLength(32);
  expect(capsule.validations).toHaveLength(32);
  expect(capsule.failedAttempts).toHaveLength(4);
  const ids = new Set(capsule.evidenceRefs.map((e: { id: string }) => e.id));
  for (let i = 0; i < 32; i++) {
    const validation = capsule.validations[i];
    const command = capsule.commands[i];
    expect(command.exitCode).toBe(i % 8 === 7 ? 1 : 0);
    expect(command.evidenceRefs).toHaveLength(2);
    expect(command.evidenceRefs.every((id: string) => ids.has(id))).toBe(true);
    expect(command.evidenceRefs[1]).toBe(validation.evidenceRefs[0]);
    if (i % 8 === 7) expect(validation.summary).toContain("parser.ts:42");
  }
}, 25_000);
