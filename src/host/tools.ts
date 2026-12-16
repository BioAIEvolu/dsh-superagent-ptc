import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ParameterSchemaSpec, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-session-query";
import {
  type CoreError,
  type CoreResult,
  type CreateRunInput,
  type EvidenceKind,
  type EvidenceResult,
  type JsonValue,
  type Mandate,
  type ObligationDelta,
  type RecordEvidenceInput,
  type RunState,
  type WorkItemInput,
  type ModelRoute,
  type SetModelPolicyInput,
} from "../core/index.ts";
import { HostError, errorMessage } from "./errors.ts";
import {
  mandateDeliveryReceipt,
  observeNativeEvent,
  readNativeEvents,
  resultFromNativeFacts,
  sanitizeModelReceipt,
  verifyMandateDelivery,
} from "./evidence.ts";
import { assertNativeMember, nativeMemberAddresses, rootOf } from "./native.ts";
import { projectRoot } from "./projection.ts";
import type { RunRepository } from "./store.ts";
import { successfulMutatingEvents } from "./guard.ts";
import { canUseSuperTools } from "./access.ts";
import { assertNativeStandardReviewer, REVIEWER_COMPOSITION_GUIDANCE } from "./reviewer.ts";
import { assertRouteSwitchAllowsWork, inspectMandateRoute, routePolicyView, switchMandateRoute } from "./routing.ts";
import { SUPER_TOOL_PARAMETERS, TOOL_OUTPUT } from "./tool-schemas.ts";

export interface ToolResultValue {
  ok: boolean;
  state: JsonValue;
  value?: JsonValue;
  error?: { code: string; message: string; details?: JsonValue };
}

const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
const record = (args: unknown): Record<string, unknown> => args as Record<string, unknown>;
const stringArg = (args: Record<string, unknown>, key: string): string => {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") throw new HostError("INVALID_TRANSITION", `${key} is required`);
  return value;
};
const guardArgs = (args: Record<string, unknown>) => ({
  expectedRevision: args.expectedRevision,
  expectedGeneration: args.expectedGeneration,
} as { expectedRevision: number; expectedGeneration: number });

function success<T>(result: CoreResult<T>): ToolResultValue {
  if (!result.ok) return failure(result.error, result.state);
  return { ok: true, state: toJson(result.state), value: toJson(result.value) };
}
function okValue(state: RunState | null, value: unknown): ToolResultValue {
  return { ok: true, state: toJson(state), value: toJson(value) };
}
function failure(error: CoreError | HostError, state: RunState | null = null): ToolResultValue {
  return {
    ok: false,
    state: toJson(state),
    error: { code: error.code, message: error.message, ...(error.details ? { details: toJson(error.details) } : {}) },
  };
}

export function currentMandate(state: RunState | null, mandateId: string): Mandate {
  const mandate = state?.mandates[mandateId];
  if (!mandate) throw new HostError("MANDATE_REQUIRED", "mandate does not exist in the current root run");
  const item = state?.workItems[mandate.workItemId];
  if (!state || !item || item.currentMandateId !== mandate.id || item.status === "superseded" ||
      mandate.status === "superseded" || mandate.generation !== state.run.generation || mandate.attempt !== item.attempt) {
    throw new HostError("MANDATE_STALE", "mandate is rejected, superseded, unknown, or outside the current attempt/generation");
  }
  return mandate;
}

