import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import * as Agents from "@t3tools/contracts/codeinfo/agents";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import type { RoutineDefinition } from "./AgentDefinitionService.ts";
import type { RoutineRecord } from "./AgentRoutineRepository.ts";

/** Fingerprint the loaded definition, without storing its contents in Routine history. */
export const routineDefinitionFingerprint = (definition: RoutineDefinition): string =>
  hashTelemetryId(encodeJson(definition));

const routineDiagnosticOperations = {
  "Message preparation failed": "message_preparation",
  "Message dispatch rejected": "message_dispatch",
  "Routine continuation authorization failed": "message_dispatch",
  "Routine message ownership unresolved": "message_ownership",
  "Native wait returned no terminal outcome": "message_wait",
  "Routine definition unavailable or changed": "definition",
  "Knowledge target resolution failed": "knowledge_targets",
  "Knowledge admission authorization failed": "knowledge_authorization",
  "Knowledge admission failed": "knowledge_admission",
  "Knowledge admission outcome unresolved": "knowledge_admission",
  "Knowledge admission provenance mismatch": "knowledge_provenance",
  "Knowledge admission identity or targets unresolved": "knowledge_provenance",
} as const;

/** Convert durable records to the public thread-scoped history shape. */
export const routineProgressSnapshot = Effect.fn("RoutineService.routineProgressSnapshot")(
  function* (records: ReadonlyArray<RoutineRecord>) {
    const invocations = yield* Effect.forEach(records, (record) => {
      if (record.threadId === null)
        return Effect.logWarning("Routine progress record unavailable", {
          invocationId: record.invocationId,
          cause: "Missing thread association",
        }).pipe(Effect.as([]));
      const threadId = record.threadId;
      const currentItem = record.items.find((item) => item.step === record.currentStep);
      const currentStep =
        (record.status === "failed" || record.status === "stopped") &&
        record.active === null &&
        (currentItem === undefined || currentItem.status === "pending")
          ? record.items
              .filter(
                (item) =>
                  item.step < record.currentStep &&
                  (item.status === "completed" || item.status === "failed") &&
                  (item.runId !== null || item.knowledgeRunId !== null),
              )
              .reduce<number | null>(
                (latest, item) => (latest === null || item.step > latest ? item.step : latest),
                null,
              )
          : record.currentStep > record.totalSteps
            ? null
            : record.currentStep;
      const operation =
        record.error !== null && Object.hasOwn(routineDiagnosticOperations, record.error)
          ? routineDiagnosticOperations[record.error as keyof typeof routineDiagnosticOperations]
          : undefined;
      const diagnostic =
        operation !== undefined &&
        Number.isInteger(record.currentStep) &&
        record.items.some((item) => item.step === record.currentStep) &&
        record.currentStep > 0 &&
        record.currentStep <= record.totalSteps
          ? { step: record.currentStep, operation }
          : undefined;
      return decodeRoutineProgress({
        invocationId: record.invocationId,
        projectId: record.projectId,
        threadId,
        profileName: record.profileName,
        commandName: record.commandName,
        status: record.status,
        totalSteps: record.totalSteps,
        currentStep,
        items: record.items,
        ...(diagnostic === undefined ? {} : { diagnostic }),
        updatedAt: record.updatedAt,
      }).pipe(
        Effect.map((invocation) => [invocation]),
        Effect.catch((cause) =>
          Effect.logWarning("Routine progress record unavailable", {
            invocationId: record.invocationId,
            cause,
          }).pipe(Effect.as([])),
        ),
      );
    });
    return { invocations: invocations.flat() };
  },
);

import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Knowledge from "../../knowledge/RepositoryKnowledge.ts";
import { resolveRoutineKnowledgeTargets } from "./RoutineKnowledgeTargets.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Definitions from "./AgentDefinitionService.ts";
import * as Repository from "./AgentRoutineRepository.ts";
import * as Named from "./NamedAgentService.ts";

const decodeRoutineProgress = Schema.decodeEffect(Agents.RoutineProgress);
const decodeAgentLaunchInput = Schema.decodeEffect(Agents.AgentLaunchInput);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class RoutineExecutionError extends Schema.TaggedError<RoutineExecutionError>()(
  "RoutineExecutionError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Routine execution failed during ${this.operation}.`;
  }
}

export class RoutineService extends Context.Service<
  RoutineService,
  {
    readonly admitExistingText: (
      input: Agents.AgentLaunchInput,
      options?: {
        readonly waitMode?: "terminal" | "delegated";
        readonly verifyKnowledgeCaller?: Effect.Effect<void, RoutineExecutionError>;
      },
    ) => Effect.Effect<Agents.AgentLaunchResult, RoutineExecutionError>;
    readonly continueExistingText: (
      input: Agents.RoutineStopInput,
      verifyCaller: Effect.Effect<void, RoutineExecutionError>,
      verifyKnowledgeCaller?: Effect.Effect<void, RoutineExecutionError>,
    ) => Effect.Effect<
      { readonly invocationId: Agents.RoutineInvocationId },
      RoutineExecutionError
    >;
    readonly reconcileAccepted: (
      invocationId: Agents.RoutineInvocationId,
    ) => Effect.Effect<void, RoutineExecutionError>;
    readonly stop: (
      input: Agents.RoutineStopInput,
    ) => Effect.Effect<Agents.RoutineStopResult, RoutineExecutionError>;
  }
>()("t3/codeinfo/agents/RoutineService") {}

