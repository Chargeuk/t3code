import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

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
    routineProgress: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:codeinfo:routine-progress",
      tag: WS_METHODS.routineProgress,
    }),
    routineLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:codeinfo:routine-live",
      tag: WS_METHODS.routineSubscribe,
    }),
    routineStop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:codeinfo:routine-stop",
      tag: WS_METHODS.routineStop,
    }),
  };
}
