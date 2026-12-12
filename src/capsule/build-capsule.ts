import { createHash } from "node:crypto";
import type {
  CanonicalSourceEvent,
  SourceSnapshot,
  SourceSession
} from "../adapters/source-reader.js";
import { redactSensitive } from "../security/redact.js";
import { workspaceDigest, type CollectedWorkspaceEvidence } from "../workspace/collect-workspace.js";
import { deriveNextAction, resultOutcome, toolExitCode, type DerivedActionFact } from "./derive-next-action.js";
import { validateWorkCapsule } from "./validate-capsule.js";

export type LossSeverity = "critical" | "warning" | "info";

export interface CapsuleLoss {
  readonly code: string;
  readonly severity: LossSeverity;
  readonly description: string;
  readonly affectedFields: readonly string[];
}

export interface CapsuleLineage {
  readonly capsuleId: string;
  readonly rootCapsuleId: string;
  readonly parentCapsuleId?: string;
  readonly hops: ReadonlyArray<{
    readonly sourceAgent: string;
    readonly sourceSessionId: string;
    readonly targetAgent?: string;
    readonly targetSessionId?: string;
    readonly createdAt: string;
  }>;
}

export interface WorkCapsule {
  readonly schemaVersion: "2.0.0";
  readonly source: Record<string, unknown>;
  readonly workspace: Record<string, unknown>;
  readonly currentUserMessage: CapsuleFact;
  readonly objective: CapsuleFact;
  readonly constraints: readonly CapsuleFact[];
  readonly decisions: readonly CapsuleFact[];
  readonly failedAttempts: readonly CapsuleFailedAttempt[];
  readonly completed: readonly CapsuleFact[];
  readonly pending: readonly CapsuleFact[];
  readonly nextAction: CapsuleNextAction;
  readonly files: readonly CapsuleFile[];
  readonly commands: readonly CapsuleCommand[];
  readonly validations: readonly CapsuleValidation[];
  readonly openQuestions: readonly CapsuleFact[];
  readonly evidenceRefs: readonly Record<string, unknown>[];
  readonly losses: readonly CapsuleLoss[];
  readonly lineage: CapsuleLineage;
}

export interface CapsuleFact {
  readonly text: string;
  readonly evidenceRefs: readonly string[];
  readonly inferred: boolean;
}

export interface CapsuleNextAction {
  readonly first: CapsuleFact;
  readonly then: readonly CapsuleFact[];
  readonly forbiddenBefore: readonly CapsuleFact[];
}

export interface CapsuleFailedAttempt {
  readonly attempt: string;
  readonly outcome: string;
  readonly reason?: string;
  readonly evidenceRefs: readonly string[];
  readonly inferred: boolean;
}

export interface CapsuleFile {
  readonly path: string;
  readonly kind: "modified" | "created" | "deleted" | "referenced" | "attachment";
  readonly sha256?: string;
  readonly availableToTarget?: boolean;
  readonly evidenceRefs: readonly string[];
}

export interface CapsuleCommand {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode?: number;
  readonly executedAt?: string;
  readonly evidenceRefs: readonly string[];
}

export interface CapsuleValidation {
  readonly name: string;
  readonly status: "passed" | "failed" | "partial" | "unknown";
  readonly summary: string;
  readonly executedAt?: string;
  readonly gitHead?: string;
  readonly evidenceRefs: readonly string[];
}

export interface BuildCapsuleOptions {
  readonly now?: () => Date;
  readonly allowSensitive?: boolean;
  readonly force?: boolean;
  readonly parentCapsule?: WorkCapsule;
  readonly sourceSnapshot?: SourceSnapshot;
}

export interface CapsuleBuildResult {
  readonly capsule: WorkCapsule;
  readonly receipt: {
    readonly canContinue: boolean;
    readonly forced: boolean;
    readonly criticalLosses: number;
    readonly warnings: number;
    readonly information: number;
    readonly losses: readonly CapsuleLoss[];
  };
}

