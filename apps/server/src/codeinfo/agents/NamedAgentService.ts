import { MessageId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Agents from "@t3tools/contracts/codeinfo/agents";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { AcpRegistrySettings, isCopilotAcpSettings } from "@t3tools/provider-acp-registry/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as OrchestrationMcp from "../../mcp/OrchestratorMcpService.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { CanRememberProjectApproval } from "../../orchestration-v2/CommandPolicy.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Definitions from "./AgentDefinitionService.ts";
import * as Repository from "./AgentRoutineRepository.ts";
import { nativeAgentAssetsRoot } from "./NativeAgentAssets.ts";

const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelection);
const decodeAcpRegistrySettings = Schema.decodeUnknownEffect(AcpRegistrySettings);

export class NamedAgentError extends Schema.TaggedError<NamedAgentError>()("NamedAgentError", {
  operation: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Named Agent ${this.operation}: ${this.reason}.`;
  }
}

type Resolution = {
  readonly catalogInputs: Definitions.CatalogInputs;
  readonly definition: Definitions.AgentDefinition;
};
export interface NamedAgentLaunchOptions {
  /** Supplied only by an authenticated caller after authorizing dispatch to this thread. */
  readonly continuationAuthority?: {
    readonly authorized: true;
    readonly managesProviders: boolean;
    readonly canRememberProjectApproval: boolean;
  };
}
export class NamedAgentService extends Context.Service<
  NamedAgentService,
  {
    readonly catalog: (
      input: Agents.AgentCatalogInput,
    ) => Effect.Effect<Agents.AgentCatalog, NamedAgentError>;
    readonly resolveProfile: (input: {
      readonly projectId: ProjectId;
      readonly profileName: string;
      readonly threadId?: ThreadId;
    }) => Effect.Effect<Resolution, NamedAgentError>;
    readonly launch: (
      input: Agents.AgentLaunchInput,
      options?: NamedAgentLaunchOptions,
    ) => Effect.Effect<Agents.AgentLaunchResult, NamedAgentError>;
  }
>()("t3/codeinfo/agents/NamedAgentService") {}

const make = Effect.gen(function* () {
  const definitions = yield* Definitions.AgentDefinitionService;
  const repository = yield* Repository.AgentRoutineRepository;
  const projects = yield* ProjectService.ProjectService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const events = yield* EventStore.EventStoreV2;
  const path = yield* Path.Path;
  const assets = yield* nativeAgentAssetsRoot;
  const intakeContext = yield* Effect.context<
    | ThreadManagement.ThreadManagementService
    | ThreadLaunch.ThreadLaunchService
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | ServerSettings.ServerSettingsService
    | DocumentText.DocumentText
  >();
  const error = (operation: string, reason: string, cause?: unknown) =>
    new NamedAgentError({ operation, reason, ...(cause === undefined ? {} : { cause }) });
  const projectFor = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((cause) => error("project", "could not read project", cause)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(error("project", "project not found")),
          onSome: Effect.succeed,
        }),
      ),
    );
  const inputsFor = Effect.fn("NamedAgentService.inputsFor")(function* (projectId: ProjectId) {
    const project = yield* projectFor(projectId);
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError((cause) => error("settings", "could not read settings", cause)),
    );
    const shells = yield* projects.listShells().pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Could not list optional project roots", { cause });
          return [];
        }),
      ),
    );
    const roots = new Set([path.resolve(project.workspaceRoot)]);
    const otherProjectRoots: string[] = [];
    for (const shell of shells) {
      const normalized = path.resolve(shell.workspaceRoot);
      if (roots.has(normalized)) continue;
      roots.add(normalized);
      otherProjectRoots.push(shell.workspaceRoot);
    }
    const root = settings.codeinfoAgentCatalogRoot.trim();
    const catalogInputs: Definitions.CatalogInputs = {
      workspaceRoot: project.workspaceRoot,
      packagedSupportRoot: assets,
      otherProjectRoots,
      ...(root ? { codeinfoCatalog: { root, supportRoot: path.dirname(root) } } : {}),
    };
    return { project, settings, catalogInputs };
  });
  const resolveProfile: NamedAgentService["Service"]["resolveProfile"] = Effect.fn(
    "NamedAgentService.resolveProfile",
  )(function* (input) {
    const { catalogInputs } = yield* inputsFor(input.projectId);
    let origin: Definitions.CatalogOrigin | undefined;
    if (input.threadId !== undefined) {
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError((cause) => error("resolve", "could not read thread", cause)));
      if (shell === null || shell.projectId !== input.projectId)
        return yield* error("resolve", "thread not found in project");
      const association = yield* repository
        .getAssociation(input.threadId)
        .pipe(Effect.mapError((cause) => error("resolve", "could not read association", cause)));
      if (association !== null) {
        if (association.profileName !== input.profileName)
          return yield* error("resolve", "thread has a different profile");
        origin = association.origin;
      }
    }
    const definition = yield* definitions
      .resolve({
        ...catalogInputs,
        name: input.profileName,
        ...(origin === undefined ? {} : { origin }),
      })
      .pipe(Effect.mapError((cause) => error("resolve", cause.reason, cause)));
    return { catalogInputs, definition };
  });
  const catalog: NamedAgentService["Service"]["catalog"] = Effect.fn("NamedAgentService.catalog")(
    function* ({ projectId, threadId }) {
      const association =
        threadId === undefined
          ? null
          : yield* threads.getProjectThreadRecords({ projectId, threadId }, []).pipe(
              Effect.mapError((cause) =>
                error("catalog", "could not verify thread in project", cause),
              ),
              Effect.flatMap(() =>
                repository
                  .getAssociation(threadId)
                  .pipe(
                    Effect.mapError((cause) =>
                      error("catalog", "could not read association", cause),
                    ),
                  ),
              ),
            );
      const { catalogInputs } = yield* inputsFor(projectId);
      const summaries = yield* definitions
        .list(catalogInputs)
        .pipe(Effect.mapError((cause) => error("catalog", cause.reason, cause)));
      const entries: ReadonlyArray<Definitions.AgentSummary> =
        association !== null &&
        !summaries.some((summary) => summary.name === association.profileName)
          ? [...summaries, { name: association.profileName, origin: association.origin }]
          : summaries;
      const agents = yield* Effect.forEach(entries, (summary) =>
        Effect.gen(function* () {
          const bound = association?.profileName === summary.name ? association : null;
          if (bound === null && summary.disabledReason !== undefined)
            return { name: summary.name, disabledReason: summary.disabledReason, routines: [] };
          const resolved = yield* Effect.result(
            definitions.resolve({
              ...catalogInputs,
              name: summary.name,
              origin: bound?.origin ?? summary.origin,
            }),
          );
          if (resolved._tag === "Failure")
            return { name: summary.name, disabledReason: resolved.failure.reason, routines: [] };
          const listed = yield* Effect.result(
            definitions.listRoutines({ ...catalogInputs, agent: resolved.success }),
          );
          if (listed._tag === "Failure") {
            yield* Effect.logWarning("Agent routine enumeration failed", {
              reason: listed.failure.reason,
            });
          }
          const routines = listed._tag === "Success" ? listed.success : [];
          return {
            name: summary.name,
            ...(resolved.success.description === undefined
              ? {}
              : { description: resolved.success.description }),
            ...(threadId !== undefined && bound === null
              ? { disabledReason: "thread has no matching profile association" }
              : {}),
            routines: routines.map((routine) => ({
              name: routine.commandName,
              ...(routine.description === undefined ? {} : { description: routine.description }),
              ...(routine.disabledReason === undefined
                ? {}
                : { disabledReason: routine.disabledReason }),
            })),
          };
        }),
      );
      return { agents };
    },
  );
  const launch: NamedAgentService["Service"]["launch"] = Effect.fn("NamedAgentService.launch")(
    function* (input, options) {
      if (input.commandName !== undefined || input.startStep !== undefined)
        return yield* error("launch", "Routine execution requires the Routine service");
      if (input.threadId !== undefined && input.reuseExistingThread !== false) {
        const threadId = input.threadId;
        const authority = options?.continuationAuthority;
        if (authority?.authorized !== true)
          return yield* error("launch", "continuation requires caller authorization");
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError((cause) => error("launch", "could not read thread", cause)));
        if (
          shell === null ||
          shell.projectId !== input.projectId ||
          shell.archivedAt !== null ||
          shell.deletedAt !== null
        )
          return yield* error("launch", "active thread not found in project");
        const association = yield* repository
          .getAssociation(threadId)
          .pipe(Effect.mapError((cause) => error("launch", "could not read association", cause)));
        if (association === null || association.profileName !== input.profileName)
          return yield* error("launch", "thread has no matching profile association");
        yield* resolveProfile({
          projectId: input.projectId,
          profileName: input.profileName,
          threadId,
        });
        if (
          input.workspaceStrategy !== undefined ||
          input.title !== undefined ||
          (input.runtimeMode !== undefined && input.runtimeMode !== shell.runtimeMode) ||
          (input.interactionMode !== undefined && input.interactionMode !== shell.interactionMode)
        )
          return yield* error(
            "launch",
            "continuation cannot change thread workspace, title, or modes",
          );
        if (input.initialMessage === undefined) {
          if (input.modelSelection !== undefined)
            return yield* error("launch", "model selection requires a message");
          return { threadId, runId: null, invocationId: null };
        }
        let selection = input.modelSelection;
        if (selection !== undefined && !(yield* threads.hasReceipt(input.commandId))) {
          const instanceId = selection.instanceId;
          const project = yield* projectFor(input.projectId);
          const registry = yield* providers.getProviders;
          const provider = OrchestrationMcp.withWorkspaceModels(
            registry,
            shell.worktreePath ?? project.workspaceRoot,
          ).find((item) => item.instanceId === instanceId);
          if (provider === undefined)
            return yield* error("launch", "selected provider is not configured");
          const model = OrchestrationMcp.modelCatalogSwitchedByOptions(
            provider,
            selection.model,
            selection.options,
          );
          if (model === undefined) {
            const advertised: Effect.Effect<void, OrchestratorMcpFailure> =
              OrchestrationMcp.requireAdvertisedModel(provider, selection.model);
            yield* advertised.pipe(
              Effect.mapError((cause) => error("launch", "model is unavailable", cause)),
            );
          }
          const validated = yield* OrchestrationMcp.validateModelOptions(
            provider,
            selection.model,
            selection.options,
            model,
          ).pipe(Effect.mapError((cause) => error("launch", "invalid model options", cause)));
          if (validated !== undefined) selection = { ...selection, options: validated };
        }
        const messageId =
          input.initialMessage.messageId ?? MessageId.make(`agent:${input.commandId}`);
        const dispatched = yield* ThreadMessageIntake.dispatchCommand(
          {
            type: "message.dispatch",
            commandId: input.commandId,
            threadId,
            messageId,
            text: input.initialMessage.text,
            attachments: input.initialMessage.attachments,
            ...(input.initialMessage.context === undefined
              ? {}
              : { context: input.initialMessage.context }),
            ...(selection === undefined ? {} : { modelSelection: selection }),
            createdBy: "user",
            creationSource: input.creationSource ?? "web",
            dispatchMode: { type: "queue_after_active" },
          },
          { managesProviders: authority.managesProviders },
        ).pipe(
          Effect.provide(intakeContext),
          Effect.provideService(CanRememberProjectApproval, authority.canRememberProjectApproval),
          Effect.mapError((cause) => error("launch", "native message dispatch failed", cause)),
        );
        const messageEvent = dispatched.storedEvents.findLast(
          (stored) =>
            stored.event.threadId === threadId &&
            stored.event.type === "message.updated" &&
            stored.event.payload.id === messageId,
        );
        const eventRunId =
          messageEvent?.event.type === "message.updated" ? messageEvent.event.payload.runId : null;
        if (eventRunId == null)
          return yield* error("launch", "accepted command has no matching message run");
        const { runs } = yield* threads
          .getProjectThreadRecords({ projectId: input.projectId, threadId }, ["runs"], {
            runForMessageId: messageId,
          })
          .pipe(Effect.mapError((cause) => error("launch", "could not read accepted run", cause)));
        const run = runs.find(
          (candidate) => candidate.id === eventRunId && candidate.userMessageId === messageId,
        );
        if (run === undefined)
          return yield* error("launch", "accepted command has no matching scoped run");
        return { threadId, runId: run.id, invocationId: null };
      }
      if (input.initialMessage !== undefined) {
        const receipt = yield* receipts
          .getByCommandId(input.commandId)
          .pipe(
            Effect.mapError((cause) => error("launch", "could not read launch receipt", cause)),
          );
        if (
          Option.isNone(receipt) ||
          receipt.value.status !== "accepted" ||
          receipt.value.commandType !== "thread.create"
        ) {
          return yield* error(
            "launch",
            "initial-message launch is unavailable until association recovery is supported",
          );
        }
        const threadId = receipt.value.threadId;
        if (input.threadId !== undefined && input.threadId !== threadId)
          return yield* error("launch", "accepted launch has a different thread");
        const association = yield* repository
          .getAssociation(threadId)
          .pipe(Effect.mapError((cause) => error("launch", "could not read association", cause)));
        if (association === null || association.profileName !== input.profileName)
          return yield* error("launch", "accepted launch has no matching profile association");
        yield* resolveProfile({
          projectId: input.projectId,
          profileName: input.profileName,
          threadId,
        });
        const messageId =
          input.initialMessage.messageId ?? MessageId.make(`agent:${input.commandId}`);
        const { runs } = yield* threads
          .getProjectThreadRecords({ projectId: input.projectId, threadId }, ["runs"], {
            runForMessageId: messageId,
          })
          .pipe(Effect.mapError((cause) => error("launch", "could not read accepted run", cause)));
        const run = runs.find((candidate) => candidate.userMessageId === messageId);
        const recorded = yield* events.readByCommandId({ commandId: input.commandId }).pipe(
          Stream.runCollect,
          Effect.mapError((cause) => error("launch", "could not read accepted events", cause)),
        );
        if (
          run === undefined ||
          !Array.from(recorded).some(
            (stored) =>
              stored.event.threadId === threadId &&
              stored.event.type === "run.created" &&
              stored.event.payload.id === run.id,
          )
        )
          return yield* error("launch", "accepted launch has no matching message run");
        return { threadId, runId: run.id, invocationId: null };
      }
      const { project, settings } = yield* inputsFor(input.projectId);
      const { definition } = yield* resolveProfile({
        projectId: input.projectId,
        profileName: input.profileName,
      });
      const hasReceipt = yield* threads.hasReceipt(input.commandId);
      if (hasReceipt && input.modelSelection === undefined)
        return yield* error("launch", "replayed profile selection cannot be recovered");
      const effective = resolveProjectSettings(settings, input.projectId, project).settings;
      const registry = yield* providers.getProviders;
      const fallback = effective.defaultModelSelection ?? effective.fallbackModelSelection;
      let selection = input.modelSelection;
      if (selection === undefined) {
        if (definition.invalidDefaults.includes("provider"))
          return yield* error("launch", "invalid profile provider default");
        if (definition.invalidDefaults.includes("model"))
          return yield* error("launch", "invalid profile model default");
        const copilotHint =
          definition.origin.kind === "codeinfo" && definition.defaults.provider === "copilot";
        const adapterIds = new Set(yield* providerAdapters.list());
        const preferredIds = new Set(
          [
            effective.defaultModelSelection?.instanceId,
            effective.fallbackModelSelection?.instanceId,
          ].filter((instanceId) => instanceId !== undefined),
        );
        const candidates = [
          ...Array.from(preferredIds).flatMap((instanceId) =>
            registry.filter((item) => item.instanceId === instanceId),
          ),
          ...registry.filter((item) => !preferredIds.has(item.instanceId)),
        ];
        let provider: (typeof registry)[number] | undefined;
        for (const candidate of candidates) {
          if (
            (copilotHint
              ? candidate.driver !== "acpRegistry"
              : candidate.driver !== definition.defaults.provider) ||
            OrchestrationMcp.providerConstraints(candidate, adapterIds.has(candidate.instanceId))
              .length > 0
          ) {
            continue;
          }
          if (copilotHint) {
            const configured = settings.providerInstances[candidate.instanceId];
            if (configured?.driver !== "acpRegistry") continue;
            const decoded = yield* decodeAcpRegistrySettings(configured.config ?? {}).pipe(
              Effect.option,
            );
            if (Option.isNone(decoded) || !isCopilotAcpSettings(decoded.value)) continue;
          }
          if (
            !(yield* threads.isProviderInstanceEnabledForProject({
              projectId: input.projectId,
              instanceId: candidate.instanceId,
            }))
          ) {
            continue;
          }
          provider = candidate;
          break;
        }
        if (provider === undefined)
          return yield* error("launch", "profile provider is not configured");
        const model =
          definition.defaults.model ??
          (fallback?.instanceId === provider.instanceId ? fallback.model : undefined) ??
          (effective.fallbackModelSelection?.instanceId === provider.instanceId
            ? effective.fallbackModelSelection.model
            : undefined);
        if (model === undefined)
          return yield* error("launch", "profile provider has no default model");
        const effort = definition.defaults.reasoningEffort;
        if (provider.driver === "codex" && definition.invalidDefaults.includes("reasoningEffort"))
          return yield* error("launch", "invalid profile reasoning effort default");
        selection = yield* decodeModelSelection({
          instanceId: provider.instanceId,
          model,
          ...(effort === undefined || provider.driver !== "codex"
            ? {}
            : { options: [{ id: "reasoningEffort", value: effort }] }),
        }).pipe(
          Effect.mapError((cause) => error("launch", "invalid profile model selection", cause)),
        );
      }
      // Replays must keep working after the provider catalog or project settings change.
      if (!hasReceipt) {
        const instanceId = selection.instanceId;
        const cwd =
          input.workspaceStrategy?.type === "existing_worktree"
            ? input.workspaceStrategy.worktreePath
            : project.workspaceRoot;
        const selectedProvider = OrchestrationMcp.withWorkspaceModels(registry, cwd).find(
          (item) => item.instanceId === instanceId,
        );
        if (selectedProvider === undefined)
          return yield* error("launch", "selected provider is not configured");
        if (input.modelSelection !== undefined) {
          const adapterIds = new Set(yield* providerAdapters.list());
          if (
            OrchestrationMcp.providerConstraints(
              selectedProvider,
              adapterIds.has(selectedProvider.instanceId),
            ).length > 0 ||
            !(yield* threads.isProviderInstanceEnabledForProject({
              projectId: input.projectId,
              instanceId: selectedProvider.instanceId,
            }))
          ) {
            return yield* error("launch", "selected provider is unavailable");
          }
        }
        const optionModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
          selectedProvider,
          selection.model,
          selection.options,
        );
        if (optionModel === undefined) {
          const advertised: Effect.Effect<void, OrchestratorMcpFailure> =
            OrchestrationMcp.requireAdvertisedModel(selectedProvider, selection.model);
          yield* advertised.pipe(
            Effect.mapError((cause) => error("launch", "model is unavailable", cause)),
          );
        }
        const validated = yield* OrchestrationMcp.validateModelOptions(
          selectedProvider,
          selection.model,
          selection.options,
          optionModel,
        ).pipe(Effect.mapError((cause) => error("launch", "invalid model options", cause)));
        selection = validated === undefined ? selection : { ...selection, options: validated };
      }
      const result = yield* ThreadMessageIntake.launchThread({
        commandId: input.commandId,
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        projectId: input.projectId,
        title: input.title ?? definition.name,
        modelSelection: selection,
        runtimeMode: input.runtimeMode ?? effective.defaultRuntimeMode,
        interactionMode: input.interactionMode ?? "default",
        workspaceStrategy: yield* launches
          .resolveClientWorkspaceStrategy({
            projectId: input.projectId,
            workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
          })
          .pipe(Effect.mapError((cause) => error("launch", "invalid workspace", cause))),
        createdBy: "user",
        creationSource: input.creationSource ?? "web",
        onAccepted: (threadId, replayed) =>
          replayed
            ? Effect.fail(error("launch", "replayed empty launch has unverified original intent"))
            : repository.bindAssociation(threadId, {
                profileName: definition.name,
                origin: definition.origin,
              }),
      }).pipe(
        Effect.provide(intakeContext),
        Effect.mapError((cause) => error("launch", "native launch failed", cause)),
      );
      return { threadId: result.threadId, runId: null, invocationId: null };
    },
  );
  return NamedAgentService.of({ catalog, resolveProfile, launch });
});
export const layer = Layer.effect(NamedAgentService, make);