const make = Effect.gen(function* () {
  const repository = yield* Repository.AgentRoutineRepository;
  const definitions = yield* Definitions.AgentDefinitionService;
  const named = yield* Named.NamedAgentService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* Receipts.CommandReceiptStoreV2;
  const events = yield* EventStore.EventStoreV2;
  const knowledge = yield* Knowledge.RepositoryKnowledge;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Scope.Scope;
  const locks = yield* KeyedLock.make<CommandId>();
  const controlLocks = yield* KeyedLock.make<CommandId>();
  const admissionLocks = yield* KeyedLock.make<CommandId>();
  const owners = new Map<
    CommandId,
    {
      readonly key: string;
      readonly admission: Deferred.Deferred<RoutineRecord, RoutineExecutionError>;
    }
  >();
  const fail = (operation: string, cause?: unknown) =>
    new RoutineExecutionError({ operation, ...(cause === undefined ? {} : { cause }) });
  const acceptedEvidence = Effect.fn("RoutineService.acceptedEvidence")(function* (
    commandId: CommandId,
    threadId: NonNullable<RoutineRecord["threadId"]>,
    messageId: MessageId,
  ) {
    const receipt = yield* receipts
      .getByCommandId(commandId)
      .pipe(Effect.mapError((cause) => fail("read receipt", cause)));
    if (
      Option.isNone(receipt) ||
      receipt.value.status !== "accepted" ||
      receipt.value.commandType !== "message.dispatch" ||
      receipt.value.threadId !== threadId
    )
      return null;
    const recorded = yield* events.readByCommandId({ commandId }).pipe(
      Stream.runCollect,
      Effect.mapError((cause) => fail("read accepted events", cause)),
    );
    const runs = Array.from(recorded).flatMap(({ event }) =>
      event.type === "run.created" &&
      event.threadId === threadId &&
      event.payload.threadId === threadId &&
      event.payload.userMessageId === messageId
        ? [event.payload.id]
        : [],
    );
    if (runs.length !== 1 || runs[0] === undefined) return yield* fail("reconcile accepted run");
    return { runId: runs[0], recorded };
  });
  const authoredText = (
    evidence: NonNullable<Effect.Success<ReturnType<typeof acceptedEvidence>>>,
    threadId: NonNullable<RoutineRecord["threadId"]>,
    messageId: MessageId,
    runId: NonNullable<NonNullable<RoutineRecord["active"]>["runId"]>,
    preparedHash: string,
  ) => {
    const event = Array.from(evidence.recorded).find(
      ({ event }) =>
        event.type === "message.updated" &&
        event.threadId === threadId &&
        event.payload.threadId === threadId &&
        event.payload.id === messageId &&
        event.payload.runId === runId &&
        event.payload.attachments.length === 0 &&
        (event.payload.context?.records.length ?? 0) === 0 &&
        event.payload.context?.guest === undefined &&
        hashTelemetryId(event.payload.text) === preparedHash,
    )?.event;
    return event?.type === "message.updated" ? event.payload.text : undefined;
  };
  const acceptedRun = Effect.fn("RoutineService.acceptedRun")(function* (
    commandId: CommandId,
    threadId: NonNullable<RoutineRecord["threadId"]>,
    messageId: MessageId,
    prepared: { readonly text: string; readonly hash: string },
  ) {
    const evidence = yield* acceptedEvidence(commandId, threadId, messageId);
    if (evidence === null) return yield* fail("reconcile receipt");
    const messages = Array.from(evidence.recorded).flatMap(({ event }) =>
      event.type === "message.updated" &&
      event.threadId === threadId &&
      event.payload.threadId === threadId &&
      event.payload.id === messageId &&
      event.payload.runId === evidence.runId
        ? [event.payload]
        : [],
    );
    const message = messages[0];
    if (
      messages.length !== 1 ||
      message === undefined ||
      message.role !== "user" ||
      message.createdBy !== "system" ||
      message.creationSource !== "server" ||
      authoredText(evidence, threadId, messageId, evidence.runId, prepared.hash) !== prepared.text
    )
      return yield* fail("reconcile prepared message");
    return evidence.runId;
  });
  const finishKnowledge = Effect.fn("RoutineService.finishKnowledge")(function* (
    record: RoutineRecord,
  ) {
    const active = record.active;
    const sourceId = active?.sourceIds?.[active.sourcePosition ?? 0];
    if (
      active?.phase !== "knowledge" ||
      active.knowledgeRunId === undefined ||
      sourceId === undefined
    )
      return yield* fail("reconcile Knowledge run");
    const terminal = yield* knowledge
      .waitTerminal({ runId: active.knowledgeRunId })
      .pipe(Effect.mapError((cause) => fail("wait Knowledge", cause)));
    if (
      terminal.runId !== active.knowledgeRunId ||
      terminal.sourceId !== sourceId ||
      terminal.operation !== "ingest"
    )
      return yield* fail("reconcile Knowledge provenance");
    const outcome = terminal.status === "completed" ? ("success" as const) : ("failure" as const);
    const previousOutcomes = active.knowledgeOutcomes ?? [];
    const existing = previousOutcomes.find((value) => value.runId === terminal.runId);
    if (existing !== undefined && (existing.sourceId !== sourceId || existing.outcome !== outcome))
      return yield* fail("conflicting Knowledge outcome");
    const outcomes =
      existing === undefined
        ? [...previousOutcomes, { sourceId, runId: terminal.runId, outcome }]
        : previousOutcomes;
    const now = DateTime.formatIso(yield* DateTime.now);
    const more = (active.sourcePosition ?? 0) + 1 < (active.sourceIds?.length ?? 0);
    const makeNext = (base: RoutineRecord): RoutineRecord => {
      const warnings =
        base.items.find((item) => item.step === active.step)?.knowledgeWarnings ?? [];
      const aggregate = outcomes.some((value) => value.outcome === "failure")
        ? "failure"
        : warnings.length > 0 || outcomes.some((value) => value.outcome === "warning")
          ? "warning"
          : "success";
      const done = base.stopRequested || !more;
      return {
        ...base,
        active: done ? null : { ...active, knowledgeOutcomes: outcomes },
        currentStep: done && !base.stopRequested ? active.step + 1 : active.step,
        status: base.stopRequested
          ? "stopped"
          : done && active.step === base.totalSteps
            ? "completed"
            : "running",
        items: base.items.map((item) =>
          item.step === active.step
            ? {
                ...item,
                status: done ? "completed" : "running",
                knowledgeRunId: terminal.runId,
                knowledgeOutcomes: outcomes,
                outcome: done ? aggregate : null,
              }
            : item,
        ),
        updatedAt: now,
      };
    };
    let next = makeNext(record);
    if (
      yield* repository
        .replace(next, record.version)
        .pipe(Effect.mapError((cause) => fail("save Knowledge outcome", cause)))
    )
      return { ...next, version: record.version + 1 };
    const latest = yield* repository
      .get(record.invocationId)
      .pipe(Effect.mapError((cause) => fail("reload Knowledge", cause)));
    if (
      latest === null ||
      latest.version !== record.version + 1 ||
      !latest.stopRequested ||
      record.stopRequested ||
      encodeJson({
        ...latest,
        version: record.version,
        stopRequested: false,
        updatedAt: record.updatedAt,
      }) !== encodeJson(record)
    )
      return yield* fail("concurrent Knowledge progress");
    next = makeNext(latest);
    if (
      !(yield* repository
        .replace(next, latest.version)
        .pipe(Effect.mapError((cause) => fail("save stopped Knowledge", cause))))
    )
      return yield* fail("concurrent Knowledge progress");
    return { ...next, version: latest.version + 1 };
  });
  const settleAccepted = Effect.fn("RoutineService.settleAccepted")(function* (
    previous: RoutineRecord,
    timeoutMs: number,
  ) {
    const threadId = previous.threadId;
    const waitMode = previous.waitMode;
    if (threadId === null || waitMode === undefined || previous.active?.phase !== "accepted")
      return yield* fail("reconcile invocation");
    const active = previous.active;
    if (
      active.commandId === undefined ||
      active.messageId === undefined ||
      active.runId === undefined
    )
      return yield* fail("reconcile invocation");
    const markUnresolved = Effect.fn("RoutineService.markAcceptedUnresolved")(function* (
      error: "Routine message ownership unresolved" | "Native wait returned no terminal outcome",
    ) {
      const latest = yield* repository
        .get(previous.invocationId)
        .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
      if (
        latest === null ||
        (encodeJson(latest) !== encodeJson(previous) &&
          !(
            latest.version === previous.version + 1 &&
            latest.stopRequested &&
            !previous.stopRequested &&
            encodeJson({
              ...latest,
              version: previous.version,
              stopRequested: false,
              updatedAt: previous.updatedAt,
            }) === encodeJson(previous)
          ))
      )
        return yield* fail("concurrent progress");
      const unresolved: RoutineRecord = {
        ...latest,
        status: "unresolved",
        error,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      };
      if (
        !(yield* repository
          .replace(unresolved, latest.version)
          .pipe(Effect.mapError((cause) => fail("save unresolved run", cause))))
      )
        return yield* fail("concurrent progress");
      return { ...unresolved, version: latest.version + 1 };
    });
    const commandId = active.commandId;
    const messageId = active.messageId;
    const runId = active.runId;
    const original = yield* Effect.result(
      Effect.gen(function* () {
        if (active.preparedHash === undefined) return yield* fail("reconcile prepared message");
        const evidence = yield* acceptedEvidence(commandId, threadId, messageId);
        if (evidence === null || evidence.runId !== runId)
          return yield* fail("reconcile accepted run");
        const text = authoredText(evidence, threadId, messageId, runId, active.preparedHash);
        if (text === undefined) return yield* fail("reconcile prepared message");
        return text;
      }),
    );
    if (original._tag === "Failure") {
      yield* Effect.logWarning("Routine accepted message verification failed", {
        invocationId: previous.invocationId,
        step: active.step,
        cause: original.failure,
      });
      return yield* markUnresolved("Routine message ownership unresolved");
    }
    const originalText = original.success;
    const matchesInput = (message: OrchestrationV2ConversationMessage) =>
      message.id === messageId &&
      message.text === originalText &&
      message.attachments.length === 0 &&
      (message.context?.records.length ?? 0) === 0 &&
      message.context?.guest === undefined;
    const verifyInput = Effect.fn("RoutineService.verifyAcceptedInput")(function* () {
      const projection = yield* threads
        .getProjectThreadRecords(
          { projectId: previous.projectId, threadId },
          ["messages", "runs"],
          {
            messageIds: [messageId],
            runIds: [runId],
          },
        )
        .pipe(Effect.mapError((cause) => fail("reconcile message", cause)));
      const message = projection.messages.find(matchesInput);
      const run = projection.runs.find(
        (run) => run.id === runId && run.userMessageId === messageId,
      );
      if (message === undefined || run === undefined)
        return yield* fail("reconcile prepared message");
      return { message, run };
    });
    const initialInput = yield* Effect.result(verifyInput());
    if (initialInput._tag === "Failure") {
      yield* Effect.logWarning("Routine accepted message verification failed", {
        invocationId: previous.invocationId,
        step: active.step,
        cause: initialInput.failure,
      });
      return yield* markUnresolved("Routine message ownership unresolved");
    }
    const wait = yield* Effect.result(
      threads
        .waitForThread({
          projectId: previous.projectId,
          threadId,
          runId: active.runId,
          timeoutMs,
          includeWaitAnchor: true,
          ...(waitMode === "delegated" ? { untilDelegatedWorkSettled: true } : {}),
        })
        .pipe(Effect.mapError((cause) => fail("wait for run", cause))),
    );
    if (wait._tag === "Failure") {
      yield* Effect.logWarning("Routine accepted message wait failed", {
        invocationId: previous.invocationId,
        step: active.step,
        cause: wait.failure,
      });
      return yield* markUnresolved("Routine message ownership unresolved");
    }
    const result = wait.success;
    const wrongOwner = result.anchorMessageId !== active.messageId;
    const finalRun = waitMode === "delegated" ? result.resultRun : result.run;
    if (result.timedOut && !wrongOwner) return previous;
    if (result.timedOut && result.anchorMessageId !== undefined && wrongOwner) {
      const pending = yield* Effect.result(
        Effect.gen(function* () {
          const original = yield* verifyInput();
          if (original.run.status !== "cancelled") return false;
          const unread = yield* threads
            .hasUnreadSteer(threadId, messageId)
            .pipe(Effect.mapError((cause) => fail("reconcile unread message", cause)));
          const checked = yield* verifyInput();
          if (checked.run.status !== "cancelled") return false;
          const current = yield* threads
            .getProjectThreadRecords(
              { projectId: previous.projectId, threadId },
              ["messages", "runs"],
              { messageIds: [messageId], runForMessageId: messageId },
            )
            .pipe(Effect.mapError((cause) => fail("reconcile current message", cause)));
          const message = current.messages.find(matchesInput);
          const run = current.runs.find((value) => value.id === message?.runId);
          if (message === undefined || run === undefined || run.id === runId) return false;
          return (
            run.userMessageId === messageId ||
            (unread && result.run?.id === run.id && run.userMessageId === result.anchorMessageId)
          );
        }),
      );
      if (pending._tag === "Success" && pending.success) return previous;
      if (pending._tag === "Failure")
        yield* Effect.logWarning("Routine accepted message verification failed", {
          invocationId: previous.invocationId,
          step: active.step,
          cause: pending.failure,
        });
    }
    if (
      wrongOwner ||
      finalRun == null ||
      !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(finalRun.status)
    )
      return yield* markUnresolved(
        wrongOwner
          ? "Routine message ownership unresolved"
          : "Native wait returned no terminal outcome",
      );
    const terminalInput = yield* Effect.result(verifyInput());
    if (terminalInput._tag === "Failure") {
      yield* Effect.logWarning("Routine accepted message verification failed", {
        invocationId: previous.invocationId,
        step: active.step,
        cause: terminalInput.failure,
      });
      return yield* markUnresolved("Routine message ownership unresolved");
    }
    if (
      [initialInput.success, terminalInput.success].some(
        ({ run, message }) =>
          run.status === "cancelled" && message.runId !== null && message.runId !== runId,
      )
    )
      return yield* markUnresolved("Routine message ownership unresolved");
    const success = finalRun.status === "completed";
    const next: RoutineRecord = {
      ...previous,
      active: null,
      currentStep: success && !previous.stopRequested ? active.step + 1 : active.step,
      status: previous.stopRequested
        ? "stopped"
        : success
          ? active.step === previous.totalSteps
            ? "completed"
            : "running"
          : "failed",
      items: previous.items.map((item) =>
        item.step === active.step
          ? {
              ...item,
              status: success ? "completed" : "failed",
              resultRunId: finalRun.id,
              outcome: success ? "success" : "failure",
            }
          : item,
      ),
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    if (
      yield* repository
        .replace(next, previous.version)
        .pipe(Effect.mapError((cause) => fail("save progress", cause)))
    )
      return { ...next, version: previous.version + 1 };
    const latest = yield* repository
      .get(previous.invocationId)
      .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
    if (
      latest === null ||
      latest.version !== previous.version + 1 ||
      !latest.stopRequested ||
      previous.stopRequested ||
      encodeJson({
        ...latest,
        version: previous.version,
        stopRequested: false,
        updatedAt: previous.updatedAt,
      }) !== encodeJson(previous)
    )
      return yield* fail("concurrent progress");
    const stopped: RoutineRecord = {
      ...next,
      version: latest.version,
      stopRequested: true,
      status: "stopped",
      currentStep: active.step,
    };
    if (
      !(yield* repository
        .replace(stopped, latest.version)
        .pipe(Effect.mapError((cause) => fail("save stopped progress", cause))))
    )
      return yield* fail("concurrent progress");
    return { ...stopped, version: latest.version + 1 };
  });
  const reconcileDispatching = Effect.fn("RoutineService.reconcileDispatching")(function* (
    dispatching: RoutineRecord,
  ) {
    const threadId = dispatching.threadId;
    if (threadId === null) return yield* fail("reconcile invocation");
    return yield* controlLocks.withLock(
      CommandId.make(dispatching.invocationId),
      Effect.gen(function* () {
        const current = yield* repository
          .get(dispatching.invocationId)
          .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
        if (
          current === null ||
          (encodeJson(current) !== encodeJson(dispatching) &&
            !(
              current.version === dispatching.version + 1 &&
              current.stopRequested &&
              !dispatching.stopRequested &&
              encodeJson({
                ...current,
                version: dispatching.version,
                stopRequested: false,
                updatedAt: dispatching.updatedAt,
              }) === encodeJson(dispatching)
            ))
        )
          return yield* fail("concurrent progress");
        const active = current.active;
        if (active?.phase !== "dispatching") return yield* fail("reconcile active item");
        const key = hashTelemetryId(
          encodeJson([CommandId.make(dispatching.invocationId), active.step]),
        );
        if (
          active.step !== current.currentStep ||
          active.commandId === undefined ||
          active.messageId === undefined ||
          active.commandId !== CommandId.make(`routine:${key}`) ||
          active.messageId !== MessageId.make(`routine:${key}`) ||
          active.preparedHash === undefined ||
          (current.intentKey.startsWith("routine-v1:") &&
            (active.preparedMessage === undefined ||
              hashTelemetryId(active.preparedMessage) !== active.preparedHash))
        )
          return yield* fail("reconcile active item");
        const unresolved = Effect.fn("RoutineService.unresolvedDispatch")(function* (
          cause?: unknown,
        ) {
          if (cause !== undefined)
            yield* Effect.logWarning("Routine message reconciliation failed", {
              invocationId: current.invocationId,
              step: active.step,
              cause,
            });
          const next: RoutineRecord = {
            ...current,
            status: "unresolved",
            error: "Routine message ownership unresolved",
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          };
          if (
            !(yield* repository
              .replace(next, current.version)
              .pipe(Effect.mapError((error) => fail("save unresolved dispatch", error))))
          )
            return yield* fail("concurrent progress");
          return { ...next, version: current.version + 1 };
        });
        const readReceipt = yield* Effect.result(
          receipts
            .getByCommandId(active.commandId)
            .pipe(Effect.mapError((cause) => fail("read receipt", cause))),
        );
        if (readReceipt._tag === "Failure") return yield* unresolved(readReceipt.failure);
        const receipt = readReceipt.success;
        if (Option.isNone(receipt)) return yield* unresolved();
        if (receipt.value.commandType !== "message.dispatch" || receipt.value.threadId !== threadId)
          return yield* unresolved(fail("conflicting receipt"));
        if (receipt.value.status === "rejected") {
          const failed: RoutineRecord = {
            ...current,
            active: null,
            status: current.stopRequested ? "stopped" : "failed",
            error: "Message dispatch rejected",
            items: current.items.map((item) =>
              item.step === active.step ? { ...item, status: "failed", outcome: "failure" } : item,
            ),
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          };
          if (
            !(yield* repository
              .replace(failed, current.version)
              .pipe(Effect.mapError((cause) => fail("save rejected dispatch", cause))))
          )
            return yield* fail("concurrent progress");
          return { ...failed, version: current.version + 1 };
        }
        const commandId = active.commandId;
        const messageId = active.messageId;
        const evidence = yield* Effect.result(
          Effect.gen(function* () {
            if (active.preparedMessage === undefined || active.preparedHash === undefined)
              return yield* fail("reconcile prepared message");
            const originalRunId = yield* acceptedRun(commandId, threadId, messageId, {
              text: active.preparedMessage,
              hash: active.preparedHash,
            });
            const projection = yield* threads
              .getProjectThreadRecords(
                { projectId: dispatching.projectId, threadId },
                ["messages", "runs"],
                { messageIds: [messageId], runIds: [originalRunId] },
              )
              .pipe(Effect.mapError((cause) => fail("reconcile message", cause)));
            const message = projection.messages.find((value) => value.id === active.messageId);
            const run = projection.runs.find(
              (value) => value.id === originalRunId && value.userMessageId === active.messageId,
            );
            if (
              message === undefined ||
              run === undefined ||
              message.runId !== run.id ||
              (active.preparedMessage !== undefined && message.text !== active.preparedMessage) ||
              (active.runId !== undefined && active.runId !== run.id)
            )
              return yield* fail("reconcile accepted run");
            return run;
          }),
        );
        if (evidence._tag === "Failure") return yield* unresolved(evidence.failure);
        const run = evidence.success;
        const accepted: RoutineRecord = {
          ...current,
          active: {
            step: active.step,
            phase: "accepted",
            commandId: active.commandId,
            messageId: active.messageId,
            preparedHash: active.preparedHash,
            waitMode: active.waitMode,
            runId: run.id,
          },
          items: current.items.map((item) =>
            item.step === active.step ? { ...item, runId: run.id } : item,
          ),
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        if (
          !(yield* repository
            .replace(accepted, current.version)
            .pipe(Effect.mapError((cause) => fail("save accepted run", cause))))
        )
          return yield* fail("concurrent progress");
        return { ...accepted, version: current.version + 1 };
      }),
    );
  });
  const observeAccepted = Effect.fn("RoutineService.observeAccepted")(function* (
    initial: RoutineRecord,
    timeoutMs: number,
  ) {
    let record = initial;
    const invocationId = record.invocationId;
    while (
      (record.status === "running" || record.status === "queued") &&
      record.active?.phase === "accepted"
    ) {
      record = yield* settleAccepted(record, timeoutMs);
      if (
        (record.status === "running" || record.status === "queued") &&
        record.active?.phase === "accepted"
      ) {
        const latest = yield* repository
          .get(invocationId)
          .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
        if (
          latest === null ||
          (encodeJson(latest) !== encodeJson(record) &&
            !(
              latest.version === record.version + 1 &&
              latest.stopRequested &&
              !record.stopRequested &&
              encodeJson({
                ...latest,
                version: record.version,
                stopRequested: false,
                updatedAt: record.updatedAt,
              }) === encodeJson(record)
            ))
        )
          return yield* fail("reconcile accepted run");
        record = latest;
      }
    }
    return record;
  });
  const run = Effect.fn("RoutineService.runExistingText")(function* (
    input: Agents.AgentLaunchInput,
    options:
      | {
          readonly waitMode?: "terminal" | "delegated";
          readonly verifyKnowledgeCaller?: Effect.Effect<void, RoutineExecutionError>;
        }
      | undefined,
    admission: Deferred.Deferred<RoutineRecord, RoutineExecutionError>,
    admissionOrigin: string,
    recoveryHint?: RoutineRecord,
    continuation?: {
      readonly hint: RoutineRecord;
      readonly verifyCaller: Effect.Effect<void, RoutineExecutionError>;
    },
  ) {
    return yield* locks.withLock(
      input.commandId,
      Effect.gen(function* () {
        if (
          input.threadId === undefined ||
          input.commandName === undefined ||
          input.initialMessage !== undefined
        )
          return yield* fail("validate existing-thread input");
        const threadId = input.threadId;
        const commandName = input.commandName;
        yield* threads
          .getProjectThreadRecords({ projectId: input.projectId, threadId }, [])
          .pipe(Effect.mapError((cause) => fail("authorize thread", cause)));
        const association = yield* repository
          .getAssociation(threadId)
          .pipe(Effect.mapError((cause) => fail("read association", cause)));
        if (association === null || association.profileName !== input.profileName)
          return yield* fail("validate association");
        if (encodeJson(association.origin) !== admissionOrigin)
          return yield* fail("validate association origin");
        const invocationId = Agents.RoutineInvocationId.make(input.commandId);
        const existing = yield* repository
          .get(invocationId)
          .pipe(Effect.mapError((cause) => fail("read invocation", cause)));
        if (existing !== null && !existing.intentKey.startsWith("routine-v1:"))
          return yield* fail("reconcile invocation");
        const waitMode = options?.waitMode ?? "terminal";
        const canonicalIntent = (
          projectId: RoutineRecord["projectId"],
          scopedThreadId: RoutineRecord["threadId"],
          profileName: string,
          routineName: string,
          startStep: number,
          modelSelection: RoutineRecord["modelSelection"],
          mode: RoutineRecord["waitMode"],
        ) =>
          `routine-v1:${hashTelemetryId(
            encodeJson([
              invocationId,
              projectId,
              scopedThreadId,
              profileName,
              routineName,
              startStep,
              modelSelection ?? null,
              mode,
            ]),
          )}`;
        const canonicalKey = canonicalIntent(
          input.projectId,
          threadId,
          input.profileName,
          commandName,
          input.startStep ?? 1,
          input.modelSelection,
          waitMode,
        );
        if (
          recoveryHint !== undefined &&
          (existing === null ||
            existing.intentKey !== recoveryHint.intentKey ||
            existing.definitionFingerprint !== recoveryHint.definitionFingerprint ||
            existing.startStep !== recoveryHint.startStep ||
            existing.totalSteps !== recoveryHint.totalSteps ||
            existing.waitMode !== recoveryHint.waitMode ||
            encodeJson(existing.modelSelection ?? null) !==
              encodeJson(recoveryHint.modelSelection ?? null) ||
            encodeJson(existing.origin) !== encodeJson(recoveryHint.origin) ||
            (existing.status !== "running" && existing.status !== "queued") ||
            (existing.active?.phase !== "accepted" && existing.active?.phase !== "dispatching") ||
            existing.active.step !== recoveryHint.active?.step ||
            existing.active.commandId !== recoveryHint.active?.commandId ||
            existing.active.messageId !== recoveryHint.active?.messageId ||
            (recoveryHint.active?.phase === "accepted" &&
              existing.active.runId !== recoveryHint.active.runId))
        )
          return yield* fail("reconcile invocation");
        if (
          continuation !== undefined &&
          (existing === null || encodeJson(existing) !== encodeJson(continuation.hint))
        )
          return yield* fail("reconcile continuation");
        if (existing !== null && continuation === undefined) {
          const matchesIntent =
            existing.intentKey === canonicalKey &&
            existing.intentKey ===
              canonicalIntent(
                existing.projectId,
                existing.threadId,
                existing.profileName,
                existing.commandName,
                existing.startStep,
                existing.modelSelection,
                existing.waitMode,
              );
          if (
            existing.invocationId !== invocationId ||
            existing.projectId !== input.projectId ||
            existing.threadId !== threadId ||
            existing.profileName !== input.profileName ||
            existing.commandName !== commandName ||
            !matchesIntent ||
            existing.waitMode !== waitMode ||
            (existing.active !== null && existing.active.waitMode !== waitMode) ||
            encodeJson(existing.origin) !== encodeJson(association.origin)
          )
            return yield* fail("reconcile invocation");
          if (
            existing.active === null &&
            (existing.status === "completed" ||
              existing.status === "failed" ||
              existing.status === "stopped")
          )
            return existing;
          if (
            (existing.status !== "running" && existing.status !== "queued") ||
            (existing.active?.phase !== "accepted" && existing.active?.phase !== "dispatching")
          )
            return yield* fail(
              existing.status === "unresolved"
                ? "invocation unresolved"
                : "invocation has no live owner",
            );
          const active = existing.active;
          if (
            !Number.isInteger(existing.startStep) ||
            existing.startStep < 1 ||
            !Number.isInteger(existing.totalSteps) ||
            !Number.isInteger(active.step) ||
            active.step !== existing.currentStep ||
            active.step < existing.startStep ||
            active.step > existing.totalSteps ||
            existing.items.filter((item) => item.step === active.step).length !== 1
          )
            return yield* fail("reconcile invocation");
          if (
            active.phase === "dispatching" &&
            !existing.items.some((item) => item.step === active.step && item.status === "running")
          )
            return yield* fail("reconcile invocation");
          const reconciled =
            active.phase === "dispatching" ? yield* reconcileDispatching(existing) : existing;
          if (reconciled.active?.phase === "dispatching")
            return yield* fail("dispatch outcome unresolved");
          if (reconciled.active?.phase !== "accepted") return reconciled;
          const accepted = reconciled.active;
          const itemKey = hashTelemetryId(encodeJson([input.commandId, accepted.step]));
          if (
            accepted.commandId !== CommandId.make(`routine:${itemKey}`) ||
            accepted.messageId !== MessageId.make(`routine:${itemKey}`) ||
            accepted.runId === undefined ||
            !reconciled.items.some(
              (item) => item.step === accepted.step && item.runId === accepted.runId,
            )
          )
            return yield* fail("reconcile invocation");
          const verified = yield* settleAccepted(reconciled, 1);
          if (
            (verified.status !== "running" && verified.status !== "queued") ||
            verified.active?.phase !== "accepted"
          )
            return verified;
          yield* Deferred.succeed(admission, verified);
          if (verified.stopRequested)
            yield* stop({ invocationId, projectId: input.projectId, threadId });
          return yield* observeAccepted(verified, 30000);
        }
        if (recoveryHint !== undefined) return yield* fail("reconcile invocation");
        const resolvedResult = yield* Effect.result(
          named
            .resolveProfile({
              projectId: input.projectId,
              profileName: input.profileName,
              threadId,
            })
            .pipe(Effect.mapError((cause) => fail("resolve profile", cause))),
        );
        if (resolvedResult._tag === "Failure") return yield* resolvedResult.failure;
        const resolved = resolvedResult.success;
        if (encodeJson(association.origin) !== encodeJson(resolved.definition.origin))
          return yield* fail("validate association origin");
        const definitionResult = yield* Effect.result(
          definitions
            .loadRoutine({ ...resolved.catalogInputs, agent: resolved.definition, commandName })
            .pipe(Effect.mapError((cause) => fail("load definition", cause))),
        );
        if (definitionResult._tag === "Failure") return yield* definitionResult.failure;
        const definition = definitionResult.success;
        const startStep = input.startStep ?? 1;
        if (!Number.isInteger(startStep) || startStep < 1 || startStep > definition.items.length)
          return yield* fail("validate start step");
        const executable = definition.items.slice(startStep - 1);
        const mixed = (
          continuation === undefined
            ? executable
            : definition.items.slice((existing?.currentStep ?? 1) - 1)
        ).some((item) => item.type === "reingest");
        if (mixed && continuation !== undefined && existing?.originalWorkingRoot === undefined)
          return yield* fail("validate Knowledge root");
        if (mixed) {
          if (options?.verifyKnowledgeCaller === undefined)
            return yield* fail("authorize Knowledge admission");
          yield* options.verifyKnowledgeCaller;
        }
        const originalWorkingRoot = mixed
          ? yield* fs
              .realPath(resolved.catalogInputs.workspaceRoot)
              .pipe(Effect.mapError((cause) => fail("resolve project root", cause)))
          : undefined;
        if (
          mixed &&
          continuation !== undefined &&
          originalWorkingRoot !== existing?.originalWorkingRoot
        )
          return yield* fail("validate Knowledge root");
        const intentKey = canonicalKey;
        const fingerprint = routineDefinitionFingerprint(definition);
        const now = DateTime.formatIso(yield* DateTime.now);
        const initial: RoutineRecord = {
          invocationId,
          intentKey,
          projectId: input.projectId,
          profileName: input.profileName,
          origin: association.origin,
          commandName,
          definitionFingerprint: fingerprint,
          ...(continuation === undefined && originalWorkingRoot !== undefined
            ? { originalWorkingRoot }
            : {}),
          startStep,
          totalSteps: definition.items.length,
          waitMode,
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          threadId,
          currentStep: startStep,
          status: "running",
          stopRequested: false,
          version: 0,
          updatedAt: now,
          error: null,
          active: null,
          items: definition.items.map((_, index) => ({
            step: PositiveInt.make(index + 1),
            status: index + 1 < startStep ? ("skipped" as const) : ("pending" as const),
            runId: null,
            resultRunId: null,
            knowledgeRunId: null,
            outcome: index + 1 < startStep ? ("skipped" as const) : null,
          })),
        };
        if (continuation !== undefined) {
          if (
            existing === null ||
            existing.status !== "running" ||
            existing.active !== null ||
            existing.stopRequested ||
            existing.error !== null ||
            existing.waitMode !== waitMode ||
            existing.intentKey !== canonicalKey ||
            existing.definitionFingerprint !== fingerprint ||
            existing.totalSteps !== definition.items.length ||
            existing.items.length !== existing.totalSteps ||
            existing.currentStep < existing.startStep ||
            existing.currentStep > existing.totalSteps ||
            !Number.isInteger(existing.currentStep)
          )
            return yield* fail("validate continuation");
          for (let index = 0; index < existing.items.length; index++) {
            const item = existing.items[index];
            const step = index + 1;
            if (item === undefined || item.step !== step)
              return yield* fail("validate continuation prefix");
            const original = definition.items[index];
            if (
              step >= existing.startStep &&
              step < existing.currentStep &&
              original?.type === "reingest"
            ) {
              const outcomes = item.knowledgeOutcomes;
              const outcome = outcomes?.[0];
              const warnings = item.knowledgeWarnings ?? [];
              if (
                item.status !== "completed" ||
                item.runId !== null ||
                item.resultRunId !== null ||
                item.knowledgeRunId === null ||
                outcomes?.length !== 1 ||
                outcome === undefined ||
                outcome.runId !== item.knowledgeRunId ||
                ("sourceId" in original && original.sourceId !== outcome.sourceId) ||
                (warnings.length > 0 &&
                  !("target" in original && original.target === "plan_scope")) ||
                (outcome.outcome !== "success" && outcome.outcome !== "failure") ||
                item.outcome !==
                  (outcome.outcome === "failure"
                    ? "failure"
                    : warnings.length > 0
                      ? "warning"
                      : "success")
              )
                return yield* fail("validate continuation prefix");
              continue;
            }
            if (
              item.knowledgeRunId !== null ||
              (item.knowledgeOutcomes?.length ?? 0) > 0 ||
              (item.knowledgeWarnings?.length ?? 0) > 0
            )
              return yield* fail("validate continuation prefix");
            if (step >= existing.currentStep) {
              if (
                item.status !== "pending" ||
                item.outcome !== null ||
                item.runId !== null ||
                item.resultRunId !== null
              )
                return yield* fail("validate continuation suffix");
            } else if (item.status === "skipped" && item.outcome === "skipped") {
              if (item.runId !== null || item.resultRunId !== null)
                return yield* fail("validate continuation prefix");
              if (
                step >= existing.startStep &&
                (original === undefined ||
                  original.type !== "message" ||
                  !("markdownFile" in original))
              )
                return yield* fail("validate continuation prefix");
            } else {
              if (
                step < existing.startStep ||
                item.status !== "completed" ||
                item.outcome !== "success" ||
                item.runId === null ||
                item.resultRunId === null
              )
                return yield* fail("validate continuation prefix");
              const key = hashTelemetryId(encodeJson([input.commandId, step]));
              const evidence = yield* acceptedEvidence(
                CommandId.make(`routine:${key}`),
                threadId,
                MessageId.make(`routine:${key}`),
              );
              if (evidence === null) return yield* fail("reconcile receipt");
              const runId = evidence.runId;
              if (runId !== item.runId) return yield* fail("validate continuation prefix");
              if (item.resultRunId === runId) {
                const projection = yield* threads
                  .getProjectThreadRecords({ projectId: input.projectId, threadId }, ["runs"], {
                    runIds: [runId],
                  })
                  .pipe(Effect.mapError((cause) => fail("validate continuation run", cause)));
                if (!projection.runs.some((run) => run.id === runId && run.status === "completed"))
                  return yield* fail("validate continuation prefix");
              } else {
                const messageId = MessageId.make(`routine:${key}`);
                const scoped = yield* threads
                  .getProjectThreadRecords(
                    { projectId: input.projectId, threadId },
                    ["messages", "runs"],
                    { messageIds: [messageId], runIds: [runId] },
                  )
                  .pipe(Effect.mapError((cause) => fail("validate continuation run", cause)));
                if (
                  !scoped.messages.some(
                    (message) => message.id === messageId && message.runId === runId,
                  ) ||
                  !scoped.runs.some((run) => run.id === runId && run.userMessageId === messageId)
                )
                  return yield* fail("validate continuation prefix");
                const waited = yield* threads
                  .waitForThread({
                    projectId: input.projectId,
                    threadId,
                    runId,
                    timeoutMs: 1,
                    includeWaitAnchor: true,
                    ...(waitMode === "delegated" ? { untilDelegatedWorkSettled: true } : {}),
                  })
                  .pipe(Effect.mapError((cause) => fail("validate continuation run", cause)));
                const result = waitMode === "delegated" ? waited.resultRun : waited.run;
                const currentMessage = yield* threads
                  .getProjectThreadRecords({ projectId: input.projectId, threadId }, ["messages"], {
                    messageIds: [messageId],
                  })
                  .pipe(Effect.mapError((cause) => fail("validate continuation message", cause)));
                if (
                  !currentMessage.messages.some(
                    (message) => message.id === messageId && message.runId === runId,
                  ) ||
                  waited.timedOut ||
                  waited.anchorMessageId !== messageId ||
                  result == null ||
                  result.id !== item.resultRunId ||
                  result.status !== "completed"
                )
                  return yield* fail("validate continuation prefix");
              }
            }
          }
          yield* continuation.verifyCaller;
        }
        let record: RoutineRecord;
        if (continuation !== undefined) {
          if (existing === null) return yield* fail("validate continuation");
          record = existing;
        } else {
          const created = yield* repository
            .createOrGet(initial)
            .pipe(Effect.mapError((cause) => fail("create invocation", cause)));
          if (!created.created) return yield* fail("invocation has no live owner");
          record = created.record;
        }
        if (
          record.threadId !== threadId ||
          record.intentKey !== intentKey ||
          (record.intentKey.startsWith("routine-v1:") &&
            record.intentKey !==
              canonicalIntent(
                record.projectId,
                record.threadId,
                record.profileName,
                record.commandName,
                record.startStep,
                record.modelSelection,
                record.waitMode,
              )) ||
          record.waitMode !== waitMode ||
          (record.active !== null && record.active.waitMode !== waitMode) ||
          (record.modelSelection !== undefined &&
            (input.modelSelection === undefined ||
              encodeJson(record.modelSelection) !== encodeJson(input.modelSelection)))
        )
          return yield* fail("reconcile invocation");
        const save = Effect.fn("RoutineService.save")(function* (next: RoutineRecord) {
          if (
            yield* repository
              .replace(next, record.version)
              .pipe(Effect.mapError((cause) => fail("save progress", cause)))
          )
            return { ...next, version: record.version + 1 };
          const latest = yield* repository
            .get(record.invocationId)
            .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
          if (
            latest === null ||
            latest.intentKey !== record.intentKey ||
            latest.version !== record.version + 1 ||
            !latest.stopRequested ||
            record.stopRequested ||
            encodeJson({
              ...latest,
              version: record.version,
              stopRequested: false,
              updatedAt: record.updatedAt,
            }) !== encodeJson(record)
          )
            return yield* fail("concurrent progress");
          const merged = {
            ...next,
            stopRequested: true,
            version: latest.version,
            ...(next.active === null ? { status: "stopped" as const } : {}),
          };
          if (
            !(yield* repository
              .replace(merged, latest.version)
              .pipe(Effect.mapError((cause) => fail("save stopped progress", cause))))
          )
            return yield* fail("concurrent progress");
          return { ...merged, version: latest.version + 1 };
        });
        if (continuation !== undefined) {
          yield* controlLocks.withLock(
            input.commandId,
            Effect.gen(function* () {
              const latest = yield* repository
                .get(invocationId)
                .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
              if (latest === null || encodeJson(latest) !== encodeJson(record))
                return yield* fail("reconcile continuation");
              yield* continuation.verifyCaller;
              yield* Deferred.succeed(admission, latest);
            }),
          );
        } else {
          record =
            (yield* repository
              .get(invocationId)
              .pipe(Effect.mapError((cause) => fail("reload progress", cause)))) ?? record;
          yield* Deferred.succeed(admission, record);
        }
        if (record.status !== "running" && record.status !== "queued") return record;
        if (record.definitionFingerprint !== fingerprint)
          return yield* fail("reconcile invocation");
        for (let index = record.currentStep - 1; index < definition.items.length; index++) {
          if (record.stopRequested) return record;
          const item = definition.items[index];
          if (item === undefined) return yield* fail("invalid item");
          if (continuation !== undefined) {
            const live = yield* Effect.result(continuation.verifyCaller);
            if (live._tag === "Failure") {
              yield* controlLocks.withLock(
                input.commandId,
                Effect.gen(function* () {
                  const latest = yield* repository
                    .get(invocationId)
                    .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
                  if (
                    latest === null ||
                    encodeJson(latest) !== encodeJson(record) ||
                    latest.status !== "running" ||
                    latest.stopRequested ||
                    latest.active !== null ||
                    latest.currentStep !== index + 1 ||
                    latest.items.filter((value) => value.step === index + 1).length !== 1 ||
                    !latest.items.some(
                      (value) =>
                        value.step === index + 1 &&
                        value.status === "pending" &&
                        value.outcome === null &&
                        value.runId === null &&
                        value.resultRunId === null &&
                        value.knowledgeRunId === null &&
                        (value.knowledgeOutcomes?.length ?? 0) === 0,
                    )
                  )
                    return;
                  if (item.type === "reingest") {
                    record = yield* save({
                      ...record,
                      status: "failed",
                      error: "Knowledge admission authorization failed",
                      items: record.items.map((value) =>
                        value.step === index + 1
                          ? { ...value, status: "failed", outcome: "failure" }
                          : value,
                      ),
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    });
                    return;
                  }
                  const key = hashTelemetryId(encodeJson([input.commandId, index + 1]));
                  const commandId = CommandId.make(`routine:${key}`);
                  const receipt = yield* receipts
                    .getByCommandId(commandId)
                    .pipe(Effect.mapError((cause) => fail("read receipt", cause)));
                  const projectReceipt = yield* receipts
                    .getProjectByCommandId(commandId)
                    .pipe(Effect.mapError((cause) => fail("read project receipt", cause)));
                  if (Option.isNone(receipt) && Option.isNone(projectReceipt))
                    record = yield* save({
                      ...record,
                      status: "failed",
                      error: "Routine continuation authorization failed",
                      items: record.items.map((value) =>
                        value.step === index + 1
                          ? { ...value, status: "failed", outcome: "failure" }
                          : value,
                      ),
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    });
                }),
              );
              return yield* live.failure;
            }
          }
          if (item.type === "reingest") {
            const step = index + 1;
            if (
              record.active !== null &&
              (record.active.phase !== "knowledge" || record.active.step !== step)
            )
              return yield* fail("unresolved Knowledge admission");
            if (record.active === null) {
              const authority = yield* Effect.result(
                options?.verifyKnowledgeCaller ??
                  Effect.fail(fail("authorize Knowledge admission")),
              );
              if (authority._tag === "Failure") {
                record = yield* save({
                  ...record,
                  status: "failed",
                  error: "Knowledge admission authorization failed",
                  items: record.items.map((value) =>
                    value.step === step
                      ? { ...value, status: "failed", outcome: "failure" }
                      : value,
                  ),
                  updatedAt: DateTime.formatIso(yield* DateTime.now),
                });
                return yield* authority.failure;
              }
            }
            const targetResult =
              record.active === null
                ? yield* Effect.result(
                    Effect.gen(function* () {
                      yield* threads
                        .getProjectThreadRecords({ projectId: input.projectId, threadId }, [])
                        .pipe(Effect.mapError((cause) => fail("authorize thread", cause)));
                      const root = yield* fs
                        .realPath(resolved.catalogInputs.workspaceRoot)
                        .pipe(Effect.mapError((cause) => fail("resolve project root", cause)));
                      if (root !== originalWorkingRoot)
                        return yield* fail("validate Knowledge source");
                      return yield* resolveRoutineKnowledgeTargets(item, root).pipe(
                        Effect.provideService(Knowledge.RepositoryKnowledge, knowledge),
                        Effect.provideService(Definitions.AgentDefinitionService, definitions),
                        Effect.provideService(Path.Path, path),
                        Effect.provideService(FileSystem.FileSystem, fs),
                      );
                    }),
                  )
                : undefined;
            if (targetResult?._tag === "Failure") {
              record = yield* save({
                ...record,
                status: "failed",
                error: "Knowledge target resolution failed",
                items: record.items.map((value) =>
                  value.step === step ? { ...value, status: "failed", outcome: "failure" } : value,
                ),
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              });
              return yield* fail("resolve Knowledge targets", targetResult.failure);
            }
            const targets = targetResult?.success;
            const sourceIds = targets?.sourceIds ?? record.active?.sourceIds;
            if (sourceIds === undefined || sourceIds.length === 0)
              return yield* fail("missing Knowledge targets");
            const startPosition =
              record.active === null ? 0 : (record.active.sourcePosition ?? -1) + 1;
            for (let position = startPosition; position < sourceIds.length; position++) {
              const sourceId = sourceIds[position];
              if (sourceId === undefined) return yield* fail("missing Knowledge target");
              const outcomes = record.active?.knowledgeOutcomes ?? [];
              const admitted = yield* controlLocks.withLock(
                input.commandId,
                Effect.gen(function* () {
                  const latest = yield* repository
                    .get(invocationId)
                    .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
                  if (latest === null || latest.version !== record.version || latest.stopRequested)
                    return false;
                  const authority = yield* Effect.result(
                    Effect.gen(function* () {
                      if (options?.verifyKnowledgeCaller === undefined)
                        return yield* fail("authorize Knowledge admission");
                      yield* threads
                        .getProjectThreadRecords({ projectId: input.projectId, threadId }, [])
                        .pipe(Effect.mapError((cause) => fail("authorize thread", cause)));
                      const current = yield* named
                        .resolveProfile({
                          projectId: input.projectId,
                          threadId,
                          profileName: input.profileName,
                        })
                        .pipe(Effect.mapError((cause) => fail("resolve project", cause)));
                      if (encodeJson(current.definition.origin) !== encodeJson(record.origin))
                        return yield* fail("validate association origin");
                      const root = yield* fs
                        .realPath(current.catalogInputs.workspaceRoot)
                        .pipe(Effect.mapError((cause) => fail("resolve project root", cause)));
                      if (root !== originalWorkingRoot)
                        return yield* fail("validate Knowledge source");
                      yield* options.verifyKnowledgeCaller;
                      const selected = yield* knowledge
                        .resolve({ root })
                        .pipe(Effect.mapError((cause) => fail("resolve Knowledge source", cause)));
                      if (
                        selected.root !== root ||
                        selected.source?.sourceId !== sourceId ||
                        selected.source.indexedAt === null
                      )
                        return yield* fail("validate Knowledge source");
                      yield* options.verifyKnowledgeCaller;
                    }),
                  );
                  if (authority._tag === "Failure") {
                    record = yield* save({
                      ...record,
                      status: "failed",
                      error: "Knowledge admission authorization failed",
                      items: record.items.map((value) =>
                        value.step === step
                          ? { ...value, status: "failed", outcome: "failure" }
                          : value,
                      ),
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    });
                    return yield* authority.failure;
                  }
                  record = yield* save({
                    ...record,
                    active: {
                      step,
                      phase: "admitting",
                      waitMode,
                      sourceIds,
                      sourcePosition: position,
                      knowledgeOutcomes: outcomes,
                    },
                    items: record.items.map((value) =>
                      value.step === step
                        ? {
                            ...value,
                            status: "running",
                            ...(targets === undefined
                              ? {}
                              : {
                                  knowledgeWarnings: targets.warnings.map(
                                    (warning) => warning.message,
                                  ),
                                }),
                          }
                        : value,
                    ),
                    updatedAt: DateTime.formatIso(yield* DateTime.now),
                  });
                  if (record.stopRequested) return false;
                  const live = yield* Effect.result(
                    options?.verifyKnowledgeCaller ??
                      Effect.fail(fail("authorize Knowledge admission")),
                  );
                  if (live._tag === "Failure") {
                    record = yield* save({
                      ...record,
                      active: null,
                      status: "failed",
                      error: "Knowledge admission authorization failed",
                      items: record.items.map((value) =>
                        value.step === step
                          ? { ...value, status: "failed", outcome: "failure" }
                          : value,
                      ),
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    });
                    return yield* live.failure;
                  }
                  const result = yield* Effect.result(knowledge.admit({ target: { sourceId } }));
                  if (result._tag === "Failure") {
                    const cause = result.failure;
                    if (
                      cause._tag === "KnowledgeSourceBusyError" ||
                      (cause._tag === "KnowledgeNotFoundError" && cause.entity === "source") ||
                      (cause._tag === "KnowledgeOperationError" &&
                        cause.code === "source_unavailable")
                    ) {
                      record = yield* save({
                        ...record,
                        active: null,
                        status: "failed",
                        error: "Knowledge admission failed",
                        items: record.items.map((value) =>
                          value.step === step
                            ? { ...value, status: "failed", outcome: "failure" }
                            : value,
                        ),
                        updatedAt: DateTime.formatIso(yield* DateTime.now),
                      });
                      return yield* fail("admit Knowledge", cause);
                    }
                    yield* Effect.logWarning("Routine Knowledge admission unresolved", {
                      invocationId,
                      step,
                      sourceId,
                      cause,
                    });
                    record = yield* save({
                      ...record,
                      status: "unresolved",
                      error: "Knowledge admission outcome unresolved",
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    });
                    return false;
                  }
                  if (
                    result.success.run.sourceId !== sourceId ||
                    result.success.run.operation !== "ingest"
                  ) {
                    record = yield* save({
                      ...record,
                      status: "unresolved",
                      error: "Knowledge admission provenance mismatch",
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    });
                    return false;
                  }
                  record = yield* save({
                    ...record,
                    active: {
                      step,
                      phase: "knowledge",
                      waitMode,
                      sourceIds,
                      sourcePosition: position,
                      knowledgeRunId: result.success.run.runId,
                      knowledgeOutcomes: outcomes,
                    },
                    items: record.items.map((value) =>
                      value.step === step
                        ? { ...value, knowledgeRunId: result.success.run.runId }
                        : value,
                    ),
                    updatedAt: DateTime.formatIso(yield* DateTime.now),
                  });
                  return true;
                }),
              );
              if (!admitted)
                return (
                  (yield* repository
                    .get(invocationId)
                    .pipe(Effect.mapError((cause) => fail("reload progress", cause)))) ?? record
                );
              record = yield* finishKnowledge(record);
              if (record.status !== "running") return record;
            }
            continue;
          }
          if (record.active !== null) return yield* fail("reconcile active item");
          const step = index + 1;
          const preparedResult = yield* Effect.result(
            definitions.prepareMessage({
              ...resolved.catalogInputs,
              agent: resolved.definition,
              item,
            }),
          );
          if (preparedResult._tag === "Failure") {
            record = yield* save({
              ...record,
              status: "failed",
              error: "Message preparation failed",
              items: record.items.map((value) =>
                value.step === step ? { ...value, status: "failed", outcome: "failure" } : value,
              ),
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
            return yield* fail("prepare message", preparedResult.failure);
          }
          const prepared = preparedResult.success;
          if (prepared.kind === "skip") {
            if (step === record.totalSteps) {
              return yield* controlLocks.withLock(
                input.commandId,
                Effect.gen(function* () {
                  const latest = yield* repository
                    .get(invocationId)
                    .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
                  if (latest === null) return yield* fail("reload progress");
                  if (latest.status === "stopped" && latest.stopRequested) return latest;
                  if (encodeJson(latest) !== encodeJson(record))
                    return yield* fail("concurrent progress");
                  return yield* save({
                    ...record,
                    currentStep: step + 1,
                    status: "completed",
                    items: record.items.map((value) =>
                      value.step === step
                        ? { ...value, status: "skipped", outcome: "skipped" }
                        : value,
                    ),
                    updatedAt: DateTime.formatIso(yield* DateTime.now),
                  });
                }),
              );
            }
            record = yield* save({
              ...record,
              currentStep: step + 1,
              items: record.items.map((value) =>
                value.step === step ? { ...value, status: "skipped", outcome: "skipped" } : value,
              ),
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
            continue;
          }
          const key = hashTelemetryId(encodeJson([input.commandId, step]));
          const commandId = CommandId.make(`routine:${key}`);
          const messageId = MessageId.make(`routine:${key}`);
          const preparedHash = hashTelemetryId(prepared.instruction);
          const controlled = yield* controlLocks.withLock(
            input.commandId,
            Effect.gen(function* () {
              const latest = yield* repository
                .get(invocationId)
                .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
              if (latest === null || latest.version !== record.version || latest.stopRequested)
                return false;
              if (encodeJson(latest) !== encodeJson(record))
                return yield* fail("reconcile invocation progress");
              yield* threads
                .getProjectThreadRecords({ projectId: input.projectId, threadId }, [])
                .pipe(Effect.mapError((cause) => fail("authorize thread", cause)));
              const currentAssociation = yield* repository
                .getAssociation(threadId)
                .pipe(Effect.mapError((cause) => fail("read association", cause)));
              if (
                currentAssociation === null ||
                currentAssociation.profileName !== record.profileName ||
                encodeJson(currentAssociation.origin) !== encodeJson(record.origin)
              )
                return yield* fail("validate association");
              if (record.active === null && continuation !== undefined) {
                const live = yield* Effect.result(continuation.verifyCaller);
                if (live._tag === "Failure") {
                  const receipt = yield* receipts
                    .getByCommandId(commandId)
                    .pipe(Effect.mapError((cause) => fail("read receipt", cause)));
                  const projectReceipt = yield* receipts
                    .getProjectByCommandId(commandId)
                    .pipe(Effect.mapError((cause) => fail("read project receipt", cause)));
                  if (Option.isNone(receipt) && Option.isNone(projectReceipt))
                    record = yield* save({
                      ...record,
                      status: "failed",
                      error: "Routine continuation authorization failed",
                      items: record.items.map((value) =>
                        value.step === step
                          ? { ...value, status: "failed", outcome: "failure" }
                          : value,
                      ),
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    });
                  return yield* live.failure;
                }
              }
              if (record.active === null)
                record = yield* save({
                  ...record,
                  currentStep: step,
                  active: {
                    step,
                    phase: "dispatching",
                    commandId,
                    messageId,
                    preparedHash,
                    preparedMessage: prepared.instruction,
                    waitMode,
                  },
                  items: record.items.map((value) =>
                    value.step === step ? { ...value, status: "running" } : value,
                  ),
                  updatedAt: DateTime.formatIso(yield* DateTime.now),
                });
              if (record.stopRequested) return false;
              const active = record.active;
              if (
                active === null ||
                active.step !== step ||
                active.commandId !== commandId ||
                active.messageId !== messageId ||
                active.preparedHash !== preparedHash ||
                active.waitMode !== waitMode ||
                active.phase !== "dispatching"
              )
                return yield* fail("reconcile active item");
              const unresolved = Effect.fn("RoutineService.markDispatchUnresolved")(function* (
                cause: RoutineExecutionError,
              ) {
                record = yield* save({
                  ...record,
                  status: "unresolved",
                  error: "Routine message ownership unresolved",
                  updatedAt: DateTime.formatIso(yield* DateTime.now),
                });
                return yield* cause;
              });
              const receiptResult = yield* Effect.result(
                receipts
                  .getByCommandId(commandId)
                  .pipe(Effect.mapError((cause) => fail("read receipt", cause))),
              );
              if (receiptResult._tag === "Failure") return yield* unresolved(receiptResult.failure);
              const receipt = receiptResult.success;
              let runId: typeof active.runId;
              if (Option.isSome(receipt)) return yield* unresolved(fail("conflicting receipt"));
              const projectReceipt = yield* Effect.result(
                receipts
                  .getProjectByCommandId(commandId)
                  .pipe(Effect.mapError((cause) => fail("read project receipt", cause))),
              );
              if (projectReceipt._tag === "Failure")
                return yield* unresolved(projectReceipt.failure);
              if (Option.isSome(projectReceipt.success))
                return yield* unresolved(fail("conflicting receipt"));
              if (active.preparedMessage === undefined)
                return yield* unresolved(fail("missing prepared message"));
              const preparedMessage = active.preparedMessage;
              const modelSelection = record.modelSelection ?? input.modelSelection;
              if (continuation !== undefined) {
                const live = yield* Effect.result(continuation.verifyCaller);
                if (live._tag === "Failure") {
                  record = yield* save({
                    ...record,
                    active: null,
                    status: "failed",
                    error: "Routine continuation authorization failed",
                    items: record.items.map((value) =>
                      value.step === step
                        ? { ...value, status: "failed", outcome: "failure" }
                        : value,
                    ),
                    updatedAt: DateTime.formatIso(yield* DateTime.now),
                  });
                  return yield* live.failure;
                }
              }
              const sentResult = yield* Effect.result(
                threads
                  .sendToThread({
                    projectId: input.projectId,
                    threadId,
                    commandId,
                    messageId,
                    text: preparedMessage,
                    attachments: [],
                    mode: "queue",
                    createdBy: "system",
                    creationSource: "server",
                    ...(modelSelection === undefined ? {} : { modelSelection }),
                  })
                  .pipe(
                    Effect.flatMap((sent) =>
                      sent.message.id !== messageId || sent.message.text !== preparedMessage
                        ? Effect.fail(fail("match accepted message"))
                        : acceptedRun(commandId, threadId, messageId, {
                            text: preparedMessage,
                            hash: preparedHash,
                          }),
                    ),
                  ),
              );
              if (sentResult._tag === "Failure") {
                const cause = sentResult.failure;
                const evidence = yield* Effect.result(
                  Effect.gen(function* () {
                    const after = yield* receipts
                      .getByCommandId(commandId)
                      .pipe(Effect.mapError((error) => fail("read receipt", error)));
                    if (
                      Option.isSome(after) &&
                      after.value.threadId === threadId &&
                      after.value.commandType === "message.dispatch" &&
                      after.value.status === "rejected"
                    )
                      return { kind: "rejected" as const };
                    if (Option.isNone(after)) {
                      const projectReceipt = yield* receipts
                        .getProjectByCommandId(commandId)
                        .pipe(Effect.mapError((error) => fail("read project receipt", error)));
                      if (
                        Option.isNone(projectReceipt) &&
                        (cause._tag === "ThreadManagementThreadArchivedError" ||
                          cause._tag === "ThreadManagementWorktreeRestoreError" ||
                          cause._tag === "ThreadManagementProviderInstanceDisabledError")
                      )
                        return { kind: "rejected" as const };
                      return { kind: "unresolved" as const };
                    }
                    const acceptedId = yield* acceptedRun(commandId, threadId, messageId, {
                      text: preparedMessage,
                      hash: preparedHash,
                    });
                    const projection = yield* threads
                      .getProjectThreadRecords(
                        { projectId: input.projectId, threadId },
                        ["messages", "runs"],
                        { messageIds: [messageId], runIds: [acceptedId] },
                      )
                      .pipe(Effect.mapError((error) => fail("reconcile message", error)));
                    if (
                      !projection.messages.some(
                        (message) =>
                          message.id === messageId &&
                          message.runId === acceptedId &&
                          message.text === active.preparedMessage,
                      ) ||
                      !projection.runs.some(
                        (run) => run.id === acceptedId && run.userMessageId === messageId,
                      )
                    )
                      return { kind: "unresolved" as const };
                    return { kind: "accepted" as const, runId: acceptedId };
                  }),
                );
                if (evidence._tag === "Failure")
                  yield* Effect.logWarning("Routine message reconciliation failed", {
                    invocationId,
                    cause: evidence.failure,
                    dispatchCause: cause,
                  });
                if (evidence._tag === "Success" && evidence.success.kind === "accepted") {
                  runId = evidence.success.runId;
                } else {
                  const rejected =
                    evidence._tag === "Success" && evidence.success.kind === "rejected";
                  record = yield* save({
                    ...record,
                    ...(rejected ? { active: null } : {}),
                    status: rejected ? "failed" : "unresolved",
                    error: rejected
                      ? "Message dispatch rejected"
                      : "Routine message ownership unresolved",
                    items: record.items.map((value) =>
                      rejected && value.step === step
                        ? { ...value, status: "failed", outcome: "failure" }
                        : value,
                    ),
                    updatedAt: DateTime.formatIso(yield* DateTime.now),
                  });
                  return yield* fail("dispatch message", cause);
                }
              } else {
                runId = sentResult.success;
              }
              record = yield* save({
                ...record,
                active: {
                  step,
                  phase: "accepted",
                  commandId,
                  messageId,
                  preparedHash,
                  waitMode,
                  runId,
                },
                items: record.items.map((value) =>
                  value.step === step ? { ...value, runId } : value,
                ),
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              });
              return record;
            }),
          );
          if (!controlled)
            return (
              (yield* repository
                .get(invocationId)
                .pipe(Effect.mapError((cause) => fail("reload progress", cause)))) ?? record
            );
          record = controlled;
          if (record.stopRequested) return record;
          const runId = record.active?.runId;
          if (runId === undefined) return yield* fail("missing accepted run");
          record = yield* observeAccepted(record, 30000);
          if (record.status !== "running") return record;
          continue;
        }
        return yield* save({
          ...record,
          status: "completed",
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
      }),
    );
  });
  const startOwner = Effect.fn("RoutineService.startOwner")(function* (
    input: Agents.AgentLaunchInput,
    options: Parameters<typeof run>[1],
    origin: string,
    key: string,
    recoveryHint?: RoutineRecord,
    continuation?: {
      readonly hint: RoutineRecord;
      readonly verifyCaller: Effect.Effect<void, RoutineExecutionError>;
    },
  ) {
    return yield* admissionLocks
      .withLock(
        input.commandId,
        Effect.gen(function* () {
          const existing = owners.get(input.commandId);
          if (existing !== undefined) {
            if (recoveryHint !== undefined || continuation !== undefined) return null;
            if (existing.key !== key) return yield* fail("reconcile invocation");
            return existing.admission;
          }
          const deferred = yield* Deferred.make<RoutineRecord, RoutineExecutionError>();
          const owner = { key, admission: deferred };
          owners.set(input.commandId, owner);
          const fiber = yield* Effect.interruptible(
            run(input, options, deferred, origin, recoveryHint, continuation),
          ).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit) && Deferred.isDoneUnsafe(deferred)
                ? Effect.logWarning(
                    recoveryHint === undefined
                      ? "Routine execution failed"
                      : "Routine recovery failed",
                    { invocationId: input.commandId, cause: exit.cause },
                  )
                : Effect.void,
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          );
          fiber.addObserver((exit) => {
            Deferred.doneUnsafe(deferred, exit);
            if (owners.get(input.commandId) === owner) owners.delete(input.commandId);
          });
          return deferred;
        }),
      )
      .pipe(Effect.uninterruptible);
  });
  const admitExistingText: RoutineService["Service"]["admitExistingText"] = Effect.fn(
    "RoutineService.admitExistingText",
  )(function* (input, options) {
    if (
      input.threadId === undefined ||
      input.commandName === undefined ||
      input.initialMessage !== undefined ||
      input.reuseExistingThread === false ||
      input.title !== undefined ||
      input.runtimeMode !== undefined ||
      input.interactionMode !== undefined ||
      input.workspaceStrategy !== undefined
    )
      return yield* fail("validate existing-thread input");
    const threadId = input.threadId;
    yield* threads
      .getProjectThreadRecords({ projectId: input.projectId, threadId }, [])
      .pipe(Effect.mapError((cause) => fail("authorize thread", cause)));
    const association = yield* repository
      .getAssociation(threadId)
      .pipe(Effect.mapError((cause) => fail("read association", cause)));
    if (association === null || association.profileName !== input.profileName)
      return yield* fail("validate association");
    const key = encodeJson([
      input.projectId,
      threadId,
      input.profileName,
      association.origin,
      input.commandName,
      input.startStep ?? 1,
      input.modelSelection ?? null,
      options?.waitMode ?? "terminal",
    ]);
    const admission = yield* startOwner(input, options, encodeJson(association.origin), key);
    if (admission === null) return yield* fail("reconcile invocation");
    const record = yield* Deferred.await(admission);
    const current = yield* repository
      .get(Agents.RoutineInvocationId.make(input.commandId))
      .pipe(Effect.mapError((cause) => fail("read invocation", cause)));
    const currentAssociation = yield* repository
      .getAssociation(threadId)
      .pipe(Effect.mapError((cause) => fail("read association", cause)));
    if (
      current === null ||
      currentAssociation === null ||
      current.invocationId !== record.invocationId ||
      current.projectId !== input.projectId ||
      current.threadId !== threadId ||
      current.profileName !== input.profileName ||
      current.commandName !== input.commandName ||
      current.startStep !== (input.startStep ?? 1) ||
      current.waitMode !== (options?.waitMode ?? "terminal") ||
      encodeJson(current.modelSelection ?? null) !== encodeJson(input.modelSelection ?? null) ||
      current.intentKey !== record.intentKey ||
      current.projectId !== record.projectId ||
      current.threadId !== record.threadId ||
      current.profileName !== record.profileName ||
      current.commandName !== record.commandName ||
      current.startStep !== record.startStep ||
      current.totalSteps !== record.totalSteps ||
      current.waitMode !== record.waitMode ||
      encodeJson(current.modelSelection ?? null) !== encodeJson(record.modelSelection ?? null) ||
      current.definitionFingerprint !== record.definitionFingerprint ||
      encodeJson(current.origin) !== encodeJson(record.origin) ||
      currentAssociation.profileName !== current.profileName ||
      encodeJson(currentAssociation.origin) !== encodeJson(current.origin)
    )
      return yield* fail("reconcile invocation");
    return { threadId, invocationId: record.invocationId, runId: null };
  });
  const continueExistingText: RoutineService["Service"]["continueExistingText"] = Effect.fn(
    "RoutineService.continueExistingText",
  )(function* (input, verifyCaller, verifyKnowledgeCaller) {
    yield* verifyCaller;
    const hint = yield* repository
      .get(input.invocationId)
      .pipe(Effect.mapError((cause) => fail("read invocation", cause)));
    if (
      hint === null ||
      hint.projectId !== input.projectId ||
      hint.threadId !== input.threadId ||
      hint.active?.phase === "knowledge" ||
      hint.waitMode === undefined
    )
      return yield* fail("validate continuation");
    const launch = yield* decodeAgentLaunchInput({
      projectId: hint.projectId,
      threadId: input.threadId,
      commandId: CommandId.make(input.invocationId),
      profileName: hint.profileName,
      commandName: hint.commandName,
      startStep: hint.startStep,
      initialMessage: undefined,
      ...(hint.modelSelection === undefined ? {} : { modelSelection: hint.modelSelection }),
    }).pipe(Effect.mapError((cause) => fail("validate continuation", cause)));
    const key = encodeJson([
      hint.projectId,
      input.threadId,
      hint.profileName,
      hint.origin,
      hint.commandName,
      hint.startStep,
      hint.modelSelection ?? null,
      hint.waitMode,
    ]);
    const admission = yield* startOwner(
      launch,
      {
        waitMode: hint.waitMode,
        ...(verifyKnowledgeCaller === undefined ? {} : { verifyKnowledgeCaller }),
      },
      encodeJson(hint.origin),
      key,
      undefined,
      { hint, verifyCaller },
    );
    if (admission === null) return yield* fail("invocation has live owner");
    yield* Deferred.await(admission);
    return { invocationId: input.invocationId };
  });
  const reconcileAccepted: RoutineService["Service"]["reconcileAccepted"] = Effect.fn(
    "RoutineService.reconcileAccepted",
  )(function* (invocationId) {
    const hint = yield* repository
      .get(invocationId)
      .pipe(Effect.mapError((cause) => fail("read invocation", cause)));
    if (
      hint !== null &&
      hint.threadId !== null &&
      hint.waitMode !== undefined &&
      (hint.active?.phase === "accepted" || hint.active?.phase === "dispatching") &&
      (hint.status === "running" || hint.status === "queued")
    ) {
      const waitMode = hint.waitMode;
      const input = yield* decodeAgentLaunchInput({
        projectId: hint.projectId,
        threadId: hint.threadId,
        commandId: CommandId.make(invocationId),
        profileName: hint.profileName,
        commandName: hint.commandName,
        startStep: hint.startStep,
        initialMessage: undefined,
        ...(hint.modelSelection === undefined ? {} : { modelSelection: hint.modelSelection }),
      }).pipe(Effect.mapError((cause) => fail("reconcile invocation", cause)));
      const key = encodeJson([
        hint.projectId,
        hint.threadId,
        hint.profileName,
        hint.origin,
        hint.commandName,
        hint.startStep,
        hint.modelSelection ?? null,
        hint.waitMode,
      ]);
      const admission = yield* startOwner(input, { waitMode }, encodeJson(hint.origin), key, hint);
      if (admission !== null) yield* Deferred.await(admission);
      return;
    }
    yield* locks.withLock(
      CommandId.make(invocationId),
      Effect.gen(function* () {
        const record = yield* repository
          .get(invocationId)
          .pipe(Effect.mapError((cause) => fail("read invocation", cause)));
        if (
          record === null ||
          !record.intentKey.startsWith("routine-v1:") ||
          (record.status !== "running" && record.status !== "queued") ||
          record.threadId === null ||
          record.waitMode === undefined ||
          (record.active !== null &&
            record.active.phase !== "knowledge" &&
            record.active.phase !== "admitting") ||
          (record.active === null && !record.stopRequested)
        )
          return;
        const key = `routine-v1:${hashTelemetryId(
          encodeJson([
            record.invocationId,
            record.projectId,
            record.threadId,
            record.profileName,
            record.commandName,
            record.startStep,
            record.modelSelection ?? null,
            record.waitMode,
          ]),
        )}`;
        const active = record.active;
        if (
          record.invocationId !== invocationId ||
          record.intentKey !== key ||
          (active !== null && active.waitMode !== record.waitMode) ||
          !Number.isInteger(record.startStep) ||
          record.startStep < 1 ||
          !Number.isInteger(record.totalSteps) ||
          (active !== null &&
            (active.step !== record.currentStep ||
              !Number.isInteger(active.step) ||
              active.step < record.startStep ||
              active.step > record.totalSteps))
        )
          return yield* fail("reconcile invocation");
        const association = yield* repository
          .getAssociation(record.threadId)
          .pipe(Effect.mapError((cause) => fail("read association", cause)));
        if (
          association === null ||
          association.profileName !== record.profileName ||
          encodeJson(association.origin) !== encodeJson(record.origin)
        )
          return yield* fail("validate association");
        yield* threads
          .getProjectThreadRecords({ projectId: record.projectId, threadId: record.threadId }, [])
          .pipe(Effect.mapError((cause) => fail("authorize thread", cause)));
        if (active === null) {
          yield* stop({ invocationId, projectId: record.projectId, threadId: record.threadId });
          return;
        }
        if (active.phase === "admitting") {
          yield* controlLocks.withLock(
            CommandId.make(invocationId),
            Effect.gen(function* () {
              const latest = yield* repository
                .get(invocationId)
                .pipe(Effect.mapError((cause) => fail("reload progress", cause)));
              if (
                latest === null ||
                (encodeJson(latest) !== encodeJson(record) &&
                  !(
                    latest.version === record.version + 1 &&
                    latest.stopRequested &&
                    !record.stopRequested &&
                    encodeJson({
                      ...latest,
                      version: record.version,
                      stopRequested: false,
                      updatedAt: record.updatedAt,
                    }) === encodeJson(record)
                  ))
              )
                return yield* fail("concurrent Knowledge progress");
              const next: RoutineRecord = {
                ...latest,
                status: "unresolved",
                error: "Knowledge admission identity or targets unresolved",
              };
              const updated = { ...next, updatedAt: DateTime.formatIso(yield* DateTime.now) };
              if (
                !(yield* repository
                  .replace(updated, latest.version)
                  .pipe(Effect.mapError((cause) => fail("save Knowledge recovery", cause))))
              )
                return yield* fail("concurrent Knowledge progress");
              return { ...updated, version: latest.version + 1 };
            }),
          );
          return;
        }
        if (active.phase === "knowledge") {
          if (
            active.knowledgeRunId === undefined ||
            active.sourcePosition !== 0 ||
            active.sourceIds?.length !== 1 ||
            active.sourceIds[0] === undefined ||
            record.items.filter((item) => item.step === active.step).length !== 1 ||
            !record.items.some(
              (item) =>
                item.step === active.step &&
                item.status === "running" &&
                item.knowledgeRunId === active.knowledgeRunId,
            )
          )
            return yield* fail("reconcile Knowledge invocation");
          yield* finishKnowledge(record);
          return;
        }
      }),
    );
  });
  const stop: RoutineService["Service"]["stop"] = Effect.fn("RoutineService.stop")(
    function* (input) {
      const commandId = CommandId.make(input.invocationId);
      return yield* controlLocks.withLock(
        commandId,
        Effect.gen(function* () {
          yield* threads
            .getProjectThreadRecords(input, [])
            .pipe(Effect.mapError((cause) => fail("authorize thread", cause)));
          const before = yield* repository
            .get(input.invocationId)
            .pipe(Effect.mapError((cause) => fail("read invocation", cause)));
          if (
            before === null ||
            before.projectId !== input.projectId ||
            before.threadId !== input.threadId
          )
            return { applied: false };
          const association = yield* repository
            .getAssociation(input.threadId)
            .pipe(Effect.mapError((cause) => fail("read association", cause)));
          if (
            association === null ||
            association.profileName !== before.profileName ||
            encodeJson(association.origin) !== encodeJson(before.origin)
          )
            return yield* fail("validate association");
          const applied = yield* repository
            .requestStop(input.invocationId, input.projectId, input.threadId)
            .pipe(Effect.mapError((cause) => fail("request stop", cause)));
          if (!applied) return { applied: false };
          const current = yield* repository
            .get(input.invocationId)
            .pipe(Effect.mapError((cause) => fail("read stopped invocation", cause)));
          if (current === null) return yield* fail("read stopped invocation");
          const active = current.active;
          if (active === null) {
            const stopped = {
              ...current,
              status: "stopped" as const,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            };
            if (
              !(yield* repository
                .replace(stopped, current.version)
                .pipe(Effect.mapError((cause) => fail("save stop", cause))))
            )
              return yield* fail("concurrent stop progress");
            return { applied: true };
          }
          if (
            active.phase !== "accepted" ||
            active.runId === undefined ||
            active.commandId === undefined ||
            active.messageId === undefined ||
            active.preparedHash === undefined
          )
            return { applied: true };
          const itemKey = hashTelemetryId(encodeJson([commandId, active.step]));
          if (
            !Number.isInteger(current.startStep) ||
            current.startStep < 1 ||
            !Number.isInteger(current.totalSteps) ||
            !Number.isInteger(active.step) ||
            active.step !== current.currentStep ||
            active.step < current.startStep ||
            active.step > current.totalSteps ||
            active.commandId !== CommandId.make(`routine:${itemKey}`) ||
            active.messageId !== MessageId.make(`routine:${itemKey}`) ||
            current.items.filter((item) => item.step === active.step).length !== 1 ||
            !current.items.some((item) => item.step === active.step && item.runId === active.runId)
          )
            return { applied: true };
          const evidence = yield* acceptedEvidence(
            active.commandId,
            input.threadId,
            active.messageId,
          );
          if (evidence === null || evidence.runId !== active.runId) return { applied: true };
          const text = authoredText(
            evidence,
            input.threadId,
            active.messageId,
            active.runId,
            active.preparedHash,
          );
          if (text === undefined) return { applied: true };
          const projection = yield* threads
            .getProjectThreadRecords(input, ["messages", "runs"], {
              messageIds: [active.messageId],
              runForMessageId: active.messageId,
            })
            .pipe(Effect.mapError((cause) => fail("reconcile message", cause)));
          if (
            !projection.messages.some(
              (message) =>
                message.id === active.messageId &&
                message.runId === active.runId &&
                message.text === text &&
                message.attachments.length === 0 &&
                (message.context?.records.length ?? 0) === 0 &&
                message.context?.guest === undefined,
            ) ||
            !projection.runs.some(
              (run) => run.id === active.runId && run.userMessageId === active.messageId,
            )
          )
            return { applied: true };
          yield* threads
            .interruptThread({
              projectId: input.projectId,
              threadId: input.threadId,
              runId: active.runId,
              followRestart: true,
              expectedMessage: { messageId: active.messageId, runId: active.runId, text },
              commandId: CommandId.make(
                `routine-stop:${hashTelemetryId(encodeJson([input.invocationId, active.runId]))}`,
              ),
            })
            .pipe(Effect.mapError((cause) => fail("interrupt owned run", cause)));
          return { applied: true };
        }),
      );
    },
  );
  return RoutineService.of({ admitExistingText, continueExistingText, reconcileAccepted, stop });
});

export const layer = Layer.effect(RoutineService, make);