export class CapsuleBuildError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CapsuleBuildError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fact(event: CanonicalSourceEvent, evidenceRef: string, inferred = false): CapsuleFact {
  if (event.text === undefined || event.text.length === 0) {
    throw new CapsuleBuildError("EMPTY_FACT", `event ${event.id} has no fact text`);
  }
  return { text: event.text, evidenceRefs: [evidenceRef], inferred };
}

function commandText(event: CanonicalSourceEvent): string | undefined {
  if (event.text === undefined) {
    return undefined;
  }
  try {
    const input = JSON.parse(event.text) as Record<string, unknown>;
    const command = input.cmd ?? input.command;
    return typeof command === "string" && command.length > 0 ? command : event.text;
  } catch {
    return event.text;
  }
}

function validationStatus(text: string | undefined): "passed" | "failed" | "unknown" {
  const outcome = text === undefined ? "unknown" : resultOutcome(text);
  return outcome === "successful" ? "passed" : outcome;
}

function excerpt(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const marker = "[output abridged]";
  if (limit < 2048) return marker;
  const diagnostic = text.match(/^.{0,100}(?:\berror\b|\bfailed\b|异常|失败|错误).{0,240}/imu)?.[0];
  const middle = diagnostic ? '\n' + marker + '\n' + diagnostic + '\n' + marker + '\n' : '\n' + marker + '\n';
  const side = Math.floor((limit - Buffer.byteLength(middle)) / 2);
  let end = side;
  let start = bytes.length - side;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", 0, end) + middle + bytes.toString("utf8", start);
}

function boundToolOutputs(capsule: WorkCapsule, losses: CapsuleLoss[]): WorkCapsule {
  const recent = [...capsule.validations].reverse();
  const ordered = [...new Set([...recent.slice(0, 1), ...recent.filter(v => v.status === "failed"), ...recent])];
  const shortened = new Map<string, CapsuleValidation>();
  let remaining = 24 * 1024;
  for (const validation of ordered) {
    const summary = excerpt(validation.summary, Math.min(4096, remaining));
    remaining -= Buffer.byteLength(summary);
    if (summary !== validation.summary) {
      shortened.set(validation.evidenceRefs[0]!, { ...validation, summary });
    }
  }
  if (shortened.size === 0) return capsule;
  losses.push({
    code: "TOOL_OUTPUTS_ABRIDGED",
    severity: "warning",
    description: shortened.size + " long tool outputs were shortened. Full results remain in the local source session.",
    affectedFields: ["validations", "failedAttempts", "nextAction"]
  });
  const first = capsule.nextAction.first;
  const latest = shortened.get(first.evidenceRefs[0]!);
  const action = latest?.status === "failed"
    ? "Investigate and resolve the latest failed validation"
    : "Review the latest source result before continuing";
  return {
    ...capsule,
    validations: capsule.validations.map(v => shortened.get(v.evidenceRefs[0]!) ?? v),
    failedAttempts: capsule.failedAttempts.map(attempt => {
      const validation = shortened.get(attempt.evidenceRefs[0]!);
      return validation ? { ...attempt, attempt: "See validation " + validation.name } : attempt;
    }),
    nextAction: !latest || latest.status === "passed" ? capsule.nextAction : {
      ...capsule.nextAction, first: { ...first, text: action + " (" + latest.name + ")." }
    }
  };
}

function uniqueEventIds(events: readonly CanonicalSourceEvent[]): void {
  const ids = new Set<string>();
  for (const event of events) {
    if (ids.has(event.id)) {
      throw new CapsuleBuildError("DUPLICATE_EVIDENCE_ID", `duplicate evidence id ${event.id}`);
    }
    ids.add(event.id);
  }
}

function inheritedEvidence(parent: WorkCapsule | undefined): Record<string, unknown>[] {
  if (parent === undefined) {
    return [];
  }
  return parent.evidenceRefs.map((evidence) => ({ ...evidence }));
}

