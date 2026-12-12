import {
  ClaudeTargetLauncher,
  TargetLaunchError
} from "./adapters/claude/target-launcher.js";
import { CodexSourceReader } from "./adapters/codex/source-reader.js";
import {
  SourceCaptureError,
  SourceSelectionError,
  type SourceReader,
  type SourceSession
} from "./adapters/source-reader.js";
import type { PreparedTargetLaunch, TargetLauncher } from "./adapters/target-launcher.js";
import {
  CapsuleBuildError,
  buildWorkCapsule
} from "./capsule/build-capsule.js";
import {
  ActiveCheckpointError,
  attachActiveCheckpoint
} from "./checkpoint/active-checkpoint.js";
import {
  ExitCode,
  type CliHandlers,
  type CommandFailure,
  type CommandResult,
  type ContinueOptions
} from "./cli.js";
import {
  collectWorkspaceEvidence,
  workspaceDigest,
  type CollectedWorkspaceEvidence
} from "./workspace/collect-workspace.js";
import {
  diagnoseDoctor,
  renderDoctorReport,
  type DoctorReport
} from "./diagnostics/doctor.js";

type WorkspaceCollector = (cwd: string) => Promise<CollectedWorkspaceEvidence>;
type ClaudeLauncherFactory = (cwd: string) => TargetLauncher;

export interface AgentCarryHandlerOptions {
  readonly cwd?: string;
  readonly codexReader?: SourceReader;
  readonly collectWorkspace?: WorkspaceCollector;
  readonly createClaudeLauncher?: ClaudeLauncherFactory;
  readonly diagnose?: () => Promise<DoctorReport>;
}

function failure(
  exitCode: CommandFailure["exitCode"],
  code: string,
  message: string,
  details?: unknown
): CommandFailure {
  return {
    ok: false,
    exitCode,
    code,
    message,
    ...(details === undefined ? {} : { details })
  };
}

function preparationFailure(error: unknown): CommandFailure {
  if (error instanceof SourceSelectionError) {
    return failure(ExitCode.source, error.code, error.message, {
      candidates: error.candidates.map(({ id, modifiedAt, activity }) => ({ id, modifiedAt, activity }))
    });
  }
  if (error instanceof CapsuleBuildError) {
    return failure(ExitCode.source, error.code, error.message);
  }
  if (error instanceof ActiveCheckpointError || error instanceof SourceCaptureError) {
    return failure(ExitCode.source, error.code, error.message);
  }
  return failure(
    ExitCode.source,
    "SOURCE_PREPARATION_FAILED",
    error instanceof Error ? error.message : String(error)
  );
}

function isPreparedTargetLaunch(value: unknown): value is PreparedTargetLaunch {
  if (value === null || typeof value !== "object") return false;
  const prepared = value as Partial<PreparedTargetLaunch>;
  return prepared.agent === "claude"
    && typeof prepared.targetSessionId === "string"
    && typeof prepared.prompt === "string"
    && Array.isArray(prepared.steps)
    && prepared.capsule !== undefined;
}

function renderLaunchPreview(prepared: PreparedTargetLaunch): string {
  const sourceAgent = String(prepared.capsule.source.agent ?? "unknown");
  const sourceSession = String(prepared.capsule.source.sessionId ?? "unknown");
  const losses = prepared.lossReceipt.losses.length === 0
    ? "  none"
    : prepared.lossReceipt.losses.map((loss) =>
        `  - ${loss.severity.toUpperCase()} ${loss.code}: ${loss.description}`
      ).join("\n");
  const commands = prepared.steps.map((step, index) =>
    `  ${index + 1}. ${step.displayCommand}`
  ).join("\n");

  return `AgentCarry handoff ready

${sourceAgent === "codex" ? "Codex" : sourceAgent} session: ${sourceSession}
Target session: ${prepared.agent} ${prepared.targetSessionId}
Workspace: ${prepared.capsule.workspace.primaryRoot}
First action: ${prepared.capsule.nextAction.first.text}

Loss receipt: ${prepared.lossReceipt.criticalLosses} critical, ${prepared.lossReceipt.warnings} warning, ${prepared.lossReceipt.information} info
${losses}

Target commands:
${commands}

Source session: read-only; AgentCarry will not install agents or manage authentication.`;
}

