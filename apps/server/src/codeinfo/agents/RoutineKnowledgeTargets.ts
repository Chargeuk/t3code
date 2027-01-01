import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as RepositoryKnowledge from "../../knowledge/RepositoryKnowledge.ts";
import * as AgentDefinitionService from "./AgentDefinitionService.ts";
import type { RoutineItem } from "./AgentDefinitionService.ts";

const decodeHandoff = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ additional_repositories: Schema.optionalKey(Schema.Unknown) }),
  ),
);
const decodeEntry = Schema.decodeUnknownOption(Schema.Struct({ path: Schema.String }));

export class RoutineKnowledgeTargetError extends Schema.TaggedError<RoutineKnowledgeTargetError>()(
  "RoutineKnowledgeTargetError",
  {
    reason: Schema.Literals(["source_not_ingested", "source_unavailable"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "source_not_ingested"
      ? "The selected Knowledge source has not been ingested."
      : "The selected Knowledge source is unavailable or its canonical root changed.";
  }
}

export const resolveRoutineKnowledgeTargets = Effect.fn("Routine.resolveKnowledgeTargets")(
  function* (item: Extract<RoutineItem, { type: "reingest" }>, workingRoot: string) {
    const knowledge = yield* RepositoryKnowledge.RepositoryKnowledge;
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs
      .realPath(workingRoot)
      .pipe(
        Effect.mapError(
          (cause) => new RoutineKnowledgeTargetError({ reason: "source_unavailable", cause }),
        ),
      );
    const selected = yield* knowledge.resolve({ root });
    if (selected.root !== root)
      return yield* new RoutineKnowledgeTargetError({ reason: "source_unavailable" });
    if (!selected.source || selected.source.indexedAt === null)
      return yield* new RoutineKnowledgeTargetError({ reason: "source_not_ingested" });
    if ("sourceId" in item && item.sourceId !== selected.source.sourceId)
      return yield* new RoutineKnowledgeTargetError({ reason: "source_unavailable" });
    const sourceIds = [selected.source.sourceId];
    const warnings: Array<{ message: string }> = [];
    if (!("target" in item) || item.target !== "plan_scope") return { sourceIds, warnings };

    const definitions = yield* AgentDefinitionService.AgentDefinitionService;
    const path = yield* Path.Path;
    const handoff = yield* Effect.result(definitions.readPlanScope(workingRoot));
    if (handoff._tag === "Failure" || handoff.success === undefined) {
      warnings.push({
        message: "Plan scope handoff is unavailable; using the working repository only.",
      });
      return { sourceIds, warnings };
    }
    const decoded = yield* Effect.result(decodeHandoff(handoff.success));
    if (
      decoded._tag === "Failure" ||
      (decoded.success.additional_repositories !== undefined &&
        !Array.isArray(decoded.success.additional_repositories))
    ) {
      warnings.push({
        message: "Plan scope handoff is invalid; using the working repository only.",
      });
      return { sourceIds, warnings };
    }
    for (const raw of decoded.success.additional_repositories ?? []) {
      const entry = decodeEntry(raw);
      if (entry._tag === "None" || !path.isAbsolute(entry.value.path.trim())) {
        warnings.push({
          message: "Plan scope skipped an invalid repository path.",
        });
        continue;
      }
      if (path.resolve(entry.value.path.trim()) === path.resolve(workingRoot)) {
        warnings.push({
          message: "Plan scope skipped a duplicate repository.",
        });
        continue;
      }
      warnings.push({
        message: "Plan scope skipped an unavailable or unindexed repository.",
      });
    }
    return { sourceIds, warnings };
  },
);
