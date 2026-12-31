import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveAgentTools } from "../../mcp/resolveAgentTools.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Definitions from "./AgentDefinitionService.ts";
import * as Repository from "./AgentRoutineRepository.ts";
import { nativeAgentAssetsRoot } from "./NativeAgentAssets.ts";

export class AgentProfileLookupError extends Schema.TaggedError<AgentProfileLookupError>()(
  "AgentProfileLookupError",
  {
    threadId: Schema.String,
    operation: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not resolve the thread's named Agent profile during ${this.operation}: ${this.reason}.`;
  }
}

export const isAgentProfileLookupError = Schema.is(AgentProfileLookupError);
const isAgentDefinitionError = Schema.is(Definitions.AgentDefinitionError);

export class AgentProfileLookup extends Context.Service<
  AgentProfileLookup,
  {
    readonly resolve: (
      threadId: ThreadId,
    ) => Effect.Effect<ProviderAdapter.ProviderAdapterProfile | undefined, AgentProfileLookupError>;
  }
>()("t3/codeinfo/agents/AgentProfileLookup") {}

export const layer = Layer.effect(
  AgentProfileLookup,
  Effect.gen(function* () {
    const repository = yield* Repository.AgentRoutineRepository;
    const definitions = yield* Definitions.AgentDefinitionService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const path = yield* Path.Path;
    const assets = yield* nativeAgentAssetsRoot;
    return AgentProfileLookup.of({
      resolve: Effect.fn("AgentProfileLookup.resolve")(
        function* (threadId) {
          const association = yield* repository.getAssociation(threadId);
          if (association === null) return undefined;
          const { thread } = yield* projections.getThreadRecords(threadId, []);
          const project = yield* projects.get(thread.projectId);
          if (Option.isNone(project)) {
            return yield* new AgentProfileLookupError({
              threadId,
              operation: "project lookup",
              reason: "project not found",
            });
          }
          const currentSettings = yield* settings.getSettings;
          const configured = currentSettings.codeinfoAgentCatalogRoot.trim();
          const definition = yield* definitions.resolve({
            workspaceRoot: project.value.workspaceRoot,
            packagedSupportRoot: assets,
            ...(configured
              ? { codeinfoCatalog: { root: configured, supportRoot: path.dirname(configured) } }
              : {}),
            name: association.profileName,
            origin: association.origin,
          });
          const unsupported = definition.unsupported;
          if (unsupported.length > 0) {
            return yield* new AgentProfileLookupError({
              threadId,
              operation: "resolve profile",
              reason: unsupported.includes("profile setting: model_auto_compact_token_limit")
                ? "invalid profile auto-compact token limit"
                : unsupported.includes("profile setting: model_reasoning_summary")
                  ? "unsupported profile reasoning summary"
                  : unsupported.includes("profile setting: hide_agent_reasoning")
                    ? "unsupported profile hide_agent_reasoning setting"
                    : "unsupported profile configuration",
              cause: unsupported,
            });
          }
          const rawWebSearch = definition.defaults.webSearch;
          const normalizedWebSearch =
            typeof rawWebSearch === "string" ? rawWebSearch.trim().toLowerCase() : rawWebSearch;
          const webSearch =
            normalizedWebSearch === true || normalizedWebSearch === "true"
              ? "live"
              : normalizedWebSearch === false || normalizedWebSearch === "false"
                ? "disabled"
                : normalizedWebSearch;
          if (
            webSearch !== undefined &&
            webSearch !== "disabled" &&
            webSearch !== "cached" &&
            webSearch !== "indexed" &&
            webSearch !== "live"
          ) {
            return yield* new AgentProfileLookupError({
              threadId,
              operation: "resolve profile",
              reason: "unsupported profile web search setting",
            });
          }
          const enabled = new Set(
            resolveAgentTools(currentSettings, thread.projectId, thread.toolOverrides).servers.map(
              (server) => server.name,
            ),
          );
          if (definition.mcpServerNames.some((name) => !enabled.has(name))) {
            return yield* new AgentProfileLookupError({
              threadId,
              operation: "resolve profile",
              reason: "a requested MCP server is unavailable or disabled",
              cause: definition.mcpServerNames.filter((name) => !enabled.has(name)),
            });
          }
          const profile: ProviderAdapter.ProviderAdapterProfile = {
            ...(webSearch === undefined &&
            definition.defaults.viewImage === undefined &&
            definition.defaults.autoCompactTokenLimit === undefined &&
            definition.defaults.reasoningSummary === undefined
              ? {}
              : {
                  codex: {
                    ...(webSearch === undefined ? {} : { webSearch }),
                    ...(definition.defaults.viewImage === undefined
                      ? {}
                      : { viewImage: definition.defaults.viewImage }),
                    ...(definition.defaults.autoCompactTokenLimit === undefined
                      ? {}
                      : { autoCompactTokenLimit: definition.defaults.autoCompactTokenLimit }),
                    ...(definition.defaults.reasoningSummary === undefined
                      ? {}
                      : { reasoningSummary: definition.defaults.reasoningSummary }),
                  },
                }),
            trustedInstructions:
              definition.systemPrompt === undefined ? [] : [definition.systemPrompt],
          };
          return profile;
        },
        (effect, threadId) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isAgentProfileLookupError(cause)
                ? cause
                : new AgentProfileLookupError({
                    threadId,
                    operation: isAgentDefinitionError(cause) ? cause.operation : "resolve profile",
                    reason: isAgentDefinitionError(cause) ? cause.reason : "profile lookup failed",
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