export function createAgentCarryHandlers(options: AgentCarryHandlerOptions = {}): CliHandlers {
  const cwd = options.cwd ?? process.cwd();
  const codexReader = options.codexReader ?? new CodexSourceReader();
  const collectWorkspace = options.collectWorkspace ?? collectWorkspaceEvidence;
  const createClaudeLauncher = options.createClaudeLauncher
    ?? ((targetCwd: string) => new ClaudeTargetLauncher({ cwd: targetCwd }));

  const previews = new WeakMap<PreparedTargetLaunch, {
    session: SourceSession;
    sourceHash: string;
    workspaceHash: string;
  }>();

  async function captureContext(id: string | undefined, activity: "idle" | "active") {
    const session = await codexReader.select({
      cwd,
      activity,
      ...(id === undefined ? {} : { explicitSessionId: id })
    });
    const [nativeCapture, workspace] = await Promise.all([
      codexReader.capture(session),
      collectWorkspace(session.cwd)
    ]);
    return { session, nativeCapture, workspace };
  }

  return {
    async inspect(options) {
      try {
        const { session, nativeCapture, workspace } = await captureContext(options.session, "idle");
        const { capsule, receipt } = buildWorkCapsule(session, nativeCapture.events, workspace, {
          sourceSnapshot: nativeCapture.snapshot
        });
        const { source, files, nextAction } = capsule;
        const validations = capsule.validations.map(({ status, evidenceRefs }) => ({ status, evidenceRefs }));
        const data = {
          capsuleId: capsule.lineage.capsuleId,
          source, workspace: capsule.workspace, files, nextAction, validations,
          evidenceRefs: capsule.evidenceRefs, lossReceipt: receipt
        };
        const human = [
          `Codex session ${source.sessionId}`,
          `Capsule    ${capsule.lineage.capsuleId}`,
          `Workspace  ${capsule.workspace.primaryRoot}`,
          `Snapshot   ${nativeCapture.snapshot.sha256}`,
          `Handoff    ${receipt.canContinue ? "ready" : "blocked"}`,
          `First      ${nextAction.first.text}`,
          ...nextAction.then.map(action => `Then       ${action.text}`),
          ...nextAction.forbiddenBefore.map(action => `Defer      ${action.text}`),
          `Files      ${files.length}`,
          ...files.map(file => `  ${file.kind}  ${file.path}`),
          `Checks     ${validations.length} recorded, ${validations.filter(v => v.status === "failed").length} failed`,
          ...receipt.losses.map(loss => `  ${loss.severity.toUpperCase()}  ${loss.code}  ${loss.description}`)
        ].join("\n");
        return { ok: true, data, human };
      } catch (error: unknown) {
        return preparationFailure(error);
      }
    },

    async prepareContinue(continueOptions: ContinueOptions): Promise<CommandResult> {
      const source = continueOptions.source ?? "codex";
      if (source !== "codex") {
        return failure(ExitCode.source, "UNSUPPORTED_SOURCE", `source agent ${source} is not supported yet`);
      }
      if (continueOptions.target !== "claude") {
        return failure(
          ExitCode.target,
          "UNSUPPORTED_TARGET",
          `target agent ${continueOptions.target} is not supported yet`
        );
      }

      try {
        const { session, nativeCapture, workspace } = await captureContext(
          continueOptions.session, continueOptions.active === true ? "active" : "idle"
        );
        let capture = nativeCapture;
        if (continueOptions.active === true) {
          if (continueOptions.checkpointStdin === undefined) {
            return failure(
              ExitCode.usage,
              "CHECKPOINT_STDIN_REQUIRED",
              "active handoff requires a structured checkpoint on stdin"
            );
          }
          continueOptions.checkpointStdin.ready();
          capture = attachActiveCheckpoint(
            session,
            nativeCapture,
            await continueOptions.checkpointStdin.read()
          );
        }
        const result = buildWorkCapsule(session, capture.events, workspace, {
          force: continueOptions.force,
          sourceSnapshot: capture.snapshot
        });
        if (!result.receipt.canContinue) {
          return failure(
            ExitCode.criticalLoss,
            "CRITICAL_TRANSFER_LOSS",
            "Critical transfer loss stopped the handoff; review the loss receipt or retry once with --force.",
            { capsule: result.capsule, lossReceipt: result.receipt }
          );
        }
        const prepared: PreparedTargetLaunch = createClaudeLauncher(
          workspace.workspace.primaryRoot
        ).prepare(result);
        previews.set(prepared, {
          session,
          sourceHash: nativeCapture.snapshot.sha256,
          workspaceHash: workspaceDigest(workspace)
        });
        return { ok: true, data: prepared, human: renderLaunchPreview(prepared) };
      } catch (error: unknown) {
        return preparationFailure(error);
      }
    },

    async launchContinue(continueOptions, preparedResult) {
      if (continueOptions.target !== "claude" || !isPreparedTargetLaunch(preparedResult.data)) {
        return failure(
          ExitCode.target,
          "TARGET_LAUNCH_PLAN_INVALID",
          "The prepared target launch is invalid or does not match Claude Code."
        );
      }
      const prepared = preparedResult.data;
      const preview = previews.get(prepared);
      if (preview === undefined) {
        return failure(ExitCode.target, "TARGET_LAUNCH_PLAN_INVALID", "Prepare a fresh handoff before launching.");
      }
      previews.delete(prepared);
      try {
        const current = await collectWorkspace(preview.session.cwd);
        if (workspaceDigest(current) !== preview.workspaceHash) {
          return failure(ExitCode.source, "WORKSPACE_CHANGED", "The workspace changed after preview. Review a new handoff.");
        }
        if (preview.session.activity === "idle") {
          const capture = await codexReader.capture(preview.session);
          if (capture.snapshot.sha256 !== preview.sourceHash || capture.snapshot.changedDuringCapture) {
            return failure(ExitCode.source, "SOURCE_CHANGED", "The source session changed after preview. Review a new handoff.");
          }
        }
      } catch (error: unknown) {
        return preparationFailure(error);
      }
      const targetCwd = prepared.capsule.workspace.primaryRoot;
      if (typeof targetCwd !== "string" || targetCwd.length === 0) {
        return failure(
          ExitCode.target,
          "TARGET_LAUNCH_PLAN_INVALID",
          "The prepared target launch has no workspace root."
        );
      }
      try {
        const launched = await createClaudeLauncher(targetCwd).launch(prepared);
        return {
          ok: true,
          data: launched,
          human: "Claude Code session ended normally."
        };
      } catch (error: unknown) {
        if (error instanceof TargetLaunchError) {
          return failure(ExitCode.target, error.code, error.message, {
            step: error.step,
            ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode })
          });
        }
        return failure(
          ExitCode.target,
          "TARGET_LAUNCH_FAILED",
          "Claude Code could not be launched."
        );
      }
    },

    async doctor() {
      const report = options.diagnose === undefined
        ? await diagnoseDoctor({
            codexReader,
            diagnoseClaude: async () => await createClaudeLauncher(cwd).diagnose()
          })
        : await options.diagnose();
      return {
        ok: true,
        data: report,
        human: renderDoctorReport(report)
      };
    }
  };
}
