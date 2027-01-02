import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { KnowledgeRunId, KnowledgeSourceId } from "../knowledge.ts";
import { ModelSelection } from "../modelSelection.ts";
import { OrchestrationV2ThreadLaunchInput } from "../orchestrationV2.ts";

export const RoutineInvocationId = TrimmedNonEmptyString.pipe(Schema.brand("RoutineInvocationId"));
export type RoutineInvocationId = typeof RoutineInvocationId.Type;

export const AgentCatalogInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
});
export type AgentCatalogInput = typeof AgentCatalogInput.Type;
// Descriptions and disabled reasons must be safe summaries, not definition contents.
export const AgentCatalog = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      description: Schema.optionalKey(Schema.String),
      disabledReason: Schema.optionalKey(Schema.String),
      routines: Schema.Array(
        Schema.Struct({
          name: TrimmedNonEmptyString,
          description: Schema.optionalKey(Schema.String),
          disabledReason: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
export type AgentCatalog = typeof AgentCatalog.Type;

export const AgentLaunchInput = Schema.Struct({
  projectId: ProjectId,
  commandId: CommandId,
  profileName: TrimmedNonEmptyString,
  creationSource: Schema.optionalKey(Schema.Literals(["web", "mobile"])),
  threadId: Schema.optionalKey(ThreadId),
  reuseExistingThread: Schema.optionalKey(Schema.Boolean),
  commandName: Schema.optionalKey(TrimmedNonEmptyString),
  startStep: Schema.optionalKey(PositiveInt),
  modelSelection: Schema.optionalKey(ModelSelection),
  title: Schema.optionalKey(OrchestrationV2ThreadLaunchInput.fields.title),
  runtimeMode: Schema.optionalKey(OrchestrationV2ThreadLaunchInput.fields.runtimeMode),
  interactionMode: Schema.optionalKey(OrchestrationV2ThreadLaunchInput.fields.interactionMode),
  workspaceStrategy: Schema.optionalKey(OrchestrationV2ThreadLaunchInput.fields.workspaceStrategy),
  initialMessage: OrchestrationV2ThreadLaunchInput.fields.initialMessage,
});
export type AgentLaunchInput = typeof AgentLaunchInput.Type;
export const AgentLaunchResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  invocationId: Schema.NullOr(RoutineInvocationId),
});
export type AgentLaunchResult = typeof AgentLaunchResult.Type;

export const RoutineStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  "failed",
  "stopped",
  "unresolved",
]);
export type RoutineStatus = typeof RoutineStatus.Type;
export const RoutineItemStatus = Schema.Literals([
  "pending",
  "running",
  "completed",
  "failed",
  "skipped",
  "stopped",
]);
export type RoutineItemStatus = typeof RoutineItemStatus.Type;
export const RoutineKnowledgeOutcome = Schema.Struct({
  sourceId: KnowledgeSourceId,
  runId: KnowledgeRunId,
  outcome: Schema.Literals(["success", "warning", "failure"]),
});
export type RoutineKnowledgeOutcome = typeof RoutineKnowledgeOutcome.Type;
export const RoutineProgress = Schema.Struct({
  invocationId: RoutineInvocationId,
  projectId: ProjectId,
  threadId: ThreadId,
  profileName: TrimmedNonEmptyString,
  commandName: TrimmedNonEmptyString,
  status: RoutineStatus,
  totalSteps: PositiveInt,
  currentStep: Schema.NullOr(PositiveInt),
  diagnostic: Schema.optionalKey(
    Schema.Struct({
      step: PositiveInt,
      operation: Schema.Literals([
        "message_preparation",
        "message_dispatch",
        "message_ownership",
        "message_wait",
        "definition",
        "knowledge_targets",
        "knowledge_authorization",
        "knowledge_admission",
        "knowledge_provenance",
      ]),
    }),
  ),
  items: Schema.Array(
    Schema.Struct({
      step: PositiveInt,
      status: RoutineItemStatus,
      runId: Schema.NullOr(RunId),
      resultRunId: Schema.NullOr(RunId),
      knowledgeRunId: Schema.NullOr(KnowledgeRunId),
      knowledgeOutcomes: Schema.optionalKey(Schema.Array(RoutineKnowledgeOutcome)),
      knowledgeWarnings: Schema.optionalKey(Schema.Array(Schema.String)),
      outcome: Schema.NullOr(Schema.Literals(["success", "warning", "failure", "skipped"])),
    }),
  ),
  updatedAt: IsoDateTime,
});
export type RoutineProgress = typeof RoutineProgress.Type;
export const RoutineProgressInput = Schema.Struct({ projectId: ProjectId, threadId: ThreadId });
export type RoutineProgressInput = typeof RoutineProgressInput.Type;
// Read and subscription use the same project/thread-scoped snapshot; subscriptions start with a snapshot.
export const RoutineProgressSnapshot = Schema.Struct({
  invocations: Schema.Array(RoutineProgress),
});
export type RoutineProgressSnapshot = typeof RoutineProgressSnapshot.Type;
export const RoutineStopInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  invocationId: RoutineInvocationId,
});
export type RoutineStopInput = typeof RoutineStopInput.Type;
export const RoutineContinueResult = Schema.Struct({ invocationId: RoutineInvocationId });
export type RoutineContinueResult = typeof RoutineContinueResult.Type;
export const RoutineStopResult = Schema.Struct({ applied: Schema.Boolean });
export type RoutineStopResult = typeof RoutineStopResult.Type;

export class AgentRpcError extends Schema.TaggedError<AgentRpcError>()("AgentRpcError", {
  code: Schema.Literals([
    "not_found",
    "invalid_definition",
    "invalid_input",
    "unavailable",
    "execution_failed",
  ]),
}) {
  override get message(): string {
    return "The Agent or Routine operation could not be completed.";
  }
}