function coverageTarget(state: RunState, mandate: Mandate, args: Record<string, unknown>): { obligationId: string; sourceId?: string } {
  const item = state.workItems[mandate.workItemId];
  const candidates = item.obligationIds.flatMap(id => {
    const obligation = state.obligations[id];
    return obligation?.kind === "coverage" &&
      (obligation as { verification?: unknown }).verification === "mandate_delivery" &&
      obligation.status !== "superseded" && obligation.status !== "waived" ? [obligation] : [];
  });
  const obligationId = args.obligationId === undefined ? undefined : stringArg(args, "obligationId");
  const sourceId = args.sourceId === undefined ? undefined : stringArg(args, "sourceId");
  let matches = candidates;
  if (obligationId) matches = matches.filter(obligation => obligation.id === obligationId);
  if (sourceId) matches = matches.filter(obligation => obligation.sourceId === sourceId);
  if (matches.length !== 1 || (candidates.length > 1 && !obligationId && !sourceId)) {
    throw new HostError("COVERAGE_OBLIGATION_REQUIRED", "coverage verify requires one unambiguous active obligation explicitly marked verification=mandate_delivery", {
      workItemId: mandate.workItemId,
      candidateIds: candidates.map(obligation => obligation.id),
    });
  }
  const obligation = matches[0]!;
  return { obligationId: obligation.id, ...(obligation.sourceId ? { sourceId: obligation.sourceId } : {}) };
}

function assertRoot(actorId: string, rootId: string): void {
  if (actorId !== rootId) throw new HostError("ACTOR_MISMATCH", "only the native root Lead may perform this operation");
}
async function assertReviewerReadonly(ctx: Context, reviewerId: string, sinceSeq?: number): Promise<void> {
  const events = await readNativeEvents(ctx, reviewerId);
  // Only scan events at/after the reviewer's binding boundary (when provided). Pre-binding
  // activity (e.g. a SessionId lookup before the Mandate existed) is not part of the
  // Reviewer's mandate execution and must not retroactively invalidate it.
  const scoped = sinceSeq === undefined ? events : events.filter(event => Number((event as { seq?: unknown }).seq) >= sinceSeq);
  const violations = successfulMutatingEvents(scoped);
  if (violations.length) throw new HostError("REVIEWER_NOT_READONLY", "reviewer has successful mutating or unknown native tool receipts", {
    receipts: violations.slice(0, 20).map(item => ({ seq: item.seq, toolName: item.toolName, operation: item.operation })),
  });
}