function lineage(
  session: SourceSession,
  capturedAt: string,
  evidenceFingerprint: string,
  parent: WorkCapsule | undefined
): CapsuleLineage {
  const capsuleId = `capsule-${sha256(`${session.agent}:${session.id}:${evidenceFingerprint}`).slice(0, 24)}`;
  const hop = {
    sourceAgent: session.agent,
    sourceSessionId: session.id,
    createdAt: capturedAt
  };
  if (parent === undefined) {
    return { capsuleId, rootCapsuleId: capsuleId, hops: [hop] };
  }
  return {
    capsuleId,
    rootCapsuleId: parent.lineage.rootCapsuleId,
    parentCapsuleId: parent.lineage.capsuleId,
    hops: [...parent.lineage.hops, hop]
  };
}

function lossReceipt(losses: readonly CapsuleLoss[], force: boolean): CapsuleBuildResult["receipt"] {
  const criticalLosses = losses.filter((loss) => loss.severity === "critical").length;
  return {
    canContinue: criticalLosses === 0 || force,
    forced: criticalLosses > 0 && force,
    criticalLosses,
    warnings: losses.filter((loss) => loss.severity === "warning").length,
    information: losses.filter((loss) => loss.severity === "info").length,
    losses
  };
}

export function buildWorkCapsule(
  session: SourceSession,
  events: readonly CanonicalSourceEvent[],
  workspaceEvidence: CollectedWorkspaceEvidence,
  options: BuildCapsuleOptions = {}
): CapsuleBuildResult {
  uniqueEventIds(events);
  const eventEvidenceIds = new Map(
    events.map((event) => [
      event.id,
      `event:${sha256(`${session.agent}:${session.id}:${event.id}`).slice(0, 24)}`
    ])
  );
  const eventEvidenceId = (event: CanonicalSourceEvent): string => eventEvidenceIds.get(event.id)!;
  const userMessages = events.filter((event) => event.kind === "user-message" && event.text !== undefined);
  const assistantMessages = events.filter((event) =>
    (event.kind === "assistant-message" || event.kind === "agent-checkpoint")
    && event.text !== undefined
  );
  const checkpointMessages = events.filter((event) =>
    event.kind === "agent-checkpoint" && event.text !== undefined
  );
  const hasActiveCheckpoint = events.some((event) => event.kind === "agent-checkpoint");
  const currentUserMessage = userMessages.at(-1);
  const objective = userMessages[0];
  if (currentUserMessage === undefined || objective === undefined) {
    throw new CapsuleBuildError(
      "CURRENT_USER_MESSAGE_MISSING",
      "A Work Capsule requires at least one complete user message"
    );
  }

  const capturedAt = (options.now ?? (() => new Date()))().toISOString();
  const losses: CapsuleLoss[] = [
    {
      code: "DETERMINISTIC_SEMANTIC_HEURISTIC",
      severity: "warning",
      description: "Semantic categories use event roles and conservative text heuristics.",
      affectedFields: ["constraints", "decisions", "failedAttempts", "completed", "pending", "nextAction"]
    },
    {
      code: "HIDDEN_AGENT_STATE_UNAVAILABLE",
      severity: "info",
      description: "Hidden reasoning, prompt caches, and native tool state are not transferable.",
      affectedFields: []
    }
  ];
  if (assistantMessages.length === 0) {
    losses.push({
      code: "ASSISTANT_STATE_MISSING",
      severity: "critical",
      description: "No complete assistant state was found in the source session.",
      affectedFields: ["decisions", "completed"]
    });
  }
  if (hasActiveCheckpoint) {
    losses.push(
      {
        code: "SOURCE_AGENT_CHECKPOINT",
        severity: "warning",
        description: "The source agent supplied a complete checkpoint through stdin; its claims are explicit but not independently verified.",
        affectedFields: ["decisions", "completed", "pending"]
      },
      {
        code: "NATIVE_PARTIAL_ASSISTANT_OUTPUT_EXCLUDED",
        severity: "info",
        description: "Only complete native events and the explicit checkpoint were transferred; partial native assistant output was excluded.",
        affectedFields: ["decisions", "completed"]
      }
    );
  }
  if (options.sourceSnapshot?.changedDuringCapture === true) {
    losses.push({
      code: "APPEND_DURING_SOURCE_CAPTURE",
      severity: "info",
      description: "The native session appended during capture; the verified starting byte prefix is the snapshot of record.",
      affectedFields: []
    });
  }
  if (options.sourceSnapshot?.trailingFragmentIgnored === true) {
    losses.push({
      code: "TRAILING_SOURCE_FRAGMENT_IGNORED",
      severity: "info",
      description: "An incomplete trailing native event was excluded from evidence.",
      affectedFields: []
    });
  }

  const attachments = events.filter((event) => event.kind === "attachment");
  if (attachments.length > 0) {
    losses.push({
      code: "ATTACHMENTS_NOT_TRANSFERRED",
      severity: "warning",
      description: `${attachments.length} local attachment reference(s) require target capability checks.`,
      affectedFields: ["files"]
    });
  }

  const workspaceHash = workspaceDigest(workspaceEvidence);
  const workspaceEvidenceId = `workspace:${workspaceHash.slice(0, 24)}`;
  const workspaceEvidenceRef = workspaceEvidence.workspace.git === undefined
    ? []
    : [{
        id: workspaceEvidenceId,
        kind: "git",
        locator: workspaceEvidence.workspace.primaryRoot,
        sha256: workspaceHash
      }];
  const instructionEvidenceRefs = workspaceEvidence.workspace.instructionFiles.map((instruction) => ({
    id: `instruction:${instruction.sha256.slice(0, 24)}`,
    kind: "instruction",
    locator: instruction.path,
    sha256: instruction.sha256
  }));
  const currentEvidenceRefs = events.map((event) => ({
    id: eventEvidenceId(event),
    kind: event.kind === "agent-checkpoint" ? "checkpoint" : "session-event",
    locator: event.locator,
    sha256: sha256(JSON.stringify(event))
  }));
  const sourceSnapshotEvidenceRef = options.sourceSnapshot === undefined
    ? []
    : [{
        id: `snapshot:${sha256(`${session.agent}:${session.id}:${options.sourceSnapshot.sha256}`).slice(0, 24)}`,
        kind: "session-snapshot",
        locator: session.path,
        sha256: options.sourceSnapshot.sha256
      }];
  const seen = new Set<unknown>();
  const evidenceRefs = [
    ...inheritedEvidence(options.parentCapsule),
    ...sourceSnapshotEvidenceRef,
    ...currentEvidenceRefs,
    ...workspaceEvidenceRef,
    ...instructionEvidenceRefs
  ].filter(evidence => {
    if (seen.has(evidence.id)) return false;
    seen.add(evidence.id);
    return true;
  });
  const evidenceFingerprint = sha256(JSON.stringify(evidenceRefs));
  const nextAction = deriveNextAction(events);
  const actionFact = (value: DerivedActionFact): CapsuleFact => ({
    text: value.text,
    evidenceRefs: value.sourceEventIds.map((id) => eventEvidenceIds.get(id)!),
    inferred: value.inferred
  });

  const resultsByCall = new Map<string, CanonicalSourceEvent | undefined>();
  for (const event of events) {
    if (event.kind !== "tool-result" || !event.callId) continue;
    resultsByCall.set(event.callId, resultsByCall.has(event.callId) ? undefined : event);
  }
  const rawCapsule: WorkCapsule = {
    schemaVersion: "2.0.0",
    source: {
      agent: session.agent,
      ...(session.agentVersion === null ? {} : { agentVersion: session.agentVersion }),
      sessionId: session.id,
      sessionLocator: session.path,
      capturedAt,
      ...(options.sourceSnapshot === undefined ? {} : { snapshot: options.sourceSnapshot })
    },
    workspace: workspaceEvidence.workspace,
    currentUserMessage: fact(currentUserMessage, eventEvidenceId(currentUserMessage)),
    objective: fact(objective, eventEvidenceId(objective)),
    constraints: userMessages.map((event) => fact(event, eventEvidenceId(event))),
    decisions: assistantMessages.map((event) => fact(event, eventEvidenceId(event))),
    failedAttempts: events
      .filter((event) => validationStatus(event.text) === "failed")
      .map((event) => ({
        attempt: event.text!,
        outcome: "The source marks this path as failed, rejected, reverted, or unresolved.",
        evidenceRefs: [eventEvidenceId(event)],
        inferred: true
      })),
    completed: assistantMessages.map((event) => fact(event, eventEvidenceId(event))),
    pending: [
      fact(currentUserMessage, eventEvidenceId(currentUserMessage)),
      ...checkpointMessages.map((event) => fact(event, eventEvidenceId(event)))
    ],
    nextAction: {
      first: actionFact(nextAction.first),
      then: nextAction.then.map(actionFact),
      forbiddenBefore: nextAction.forbiddenBefore.map(actionFact)
    },
    files: [
      ...workspaceEvidence.files.map((file) => ({
        ...file,
        evidenceRefs: workspaceEvidence.workspace.git === undefined ? [] : [workspaceEvidenceId]
      })),
      ...attachments.map((event) => ({
        path: event.attachmentPath ?? "unavailable-attachment",
        kind: "attachment" as const,
        availableToTarget: false,
        evidenceRefs: [eventEvidenceId(event)]
      }))
    ],
    commands: events
      .filter((event) => event.kind === "tool-call")
      .map((event) => ({ event, command: commandText(event) }))
      .filter((entry): entry is { event: CanonicalSourceEvent; command: string } => entry.command !== undefined)
      .map(({ event, command }) => {
        const result = event.callId ? resultsByCall.get(event.callId) : undefined;
        const exitCode = result?.text ? toolExitCode(result.text) : undefined;
        return {
          command,
          cwd: workspaceEvidence.workspace.primaryRoot,
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(event.timestamp === null ? {} : { executedAt: event.timestamp }),
          evidenceRefs: result ? [eventEvidenceId(event), eventEvidenceId(result)] : [eventEvidenceId(event)]
        };
      }),
    validations: events
      .filter((event) => event.kind === "tool-result")
      .map((event) => ({
        name: event.toolName ?? `Source tool result ${event.callId ?? event.id}`,
        status: validationStatus(event.text),
        summary: event.text ?? "Tool result content unavailable",
        ...(event.timestamp === null ? {} : { executedAt: event.timestamp }),
        evidenceRefs: [eventEvidenceId(event)]
      })),
    openQuestions: events
      .filter(event => event.kind !== "tool-result" && event.text?.trim().match(/[?？]$/))
      .map((event) => fact(event, eventEvidenceId(event), true)),
    evidenceRefs,
    losses,
    lineage: lineage(session, capturedAt, evidenceFingerprint, options.parentCapsule)
  };

  const redaction = redactSensitive(rawCapsule, options.allowSensitive === true);
  if (redaction.findings.length > 0) {
    losses.push({
      code: options.allowSensitive === true ? "SENSITIVE_VALUES_ALLOWED" : "SENSITIVE_VALUES_REDACTED",
      severity: "warning",
      description: options.allowSensitive === true
        ? "Sensitive values were included by an explicit one-shot override."
        : "Sensitive values were redacted before rendering or target launch.",
      affectedFields: [...new Set(redaction.findings.map((finding) => finding.location))]
    });
  }
  const capsule = {
    ...boundToolOutputs(redaction.value, losses),
    losses: [...losses]
  } as WorkCapsule;
  const schemaErrors = validateWorkCapsule(capsule);
  if (schemaErrors.length > 0) {
    const summary = schemaErrors
      .map((error) => `${error.instancePath || "/"} ${error.message ?? error.keyword}`)
      .join("; ");
    throw new CapsuleBuildError("CAPSULE_SCHEMA_INVALID", summary);
  }
  const receipt = lossReceipt(losses, options.force === true);
  return { capsule, receipt };
}
