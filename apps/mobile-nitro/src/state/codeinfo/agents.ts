import { createAgentsEnvironmentAtoms } from "@t3tools/client-runtime/state/codeinfo/agents";

import { connectionAtomRuntime } from "../../connection/runtime.ts";

export const agentsEnvironment = createAgentsEnvironmentAtoms(connectionAtomRuntime);