async function executeSuperTool(name: keyof typeof SUPER_TOOL_PARAMETERS, ctx: Context, repository: RunRepository, raw: unknown, exec: ToolRunContext): Promise<ToolResultValue> {
  const args = record(raw);
  const actorId = exec.agent?.id;
  const root = rootOf(ctx, exec.agent);
  if (!actorId) throw new HostError("TOOL_CONTEXT_UNAVAILABLE", "calling Agent has no native SessionId");
  const sessionId = root.id;
  if (name === "super_snapshot") return okValue(repository.read(sessionId), await projectRoot(ctx, repository, root, exec.signal));

  if (name === "super_run") {
    const action = stringArg(args, "action");
    if (action === "show") return okValue(repository.read(sessionId), repository.read(sessionId));
    assertRoot(actorId, sessionId);
    if (action === "create") {
      const input: CreateRunInput = {
        sessionId,
        objective: stringArg(args, "objective"),
        definitionOfDone: stringArg(args, "definitionOfDone"),
        obligations: (args.obligations ?? []) as CreateRunInput["obligations"],
        ...(args.gatePolicy ? { gatePolicy: args.gatePolicy as CreateRunInput["gatePolicy"] } : {}),
      };
      return success(await repository.create(sessionId, input));
    }
    if (action === "recover") return success(await repository.recover(sessionId));
    return success(await repository.transact<unknown>(sessionId, core => {
      if (action === "plan") return core.planWorkItems({ ...guardArgs(args), items: args.items as WorkItemInput[] });
      if (action === "pause") return core.pauseRun(guardArgs(args));
      if (action === "resume") return core.resumeRun(guardArgs(args));
      if (action === "complete") return core.completeRun(guardArgs(args));
      if (action === "replan") return core.applyUserInstruction({
        ...guardArgs(args), runId: repository.read(sessionId)?.run.id ?? "", instruction: stringArg(args, "instruction"),
        obligationDelta: (args.obligationDelta ?? []) as ObligationDelta[],
        ...(args.workItemRevisions !== undefined ? { workItemRevisions: args.workItemRevisions as WorkItemInput[] } : {}),
      });
      throw new HostError("INVALID_TRANSITION", `unknown super_run action ${action}`);
    }));
  }

  if (name === "super_anchor") {
    const action = stringArg(args, "action");
    const state = repository.read(sessionId);
    if (action === "show") return okValue(state, state?.anchors[state.run.currentAnchorId] ?? null);
    if (action === "history") return okValue(state, Object.values(state?.anchors ?? {}).sort((a, b) => a.version - b.version));
    assertRoot(actorId, sessionId);
    if (action !== "create") throw new HostError("INVALID_TRANSITION", `unknown super_anchor action ${action}`);
    return success(await repository.transact(sessionId, core => core.applyUserInstruction({
      ...guardArgs(args), runId: state?.run.id ?? "", instruction: stringArg(args, "instruction"),
      obligationDelta: (args.obligationDelta ?? []) as ObligationDelta[],
    })));
  }

  if (name === "super_route") {
    const action = stringArg(args, "action");
    const state = repository.read(sessionId);
    assertRoot(actorId, sessionId);
    if (action === "show") return okValue(state, routePolicyView(state));
    if (action === "inspect") {
      return okValue(state, await inspectMandateRoute(ctx, state, stringArg(args, "mandateId"), stringArg(args, "targetRole") as "worker" | "reviewer", exec.signal));
    }
    if (action === "set") {
      return success(await repository.transact(sessionId, core => core.setModelPolicy({ ...guardArgs(args), policy: args.policy as SetModelPolicyInput["policy"] })));
    }
    if (action === "switch") {
      return success(await switchMandateRoute(ctx, repository, sessionId, {
        mandateId: stringArg(args, "mandateId"), targetRole: stringArg(args, "targetRole") as "worker" | "reviewer",
        to: args.to as ModelRoute, failureCode: stringArg(args, "failureCode"), reason: stringArg(args, "reason"),
      }));
    }
    throw new HostError("INVALID_TRANSITION", `unknown super_route action ${action}`);
  }

  if (name === "super_mandate") {
    const action = stringArg(args, "action");
    const state = repository.read(sessionId);
    if (action === "show") {
      const mandateId = typeof args.mandateId === "string" ? args.mandateId : undefined;
      return okValue(state, mandateId ? state?.mandates[mandateId] ?? null : Object.values(state?.mandates ?? {}));
    }
    if (action === "report") {
      const mandate = currentMandate(state, stringArg(args, "mandateId"));
      assertRouteSwitchAllowsWork(mandate);
      const boundWorker = mandate.workerAgentId ?? mandate.workerId;
      if (actorId !== boundWorker) throw new HostError("ACTOR_MISMATCH", "calling native Agent is not the bound Worker");
      return success(await repository.transact(sessionId, core => core.reportWorkerDone({
        ...guardArgs(args), mandateId: mandate.id, workerId: mandate.workerId, summary: stringArg(args, "summary"),
      })));
    }
    assertRoot(actorId, sessionId);
    if (action === "prepare") {
      const workerAgentId = stringArg(args, "workerAgentId");
      const reviewerAgentId = stringArg(args, "reviewerAgentId");
      if (workerAgentId === sessionId || reviewerAgentId === sessionId || workerAgentId === reviewerAgentId) {
        throw new HostError("REVIEWER_SAME_AS_WORKER", "Worker and Reviewer must be distinct native descendants, not root or aliases");
      }
      await assertNativeMember(ctx, root, workerAgentId, exec.signal);
      await assertNativeMember(ctx, root, reviewerAgentId, exec.signal);
      return success(await repository.transact(sessionId, core => core.prepareMandate({
        ...guardArgs(args), workItemId: stringArg(args, "workItemId"), workerId: workerAgentId,
        reviewerId: reviewerAgentId, knownFailures: (args.knownFailures ?? []) as string[],
        ...(typeof args.routeReason === "string" ? { routeReason: args.routeReason } : {}),
      })));
    }
    if (action === "bind") {
      const mandate = currentMandate(state, stringArg(args, "mandateId"));
      const workerAgentId = stringArg(args, "workerAgentId");
      if (workerAgentId !== mandate.workerId) throw new HostError("ACTOR_MISMATCH", "native Worker binding differs from prepared Mandate");
      await assertNativeMember(ctx, root, workerAgentId, exec.signal);
      const nativeTaskId = typeof args.nativeTaskId === "string" ? args.nativeTaskId : undefined;
      if (nativeTaskId) {
        if (!ctx.agentTeams.isEnabled(root)) throw new HostError("TEAM_DISABLED", "cannot bind a native Team task while Team is disabled");
        ctx.agentTeams.getTask(root, nativeTaskId as never);
      }
      return success(await repository.transact(sessionId, core => core.bindExecution({
        ...guardArgs(args), mandateId: mandate.id, workerAgentId, ...(nativeTaskId ? { nativeTaskId } : {}),
      })));
    }
    if (action === "bindReviewer") {
      const mandate = currentMandate(state, stringArg(args, "mandateId"));
      if (mandate.status !== "reported_done") {
        throw new HostError("INVALID_TRANSITION", "Reviewer binding and wake require the current Worker to be reported_done", {
          mandateId: mandate.id,
          status: mandate.status,
        });
      }
      const reviewerAgentId = stringArg(args, "reviewerAgentId");
      if (reviewerAgentId === (mandate.workerAgentId ?? mandate.workerId)) throw new HostError("REVIEWER_SAME_AS_WORKER", "Reviewer cannot be the Worker");
      if (reviewerAgentId !== mandate.reviewerId) throw new HostError("ACTOR_MISMATCH", "this adapter binds the prepared native Reviewer; reassignment requires a new Mandate");
      await assertNativeMember(ctx, root, reviewerAgentId, exec.signal);
      const bound = await repository.transact(sessionId, core => core.bindReviewer({
        ...guardArgs(args), mandateId: mandate.id, reviewerAgentId,
      }));
      if (!bound.ok) return success(bound);
      const instruction = [
        "You are the bound native standard Reviewer. Work read-only; Lead must not review on your behalf.",
        `Mandate: ${mandate.id}; Reviewer: ${reviewerAgentId}; WorkItem: ${mandate.workItemId}; attempt: ${mandate.attempt}; generation: ${mandate.generation}; anchorVersion: ${mandate.anchorVersion}.`,
        `Acceptance: ${mandate.acceptance.join(" | ")}`,
        "Available tool declarations in your next native request: super_snapshot, super_evidence, super_review, super_run, super_anchor, super_mandate, super_route.",
        "FIRST ACTION: actually invoke super_snapshot({}) and read the returned JSON. Do not inventory, infer, or discuss tool availability before this call, and do not reply that the tools are unavailable.",
        "NEXT ACTIONS AFTER SNAPSHOT: for this exact Mandate/attempt, record or observe evidence with super_evidence, then super_review evaluate, decide, and release only when every required gate passes. If super_snapshot fails, return its real error and stop.",
        "Use only native read/sessionQuery plus super_snapshot, super_evidence and super_review for your Reviewer work. Do not write/edit files, use shell/run_code, spawn agents, or claim additional permissions.",
        `Next write starts at expectedRevision=${bound.state.run.revision}, expectedGeneration=${bound.state.run.generation}; refresh super_snapshot({}) after every committed action and use current CAS values.`,
        "Worker reported_done is not accepted. Missing/stale/unknown evidence or any write/unknown operation blocks release.",
      ].join("\n");
      try {
        await ctx.subagents.sendMessage(root, reviewerAgentId as never, [{ type: "text", text: instruction }], { signal: exec.signal });
      } catch (error) {
        throw new HostError("REVIEWER_WAKE_FAILED", "Reviewer binding is durable, but native sendMessage failed; the Reviewer was not confirmed awake", {
          mandateId: mandate.id,
          reviewerAgentId,
          cause: error instanceof Error ? error.message : String(error),
        });
      }
      return success(bound);
    }
    throw new HostError("INVALID_TRANSITION", `unknown super_mandate action ${action}`);
  }

  if (name === "super_evidence") {
    const action = stringArg(args, "action");
    const state = repository.read(sessionId);
    if (action === "list") return okValue(state, Object.values(state?.evidence ?? {}));
    const mandate = currentMandate(state, stringArg(args, "mandateId"));
    assertRouteSwitchAllowsWork(mandate);
    const workItemId = stringArg(args, "workItemId");
    if (mandate.workItemId !== workItemId) throw new HostError("MANDATE_REQUIRED", "mandate does not belong to workItemId");
    if (action === "verify") {
      if (actorId !== sessionId && actorId !== mandate.workerAgentId && actorId !== mandate.reviewerAgentId) {
        throw new HostError("ACTOR_MISMATCH", "mandate_delivery verify requires the root Lead or the formally bound current Worker/Reviewer");
      }
      if (stringArg(args, "verification") !== "mandate_delivery") {
        throw new HostError("EVIDENCE_VERIFICATION_UNSUPPORTED", "only verification=mandate_delivery is supported");
      }
      const kind = args.kind === undefined ? "coverage" : stringArg(args, "kind");
      if (kind !== "coverage" && kind !== "host_contract") {
        throw new HostError("EVIDENCE_VERIFICATION_UNSUPPORTED", "mandate_delivery verify supports only kind=coverage or kind=host_contract");
      }
      const target = kind === "coverage" ? coverageTarget(state!, mandate, args) : undefined;
      const workerNativeAgentId = mandate.workerAgentId;
      if (!workerNativeAgentId) throw new HostError("ACTOR_MISMATCH", "mandate_delivery requires a formally bound current Worker");
      const workerAddresses = await nativeMemberAddresses(ctx, root, workerNativeAgentId, exec.signal);
      const [rootEvents, workerEvents] = await Promise.all([
        readNativeEvents(ctx, sessionId),
        readNativeEvents(ctx, workerNativeAgentId),
      ]);
      const observation = verifyMandateDelivery({
        mandate, rootNativeAgentId: sessionId, workerNativeAgentId, workerAddresses, rootEvents, workerEvents,
      });
      const input: RecordEvidenceInput = {
        ...guardArgs(args), workItemId, mandateId: mandate.id, attempt: mandate.attempt,
        kind, result: observation.result,
        sourceActor: "host", sourceRole: "host",
        receipt: mandateDeliveryReceipt({
          mandate, rootNativeAgentId: sessionId, workerNativeAgentId, kind,
          ...(target ? {
            obligationId: target.obligationId,
            ...(target.sourceId ? { sourceId: target.sourceId } : {}),
          } : {}),
          observation,
        }),
        summary: `Host mandate_delivery ${observation.result}: ${observation.reason}; lead=${sessionId}#${observation.lead?.eventSeq ?? "missing"}; worker=${workerNativeAgentId}#${observation.worker?.eventSeq ?? "missing"}`,
      };
      // Dedicated Host verification writes domain evidence directly; its own tool receipt is never evidence input.
      return success(await repository.transact(sessionId, core => core.recordEvidence(input)));
    }
    let input: RecordEvidenceInput;
    if (action === "observe") {
      const observedSessionId = typeof args.sessionId === "string" ? args.sessionId : actorId;
      await assertNativeMember(ctx, root, observedSessionId, exec.signal);
      const eventSeq = args.eventSeq;
      if (typeof eventSeq !== "number") throw new HostError("EVIDENCE_EVENT_NOT_FOUND", "eventSeq is required");
      const observed = await observeNativeEvent(ctx, observedSessionId, eventSeq);
      const kind = stringArg(args, "kind") as EvidenceKind;
      if (observed.facts.toolName === "super_evidence" && observed.facts.action === "verify") {
        throw new HostError("EVIDENCE_EVENT_UNSUPPORTED", "a super_evidence verify receipt cannot be observed again as evidence");
      }
      if (kind === "coverage" || kind === "host_contract") {
        throw new HostError("EVIDENCE_VERIFICATION_REQUIRED", "coverage and host_contract require a dedicated trusted Host verification, not generic shell/tool result text");
      }
      const reviewerId = mandate.reviewerAgentId;
      const violations = reviewerId && observedSessionId === reviewerId ? successfulMutatingEvents(observed.events).filter(item => item.seq === eventSeq) : [];
      const receipt = { ...observed.receipt, ...(violations.length ? { write: true, operation: violations[0].operation } : {}) };
      input = {
        ...guardArgs(args), workItemId, mandateId: mandate.id, attempt: mandate.attempt, kind,
        result: violations.length ? "fail" : resultFromNativeFacts(kind, observed.facts),
        sourceActor: "host", sourceRole: "host", receipt,
        summary: `Host observed ${observed.facts.toolName ?? "native tool"} at ${observedSessionId}#${eventSeq}`,
      };
    } else if (action === "record") {
      const isWorker = mandate.workerAgentId !== undefined && actorId === mandate.workerAgentId;
      const isReviewer = mandate.reviewerAgentId !== undefined && actorId === mandate.reviewerAgentId;
      if (!isWorker && !isReviewer) {
        throw new HostError("ACTOR_MISMATCH", "model evidence requires the formally bound current native Worker or Reviewer");
      }
      const modelKind = stringArg(args, "kind") as EvidenceKind;
      if (isWorker && modelKind === "coverage") {
        throw new HostError("EVIDENCE_VERIFICATION_REQUIRED", "Worker self-reported coverage is forbidden; use an independent Reviewer or dedicated Host verification");
      }
      if (modelKind === "host_receipt" || modelKind === "host_contract" || modelKind === "user_feedback") {
        throw new HostError("ACTOR_MISMATCH", "host receipts/contracts and user feedback cannot be model-recorded; use their authentic source");
      }
      const result = stringArg(args, "result") as EvidenceResult;
      const receipt = sanitizeModelReceipt((args.receipt ?? {}) as Record<string, JsonValue>);
      if (isReviewer && (receipt.write === true || (receipt.operation !== undefined && receipt.operation !== "read"))) {
        throw new HostError("REVIEWER_NOT_READONLY", "Reviewer write/unknown operation receipt fails closed");
      }
      input = {
        ...guardArgs(args), workItemId, mandateId: mandate.id, attempt: mandate.attempt,
        kind: modelKind, result,
        sourceActor: actorId, sourceRole: isWorker ? "worker" : "reviewer", receipt,
        ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
      };
    } else throw new HostError("INVALID_TRANSITION", `unknown super_evidence action ${action}`);
    return success(await repository.transact(sessionId, core => core.recordEvidence(input)));
  }

  if (name === "super_review") {
    const action = stringArg(args, "action");
    const state = repository.read(sessionId);
    if (action === "evaluate") {
      const workItemId = stringArg(args, "workItemId");
      const currentId = state?.workItems[workItemId]?.currentMandateId;
      const current = currentId ? state?.mandates[currentId] : undefined;
      if (actorId !== sessionId) {
        if (!current?.reviewerAgentId || actorId !== current.reviewerAgentId) {
          throw new HostError("ACTOR_MISMATCH", "Reviewer evaluation requires the formally bound current Reviewer");
        }
        await assertNativeStandardReviewer(ctx, exec.agent!, exec.signal);
      }
      const gate = repository.evaluate(sessionId).find(item => item.workItemId === workItemId);
      if (!gate) throw new HostError("ITEM_NOT_FOUND", "work item does not exist");
      return okValue(state, gate);
    }
    const mandate = currentMandate(state, stringArg(args, "mandateId"));
    assertRouteSwitchAllowsWork(mandate);
    const reviewerId = mandate.reviewerAgentId;
    if (!reviewerId || actorId !== reviewerId || actorId === mandate.workerAgentId) {
      throw new HostError("ACTOR_MISMATCH", "calling native Agent is not the independent formally bound current Reviewer");
    }
    await assertNativeStandardReviewer(ctx, exec.agent!, exec.signal);
    await assertReviewerReadonly(ctx, reviewerId);
    if (action === "decide") {
      return success(await repository.transact(sessionId, core => core.submitReview({
        ...guardArgs(args), workItemId: stringArg(args, "workItemId"), mandateId: mandate.id,
        attempt: mandate.attempt, reviewerId: mandate.reviewerId,
        result: stringArg(args, "result") as EvidenceResult, evidenceIds: (args.evidenceIds ?? []) as string[],
      })));
    }
    if (action === "release") {
      return success(await repository.transact(sessionId, core => core.releaseWorkItem({
        ...guardArgs(args), workItemId: stringArg(args, "workItemId"), reviewerId: mandate.reviewerId,
      })));
    }
    throw new HostError("INVALID_TRANSITION", `unknown super_review action ${action}`);
  }
  throw new HostError("INVALID_TRANSITION", `unknown tool ${name}`);
}

