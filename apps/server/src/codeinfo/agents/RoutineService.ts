import { PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Agents from "@t3tools/contracts/codeinfo/agents";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

import type { RoutineDefinition } from "./AgentDefinitionService.ts";
import type { RoutineRecord } from "./AgentRoutineRepository.ts";

/** Fingerprint the loaded definition, without storing its contents in Routine history. */
export const routineDefinitionFingerprint = (definition: RoutineDefinition): string =>
  hashTelemetryId(encodeJson(definition));

/** Convert durable records to the public thread-scoped history shape. */
export const routineProgressSnapshot = (
  records: ReadonlyArray<RoutineRecord>,
): Agents.RoutineProgressSnapshot => ({
  invocations: records.flatMap((record) => {
    if (record.threadId === null) return [];
    return [
      {
        invocationId: record.invocationId,
        projectId: record.projectId,
        threadId: record.threadId,
        profileName: TrimmedNonEmptyString.make(record.profileName),
        commandName: TrimmedNonEmptyString.make(record.commandName),
        status: record.status === "unresolved" ? ("failed" as const) : record.status,
        totalSteps: PositiveInt.make(record.totalSteps),
        currentStep:
          record.currentStep > record.totalSteps ? null : PositiveInt.make(record.currentStep),
        items: record.items,
        updatedAt: record.updatedAt,
      },
    ];
  }),
});

import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Definitions from "./AgentDefinitionService.ts";
import * as Repository from "./AgentRoutineRepository.ts";
import * as Named from "./NamedAgentService.ts";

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
    readonly runExistingText: (
      input: Agents.AgentLaunchInput,
      options?: { readonly waitMode?: "terminal" | "delegated"; readonly timeoutMs?: number },
    ) => Effect.Effect<RoutineRecord, RoutineExecutionError>;
  }
>()("t3/codeinfo/agents/RoutineService") {}

const make = Effect.gen(function* () {
  const repository = yield* Repository.AgentRoutineRepository;
  const definitions = yield* Definitions.AgentDefinitionService;
  const named = yield* Named.NamedAgentService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const fail = (operation: string, cause?: unknown) =>
    new RoutineExecutionError({ operation, ...(cause === undefined ? {} : { cause }) });
  const runExistingText: RoutineService["Service"]["runExistingText"] = Effect.fn(
    "RoutineService.runExistingText",
  )(function* (input, options) {
    if (
      input.threadId === undefined ||
      input.commandName === undefined ||
      input.initialMessage !== undefined
    )
      return yield* fail("validate existing-thread input");
    const threadId = input.threadId;
    const commandName = input.commandName;
    const association = yield* repository
      .getAssociation(threadId)
      .pipe(Effect.mapError((cause) => fail("read association", cause)));
    if (association === null || association.profileName !== input.profileName)
      return yield* fail("validate association");
    const resolved = yield* named
      .resolveProfile({ projectId: input.projectId, profileName: input.profileName, threadId })
      .pipe(Effect.mapError((cause) => fail("resolve profile", cause)));
    if (encodeJson(association.origin) !== encodeJson(resolved.definition.origin))
      return yield* fail("validate association origin");
    const definition = yield* definitions
      .loadRoutine({ ...resolved.catalogInputs, agent: resolved.definition, commandName })
      .pipe(Effect.mapError((cause) => fail("load definition", cause)));
    const startStep = input.startStep ?? 1;
    if (!Number.isInteger(startStep) || startStep < 1 || startStep > definition.items.length)
      return yield* fail("validate start step");
    if (definition.items.slice(startStep - 1).some((item) => item.type !== "message"))
      return yield* fail("unsupported Knowledge item");
    const waitMode = options?.waitMode ?? "terminal";
    const fingerprint = routineDefinitionFingerprint(definition);
    const intentKey = hashTelemetryId(encodeJson([input, waitMode]));
    const invocationId = Agents.RoutineInvocationId.make(input.commandId);
    const now = DateTime.formatIso(yield* DateTime.now);
    const initial: RoutineRecord = {
      invocationId,
      intentKey,
      projectId: input.projectId,
      profileName: input.profileName,
      origin: association.origin,
      commandName,
      definitionFingerprint: fingerprint,
      startStep,
      totalSteps: definition.items.length,
      waitMode,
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
    const created = yield* repository
      .createOrGet(initial)
      .pipe(Effect.mapError((cause) => fail("create invocation", cause)));
    // Existing invocations need receipt reconciliation and are never dispatched by this entry point.
    if (!created.created) return created.record;
    let record = created.record;
    const save = (next: RoutineRecord) =>
      repository.replace(next, record.version).pipe(
        Effect.mapError((cause) => fail("save progress", cause)),
        Effect.flatMap((updated) =>
          updated
            ? Effect.succeed({ ...next, version: record.version + 1 })
            : Effect.fail(fail("concurrent progress")),
        ),
      );
    for (let index = startStep - 1; index < definition.items.length; index++) {
      const item = definition.items[index];
      if (item === undefined || item.type !== "message") return yield* fail("invalid item");
      const prepared = yield* definitions
        .prepareMessage({ ...resolved.catalogInputs, agent: resolved.definition, item })
        .pipe(Effect.mapError((cause) => fail("prepare message", cause)));
      const step = index + 1;
      if (prepared.kind === "skip") {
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
      record = yield* save({
        ...record,
        currentStep: step,
        active: { step, phase: "dispatching", commandId, messageId, preparedHash, waitMode },
        items: record.items.map((value) =>
          value.step === step ? { ...value, status: "running" } : value,
        ),
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      const sent = yield* threads
        .sendToThread({
          projectId: input.projectId,
          threadId,
          commandId,
          messageId,
          text: prepared.instruction,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        })
        .pipe(Effect.mapError((cause) => fail("dispatch message", cause)));
      if (sent.message.id !== messageId) return yield* fail("match accepted message");
      record = yield* save({
        ...record,
        active: {
          step,
          phase: "accepted",
          commandId,
          messageId,
          preparedHash,
          waitMode,
          runId: sent.run.id,
        },
        items: record.items.map((value) =>
          value.step === step ? { ...value, runId: sent.run.id } : value,
        ),
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      const result = yield* threads
        .waitForThread({
          projectId: input.projectId,
          threadId,
          runId: sent.run.id,
          timeoutMs: options?.timeoutMs ?? 30000,
          ...(waitMode === "delegated" ? { untilDelegatedWorkSettled: true } : {}),
        })
        .pipe(Effect.mapError((cause) => fail("wait for run", cause)));
      if (
        result.timedOut ||
        result.run === null ||
        (waitMode === "delegated" && result.resultRun === undefined)
      )
        return record;
      const finalRun = waitMode === "delegated" ? result.resultRun! : result.run;
      if (
        finalRun.status !== "completed" &&
        finalRun.status !== "failed" &&
        finalRun.status !== "cancelled" &&
        finalRun.status !== "interrupted" &&
        finalRun.status !== "rolled_back"
      )
        return record;
      const success = finalRun.status === "completed";
      record = yield* save({
        ...record,
        active: null,
        currentStep: step + 1,
        status: success ? "running" : "failed",
        items: record.items.map((value) =>
          value.step === step
            ? {
                ...value,
                status: success ? "completed" : "failed",
                resultRunId: finalRun.id,
                outcome: success ? "success" : "failure",
              }
            : value,
        ),
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      if (!success) return record;
    }
    return yield* save({
      ...record,
      status: "completed",
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    });
  });
  return RoutineService.of({ runExistingText });
});

export const layer = Layer.effect(RoutineService, make);
