import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RoutineProgress } from "@t3tools/contracts/codeinfo/agents";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../runtime.ts";

export function createAgentsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    agentCatalog: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:codeinfo:agent-catalog",
      tag: WS_METHODS.agentCatalog,
    }),
    agentLaunch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:codeinfo:agent-launch",
      tag: WS_METHODS.agentLaunch,
    }),
    routineLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:codeinfo:routine-live",
      tag: WS_METHODS.routineSubscribe,
    }),
    routineStop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:codeinfo:routine-stop",
      tag: WS_METHODS.routineStop,
    }),
    routineContinue: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:codeinfo:routine-continue",
      tag: WS_METHODS.routineContinue,
    }),
  };
}

export function createFreshAgentLaunch(makeId: () => string) {
  let busy = false;
  let attempt: { key: string; commandId: CommandId; threadId: ThreadId } | null = null;
  return {
    get busy() {
      return busy;
    },
    begin(key: string) {
      if (busy) return null;
      attempt =
        attempt?.key === key
          ? attempt
          : { key, commandId: CommandId.make(makeId()), threadId: ThreadId.make(makeId()) };
      busy = true;
      return attempt;
    },
    finish(success: boolean) {
      busy = false;
      if (success) attempt = null;
    },
  };
}

export function isFreshAgentLaunchScope(
  current: { environmentId: string | null; projectId: string | undefined } | null,
  environmentId: string,
  projectId: string,
) {
  return current?.environmentId === environmentId && current.projectId === projectId;
}

export function routineKnowledgeWarning(warning: string) {
  switch (warning) {
    case "Plan scope handoff is unavailable; using the working repository only.":
      return msg("Plan scope handoff is unavailable; using the working repository only.");
    case "Plan scope handoff is invalid; using the working repository only.":
      return msg("Plan scope handoff is invalid; using the working repository only.");
    case "Plan scope skipped an invalid repository path.":
      return msg("Plan scope skipped an invalid repository path.");
    case "Plan scope skipped an unavailable or unindexed repository.":
      return msg("Plan scope skipped an unavailable or unindexed repository.");
    case "Plan scope skipped a duplicate repository.":
      return msg("Plan scope skipped a duplicate repository.");
    default:
      return msg("Warning");
  }
}

export function routineDiagnosticOperation(
  operation: NonNullable<RoutineProgress["diagnostic"]>["operation"],
) {
  switch (operation) {
    case "message_preparation":
      return msg("Message preparation");
    case "message_dispatch":
      return msg("Message dispatch");
    case "message_ownership":
      return msg("Message ownership");
    case "message_wait":
      return msg("Waiting for the message");
    case "definition":
      return msg("Routine definition");
    case "knowledge_targets":
      return msg("Knowledge target resolution");
    case "knowledge_authorization":
      return msg("Knowledge admission authorization");
    case "knowledge_admission":
      return msg("Knowledge admission");
    case "knowledge_provenance":
      return msg("Knowledge admission provenance");
  }
}