function safeState(repository: RunRepository, ctx: Context, exec: ToolRunContext): RunState | null {
  try { return repository.read(rootOf(ctx, exec.agent).id); } catch { return null; }
}

function defineSuperTool(ctx: Context, repository: RunRepository, name: keyof typeof SUPER_TOOL_PARAMETERS, description: string, parameters: ParameterSchemaSpec, readAction?: (args: unknown) => boolean) {
  return defineTool({
    name,
    description,
    parameters,
    output: TOOL_OUTPUT,
    ...(readAction ? { isConcurrencySafe: readAction } : {}),
    execute: (async (args: unknown, exec: ToolRunContext) => {
      try { return await executeSuperTool(name, ctx, repository, args, exec); }
      catch (error) {
        if (error instanceof HostError) return failure(error, safeState(repository, ctx, exec));
        return failure(new HostError("HOST_CONTRACT_UNKNOWN", errorMessage(error)), safeState(repository, ctx, exec));
      }
    }) as never,
  });
}

export function registerSuperTools(ctx: Context, repository: RunRepository): () => void {
  const definitions = [
    defineSuperTool(ctx, repository, "super_run", "Operate only the current native root Run. Create/show/plan/pause/resume/replan/recover/complete. Recover verifies the last native SnapshotProof before replacing quarantined state.", SUPER_TOOL_PARAMETERS.super_run, args => record(args).action === "show"),
    defineSuperTool(ctx, repository, "super_anchor", "Create/show/list versioned user-instruction anchors for the current root Run.", SUPER_TOOL_PARAMETERS.super_anchor, args => ["show", "history"].includes(String(record(args).action))),
    defineSuperTool(ctx, repository, "super_mandate", "Prepare/bind native execution and Reviewer SessionIds; bound Worker reports done. No aliases or self-reported roles. " + REVIEWER_COMPOSITION_GUIDANCE, SUPER_TOOL_PARAMETERS.super_mandate, args => record(args).action === "show"),
    defineSuperTool(ctx, repository, "super_evidence", "Record model_reported evidence, observe supported native tool facts, or verify mandate_delivery from real Lead/Worker Sessions and directly record host_observed coverage or host_contract; list current-root evidence.", SUPER_TOOL_PARAMETERS.super_evidence, args => record(args).action === "list"),
    defineSuperTool(ctx, repository, "super_review", "Bound read-only Reviewer evaluates/decides/releases the current attempt using valid evidence. " + REVIEWER_COMPOSITION_GUIDANCE, SUPER_TOOL_PARAMETERS.super_review, args => record(args).action === "evaluate"),
    defineSuperTool(ctx, repository, "super_route", "Root Lead sets/shows the Run model policy, inspects actual native child routes, or performs an authorized bounded switch. Does not create Agents or bypass model pools/permissions.", SUPER_TOOL_PARAMETERS.super_route, args => ["show", "inspect"].includes(String(record(args).action))),
    defineSuperTool(ctx, repository, "super_snapshot", "Read the current native root supervision and native execution projection.", {}, () => true),
  ];
  const registryWorld = typeof (ctx.tools as unknown as { include?: unknown }).include === "function";
  if (!registryWorld) {
    // 0.2.2-rc.5 world: step-time condition evaluated by the host before prompt assembly.
    const legacyRegister = ctx.tools.register as unknown as (definition: unknown, options: { when: (context: { agent: Agent; signal: AbortSignal }) => Promise<boolean> }) => () => void;
    const disposers = definitions.map(definition => legacyRegister(definition, {
      when: ({ agent, signal }) => canUseSuperTools(ctx, repository, agent, signal),
    }));
    return () => { for (const dispose of disposers.reverse()) dispose(); };
  }
  return mountAgentToolRegistry(ctx, repository, definitions);
}

