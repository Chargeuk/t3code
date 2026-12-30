import { createAgentsEnvironmentAtoms } from "@t3tools/client-runtime/state/codeinfo/agents";

import { connectionAtomRuntime } from "../../connection/runtime";

export const agentsEnvironment = createAgentsEnvironmentAtoms(connectionAtomRuntime);