/**
 * 0.3.0-rc.2 world: per-Agent visibility through an AgentToolRegistry included in ctx.tools.
 * Visibility is recomputed for the Agent set on agent/created, on agent-preset/selected, on agent/disposed,
 * and once at load for every existing Agent. A failing or unknown identity gets no super tools (fail closed).
 */
function mountAgentToolRegistry(ctx: Context, repository: RunRepository, definitions: readonly unknown[]): () => void {
  const tools = ctx.tools as unknown as {
    include?: (registry: SuperToolRegistry) => () => void;
  };
  if (typeof tools.include !== "function") {
    throw new Error("host reports the registry world but exposes no ctx.tools.include; refusing to mount super tools");
  }
  const registry = new SuperToolRegistry(definitions);
  const disposers: (() => void)[] = [tools.include(registry)];
  let disposed = false;

  const refreshOne = async (agent: Agent, signal?: AbortSignal): Promise<void> => {
    if (disposed) return;
    try {
      registry.set(agent, (await canUseSuperTools(ctx, repository, agent, signal)) ? registry.names : []);
    } catch {
      registry.set(agent, []);
    }
  };
  const refreshAll = async (): Promise<void> => {
    if (disposed) return;
    const agents = typeof (ctx.agents as { list?: () => Agent[] }).list === "function" ? ctx.agents.list() : [];
    for (const agent of agents) await refreshOne(agent);
  };

  disposers.push(ctx.on("agent/created" as never, ((payload: { agent: Agent; signal?: AbortSignal }) => { void refreshOne(payload.agent, payload.signal); }) as never));
  disposers.push(ctx.on("agent-preset/selected" as never, (() => { void refreshAll(); }) as never));
  disposers.push(ctx.on("agent/disposed" as never, ((payload: { agent: Agent }) => { registry.forget(payload.agent); }) as never));
  void refreshAll();

  return () => {
    disposed = true;
    for (const dispose of disposers.reverse()) dispose();
    registry.dispose();
  };
}

/**
 * Stand-in for the pipeline AgentToolRegistry surface that ctx.tools.include() reads: get/getAll per scope,
 * plus set(agent, names) / forget(agent) for the provider. It is installed by include(), so the root that
 * selects ctx.tools resolves each Agent's visible definitions from here.
 */
class SuperToolRegistry {
  readonly names: readonly string[];
  private readonly definitions: Map<string, unknown>;
  private readonly visible = new WeakMap<object, Set<string>>();
  constructor(definitions: readonly unknown[]) {
    this.definitions = new Map(definitions.map(definition => [(definition as { name: string }).name, definition]));
    this.names = [...this.definitions.keys()];
  }
  get(name: string, scope?: unknown): unknown {
    if (scope === undefined) return this.definitions.get(name);
    return this.visible.get(scope as object)?.has(name) ? this.definitions.get(name) : undefined;
  }
  getAll(scope?: unknown): unknown[] {
    if (scope === undefined) return [...this.definitions.values()];
    const allowed = this.visible.get(scope as object);
    return allowed ? [...allowed].map(name => this.definitions.get(name)).filter(entry => entry !== undefined) : [];
  }
  set(agent: Agent, names: readonly string[]): void {
    this.visible.set(agent as object, new Set(names));
  }
  forget(agent: Agent): void { this.visible.delete(agent as object); }
  dispose(): void { this.definitions.clear(); }
}
