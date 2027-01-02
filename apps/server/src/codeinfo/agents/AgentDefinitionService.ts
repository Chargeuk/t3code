// oxlint-disable effecttsgo/node-builtin-import -- Descriptor containment and nonblocking open flags are not exposed by FileSystem.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

import { McpServerName } from "@t3tools/contracts/agentTools";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { parseCodexToml } from "../../mcp/AgentMcpServers.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";

const decodeCatalogName = Schema.decodeUnknownOption(TrimmedNonEmptyString);
const decodeRoutineJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const nonempty = z.string().trim().min(1);
const routineSchema = z.strictObject({
  Description: nonempty,
  items: z
    .array(
      z.union([
        z.strictObject({
          type: z.literal("message"),
          role: z.literal("user"),
          content: z.array(nonempty).min(1),
        }),
        z.strictObject({
          type: z.literal("message"),
          role: z.literal("user"),
          markdownFile: nonempty,
        }),
        z.strictObject({ type: z.literal("reingest"), sourceId: nonempty }),
        z.strictObject({ type: z.literal("reingest"), target: z.literal("working") }),
        z.strictObject({ type: z.literal("reingest"), target: z.literal("plan_scope") }),
      ]),
    )
    .min(1),
});
export type RoutineDefinition = z.infer<typeof routineSchema>;
export type RoutineItem = RoutineDefinition["items"][number];

export type CatalogOrigin =
  | { readonly kind: "project"; readonly root: string }
  | { readonly kind: "codeinfo"; readonly root: string; readonly supportRoot: string }
  | { readonly kind: "packaged"; readonly root: string };
export interface CatalogInputs {
  readonly workspaceRoot: string;
  readonly codeinfoCatalog?: { readonly root: string; readonly supportRoot: string };
  readonly packagedSupportRoot?: string;
  readonly otherProjectRoots?: ReadonlyArray<string>;
}
export interface AgentSummary {
  readonly name: string;
  readonly origin: CatalogOrigin;
  readonly disabledReason?: string;
}
export interface RoutineSummary {
  readonly commandName: string;
  readonly description?: string;
  readonly disabledReason?: string;
}
export interface AgentDefinition {
  readonly name: string;
  readonly origin: CatalogOrigin;
  readonly description?: string;
  readonly systemPrompt?: string;
  readonly defaults: {
    readonly provider: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly reasoningSummary?: "auto" | "concise" | "detailed" | "none";
    readonly autoCompactTokenLimit?: number;
    readonly webSearch?: string | boolean;
    readonly viewImage?: boolean;
  };
  readonly invalidDefaults: ReadonlyArray<"provider" | "model" | "reasoningEffort">;
  readonly mcpServerNames: ReadonlyArray<string>;
  readonly unsupported: ReadonlyArray<string>;
}
export type PreparedRoutineMessage =
  | { readonly kind: "instruction"; readonly instruction: string }
  | { readonly kind: "skip" };

export class AgentDefinitionError extends Schema.TaggedError<AgentDefinitionError>()(
  "AgentDefinitionError",
  {
    operation: Schema.String,
    resource: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Agent catalog ${this.operation} failed for ${this.resource}: ${this.reason}.`;
  }
}

export class AgentDefinitionService extends Context.Service<
  AgentDefinitionService,
  {
    readonly list: (
      input: CatalogInputs,
    ) => Effect.Effect<ReadonlyArray<AgentSummary>, AgentDefinitionError>;
    readonly resolve: (
      input: CatalogInputs & { readonly name: string; readonly origin?: CatalogOrigin },
    ) => Effect.Effect<AgentDefinition, AgentDefinitionError>;
    readonly listRoutines: (
      input: CatalogInputs & { readonly agent: AgentDefinition },
    ) => Effect.Effect<ReadonlyArray<RoutineSummary>, AgentDefinitionError>;
    readonly loadRoutine: (
      input: CatalogInputs & { readonly agent: AgentDefinition; readonly commandName: string },
    ) => Effect.Effect<RoutineDefinition, AgentDefinitionError>;
    readonly prepareMessage: (
      input: CatalogInputs & {
        readonly agent: AgentDefinition;
        readonly item: Extract<RoutineItem, { type: "message" }>;
      },
    ) => Effect.Effect<PreparedRoutineMessage, AgentDefinitionError>;
    readonly readPlanScope: (
      workingRoot: string,
    ) => Effect.Effect<string | undefined, AgentDefinitionError>;
  }
>()("t3/codeinfo/agents/AgentDefinitionService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const failure = (operation: string, resource: string, reason: string, cause?: unknown) =>
    new AgentDefinitionError({
      operation,
      resource,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });
  const within = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const validName = (name: string) => {
    const decoded = decodeCatalogName(name);
    return (
      Option.isSome(decoded) &&
      decoded.value === name &&
      name !== "." &&
      name !== ".." &&
      !/[\\/]/.test(name)
    );
  };
  const catalogFile = (origin: CatalogOrigin, relative: string) =>
    origin.kind === "codeinfo" ? relative : `t3_agents/${relative}`;
  const origins = (input: CatalogInputs): CatalogOrigin[] => [
    { kind: "project", root: input.workspaceRoot },
    ...(input.codeinfoCatalog ? [{ kind: "codeinfo" as const, ...input.codeinfoCatalog }] : []),
    ...(input.packagedSupportRoot
      ? [{ kind: "packaged" as const, root: input.packagedSupportRoot }]
      : []),
  ];
  const sameOrigin = (a: CatalogOrigin, b: CatalogOrigin) =>
    a.kind === b.kind &&
    path.resolve(a.root) === path.resolve(b.root) &&
    (a.kind !== "codeinfo" ||
      (b.kind === "codeinfo" && path.resolve(a.supportRoot) === path.resolve(b.supportRoot)));

  // Resolve and verify the opened descriptor, not only the path checked before opening it.
  const read = Effect.fn("AgentDefinitionService.read")(function* (
    root: string,
    relativePath: string,
    operation: string,
    preserveBom = false,
    assetDirectory?: string,
    excludeProjectMarkdown = false,
  ) {
    const isLinux = (yield* HostProcess.Platform) === "linux";
    const candidate = yield* workspacePaths
      .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath })
      .pipe(Effect.mapError((cause) => failure(operation, relativePath, "invalid path", cause)));
    const directory =
      assetDirectory === undefined
        ? undefined
        : yield* workspacePaths
            .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath: assetDirectory })
            .pipe(
              Effect.mapError((cause) => failure(operation, relativePath, "invalid path", cause)),
            );
    if (directory && !within(directory.absolutePath, candidate.absolutePath))
      return yield* failure(operation, relativePath, "invalid path");
    return yield* Effect.tryPromise({
      try: async () => {
        let realRoot: string | undefined;
        let realDirectory: string | undefined;
        let realWorkflowDirectory: string | undefined;
        let realFile: string;
        try {
          realRoot = await NodeFSP.realpath(root);
          if (directory) {
            realDirectory = await NodeFSP.realpath(directory.absolutePath);
            if (!within(realRoot, realDirectory)) throw new Error("outside authorized root");
            if (excludeProjectMarkdown) {
              const workflowDirectory = path.join(realRoot, "codeinfo_markdown");
              try {
                realWorkflowDirectory = await NodeFSP.realpath(workflowDirectory);
              } catch (cause) {
                const code = (cause as NodeJS.ErrnoException).code;
                if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") throw cause;
              }
              if (
                within(workflowDirectory, realDirectory) ||
                (realWorkflowDirectory && within(realWorkflowDirectory, realDirectory))
              )
                throw new Error("outside authorized asset directory");
            }
          }
          realFile = await NodeFSP.realpath(candidate.absolutePath);
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
            if (directory && realRoot !== undefined) {
              let current = path.resolve(root);
              let resolvedDirectory: string | undefined;
              for (const part of path.relative(current, candidate.absolutePath).split(path.sep)) {
                current = path.join(current, part);
                try {
                  await NodeFSP.lstat(current);
                } catch (statCause) {
                  if ((statCause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
                  throw statCause;
                }
                const resolved = await NodeFSP.realpath(current);
                if (!within(realRoot, resolved))
                  throw new Error("outside authorized root", { cause });
                if (current === directory.absolutePath) resolvedDirectory = resolved;
                if (resolvedDirectory && !within(resolvedDirectory, resolved))
                  throw new Error("outside authorized asset directory", { cause });
              }
              throw cause;
            }
            return undefined;
          }
          throw cause;
        }
        if (!within(realRoot, realFile)) throw new Error("outside authorized root");
        if (
          excludeProjectMarkdown &&
          (within(path.join(realRoot, "codeinfo_markdown"), realFile) ||
            (realWorkflowDirectory && within(realWorkflowDirectory, realFile)))
        )
          throw new Error("outside authorized asset directory");
        if (realDirectory && !within(realDirectory, realFile))
          throw new Error("outside authorized asset directory");
        const before = isLinux ? undefined : await NodeFSP.lstat(realFile, { bigint: true });
        const handle = await NodeFSP.open(
          realFile,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0),
        );
        try {
          const stat = await handle.stat({ bigint: true });
          if (
            !stat.isFile() ||
            stat.ino === 0n ||
            (before &&
              (!before.isFile() ||
                before.ino !== stat.ino ||
                before.dev !== stat.dev ||
                (await NodeFSP.realpath(realFile)) !== realFile)) ||
            (isLinux && (await NodeFSP.realpath(`/proc/self/fd/${handle.fd}`)) !== realFile)
          )
            throw new Error("file identity changed");
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBom }).decode(
            await handle.readFile(),
          );
        } finally {
          await handle.close();
        }
      },
      catch: (cause) => failure(operation, relativePath, "unreadable or unsafe file", cause),
    });
  });

  const loadProfile = Effect.fn("AgentDefinitionService.loadProfile")(function* (
    origin: CatalogOrigin,
    name: string,
  ) {
    const root = origin.root;
    const profileDirectory = catalogFile(origin, name);
    const configText = yield* read(
      root,
      catalogFile(origin, `${name}/config.toml`),
      "read profile",
      false,
      profileDirectory,
    );
    if (configText === undefined) return undefined;
    const config = yield* Effect.try({
      try: () => parseToml(configText),
      catch: (cause) => failure("decode profile", name, "invalid TOML", cause),
    });
    for (const key of ["features", "tools"] as const) {
      const value = config[key];
      if (
        Object.hasOwn(config, key) &&
        (!Predicate.isObject(value) ||
          (Object.getPrototypeOf(value) !== Object.prototype &&
            Object.getPrototypeOf(value) !== null))
      )
        return yield* failure("decode profile", name, `invalid ${key} table`);
    }
    const description = yield* read(
      root,
      catalogFile(origin, `${name}/description.md`),
      "read description",
      false,
      profileDirectory,
    );
    const originalPrompt = yield* read(
      root,
      catalogFile(origin, `${name}/system_prompt.txt`),
      "read instructions",
      true,
      profileDirectory,
    );
    const systemPrompt =
      origin.kind === "codeinfo"
        ? originalPrompt
            ?.replace(
              "Use `code_info` first for:\n- likely file locations\n- reusable local patterns\n- current contracts\n- repository facts\n- existing proof locations",
              "Use `t3_knowledge_list` to find available sources and `t3_knowledge_retrieve` to find relevant chunks for likely file locations, reusable local patterns, current contracts, repository facts, and existing proof locations. Inspect the actual files to verify them.",
            )
            .replace(
              "Use code_info first for local repository questions, then inspect relevant source directly.",
              "Use `t3_knowledge_list` to find available sources and `t3_knowledge_retrieve` for relevant repository chunks, then inspect relevant source directly.",
            )
        : originalPrompt;
    const features = Predicate.isObject(config.features) ? config.features : {};
    const tools = Predicate.isObject(config.tools) ? config.tools : {};
    const stringValue = (value: unknown) =>
      typeof value === "string" && value.trim() ? value : undefined;
    const booleanValue = (value: unknown) => (typeof value === "boolean" ? value : undefined);
    const web =
      config.web_search ??
      config.web_search_mode ??
      config.web_search_request ??
      features.web_search_request;
    const image = features.view_image ?? tools.view_image ?? features.view_image_tool;
    const unsupported: string[] = [];
    if (
      origin.kind === "codeinfo" &&
      systemPrompt &&
      /code_info|codeinfo_agents/.test(systemPrompt)
    )
      unsupported.push("CodeInfo2-specific instructions require native adaptation");
    if (web !== undefined && typeof web !== "string" && typeof web !== "boolean")
      unsupported.push("invalid web search setting");
    if (image !== undefined && typeof image !== "boolean")
      unsupported.push("invalid image setting");
    for (const key of Object.keys(features))
      if (!["view_image", "view_image_tool", "web_search_request"].includes(key))
        unsupported.push(`profile feature: ${key}`);
    for (const key of Object.keys(tools))
      if (key !== "view_image") unsupported.push(`profile tool: ${key}`);
    const mcpServerNames: string[] = [];
    if (config.mcp_servers !== undefined) {
      if (!Predicate.isObject(config.mcp_servers)) {
        unsupported.push("Invalid MCP server declarations");
      } else {
        const extracted = new Map(parseCodexToml(configText).map((entry) => [entry.name, entry]));
        const decodeName = Schema.decodeUnknownOption(McpServerName);
        for (const [serverName, raw] of Object.entries(config.mcp_servers)) {
          const decodedName = decodeName(serverName);
          if (Option.isNone(decodedName) || decodedName.value !== serverName) {
            unsupported.push("Invalid MCP server name");
            continue;
          }
          if (
            !Predicate.isObject(raw) ||
            (raw.enabled !== undefined && typeof raw.enabled !== "boolean")
          ) {
            unsupported.push(`Invalid MCP server: ${serverName}`);
            continue;
          }
          const entry = extracted.get(serverName);
          if (raw.enabled === false) {
            unsupported.push(`Disabled profile MCP server: ${serverName}`);
          } else if (!entry || entry.unsupported || !entry.transport) {
            unsupported.push(`Unsupported MCP server: ${serverName}`);
          } else {
            mcpServerNames.push(serverName);
          }
        }
      }
    }
    const rawSummary = config.model_reasoning_summary;
    const reasoningSummary =
      rawSummary === "auto" ||
      rawSummary === "concise" ||
      rawSummary === "detailed" ||
      rawSummary === "none"
        ? rawSummary
        : undefined;
    const rawLimit = config.model_auto_compact_token_limit;
    const autoCompactTokenLimit =
      typeof rawLimit === "number" && Number.isSafeInteger(rawLimit) && rawLimit > 0
        ? rawLimit
        : undefined;
    for (const key of Object.keys(config))
      if (
        !(
          origin.kind === "codeinfo" &&
          ((key === "sandbox_mode" && config.sandbox_mode === "danger-full-access") ||
            (key === "personality" && config.personality === "pragmatic") ||
            (key === "projects" &&
              Predicate.isObject(config.projects) &&
              Object.values(config.projects).every(
                (project) =>
                  Predicate.isObject(project) &&
                  Object.keys(project).length === 1 &&
                  project.trust_level === "trusted",
              )))
        ) &&
        !(key === "model_reasoning_summary" && reasoningSummary !== undefined) &&
        !(key === "model_auto_compact_token_limit" && autoCompactTokenLimit !== undefined) &&
        ![
          "codeinfo_provider",
          "model",
          "model_reasoning_effort",
          "web_search",
          "web_search_mode",
          "web_search_request",
          "features",
          "tools",
          "mcp_servers",
        ].includes(key)
      )
        unsupported.push(`profile setting: ${key}`);
    const provider = stringValue(config.codeinfo_provider);
    const model = stringValue(config.model);
    const reasoningEffort = stringValue(config.model_reasoning_effort);
    const invalidDefaults: Array<"provider" | "model" | "reasoningEffort"> = [];
    if (Object.hasOwn(config, "codeinfo_provider") && provider === undefined)
      invalidDefaults.push("provider");
    if (Object.hasOwn(config, "model") && model === undefined) invalidDefaults.push("model");
    if (Object.hasOwn(config, "model_reasoning_effort") && reasoningEffort === undefined)
      invalidDefaults.push("reasoningEffort");
    const viewImage = booleanValue(image);
    return {
      name,
      origin,
      ...(description === undefined ? {} : { description }),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      defaults: {
        provider: provider ?? "codex",
        ...(model === undefined ? {} : { model }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(reasoningSummary === undefined ? {} : { reasoningSummary }),
        ...(autoCompactTokenLimit === undefined ? {} : { autoCompactTokenLimit }),
        ...(typeof web === "string" || typeof web === "boolean" ? { webSearch: web } : {}),
        ...(viewImage === undefined ? {} : { viewImage }),
      },
      invalidDefaults,
      mcpServerNames,
      unsupported,
    } satisfies AgentDefinition;
  });
  const catalogDirectory = Effect.fn("AgentDefinitionService.catalogDirectory")(function* (
    origin: CatalogOrigin,
    operation: string,
  ) {
    const directory =
      origin.kind === "codeinfo"
        ? path.resolve(origin.root)
        : (yield* workspacePaths
            .resolveRelativePathWithinRoot({
              workspaceRoot: origin.root,
              relativePath: "t3_agents",
            })
            .pipe(
              Effect.mapError((cause) => failure(operation, origin.kind, "invalid path", cause)),
            )).absolutePath;
    const root = yield* fs
      .realPath(origin.root)
      .pipe(
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(failure(operation, origin.kind, "unreadable catalog", cause)),
        ),
      );
    if (root === undefined) return undefined;
    const resolved = yield* fs
      .realPath(directory)
      .pipe(
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(failure(operation, origin.kind, "unreadable catalog", cause)),
        ),
      );
    if (resolved === undefined) return undefined;
    if (!within(root, resolved)) return yield* failure(operation, origin.kind, "unsafe directory");
    return resolved;
  });
  const resolve: AgentDefinitionService["Service"]["resolve"] = Effect.fn(
    "AgentDefinitionService.resolve",
  )(function* (input) {
    if (!validName(input.name))
      return yield* failure("resolve profile", input.name, "invalid name");
    const available = origins(input);
    if (input.origin && !available.some((origin) => sameOrigin(origin, input.origin!)))
      return yield* failure("resolve profile", input.name, "catalog origin unavailable");
    for (const origin of input.origin ? [input.origin] : available) {
      const directory = yield* Effect.result(catalogDirectory(origin, "resolve profile"));
      if (directory._tag === "Failure") {
        if (!input.origin && directory.failure.reason === "unsafe directory") continue;
        return yield* directory.failure;
      }
      if (directory.success === undefined) {
        if (input.origin)
          return yield* failure("resolve profile", input.name, "profile not found at origin");
        continue;
      }
      const profile = yield* loadProfile(origin, input.name);
      if (profile !== undefined) return profile;
      if (input.origin)
        return yield* failure("resolve profile", input.name, "profile not found at origin");
    }
    return yield* failure("resolve profile", input.name, "profile not found");
  });
  const list: AgentDefinitionService["Service"]["list"] = Effect.fn("AgentDefinitionService.list")(
    function* (input) {
      const summaries: AgentSummary[] = [];
      const seen = new Set<string>();
      for (const origin of origins(input)) {
        const entries = yield* Effect.gen(function* () {
          const resolved = yield* catalogDirectory(origin, "list profiles");
          if (resolved === undefined) return [];
          return yield* fs
            .readDirectoryEntries(resolved)
            .pipe(
              Effect.catch((cause) =>
                cause.reason._tag === "NotFound"
                  ? Effect.succeed([])
                  : Effect.fail(failure("list profiles", origin.kind, "unreadable catalog", cause)),
              ),
            );
        }).pipe(
          Effect.catch((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Agent catalog enumeration failed", {
                origin: origin.kind,
                cause,
              });
              return [];
            }),
          ),
        );
        for (const item of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
          const name = item.name;
          if (item.type !== "Directory" && item.type !== "SymbolicLink" && item.type !== "Unknown")
            continue;
          if (!validName(name)) {
            yield* Effect.logWarning("Ignored an invalid Agent catalog name");
            continue;
          }
          if (seen.has(name)) continue;
          const entry = yield* Effect.result(loadProfile(origin, name));
          if (entry._tag === "Success") {
            if (entry.success === undefined) continue;
            seen.add(name);
            summaries.push({
              name,
              origin,
            });
          } else {
            seen.add(name);
            summaries.push({ name, origin, disabledReason: entry.failure.reason });
          }
        }
      }
      return summaries;
    },
  );
  const routineOrigins = (
    input: CatalogInputs & { readonly agent: AgentDefinition },
  ): CatalogOrigin[] => [
    { kind: "project", root: input.workspaceRoot },
    input.agent.origin,
    ...(input.packagedSupportRoot
      ? [{ kind: "packaged" as const, root: input.packagedSupportRoot }]
      : []),
    ...(input.otherProjectRoots ?? []).map((root) => ({ kind: "project" as const, root })),
  ];
  const loadRoutine: AgentDefinitionService["Service"]["loadRoutine"] = Effect.fn(
    "AgentDefinitionService.loadRoutine",
  )(function* (input) {
    if (!validName(input.agent.name) || !validName(input.commandName))
      return yield* failure("load routine", input.commandName, "invalid name");
    for (const origin of routineOrigins(input)) {
      const text = yield* read(
        origin.root,
        catalogFile(origin, `${input.agent.name}/commands/${input.commandName}.json`),
        "read routine",
        false,
        catalogFile(origin, `${input.agent.name}/commands`),
      );
      if (text === undefined) continue;
      const json = yield* decodeRoutineJson(text).pipe(
        Effect.mapError((cause) =>
          failure("decode routine", input.commandName, "invalid routine", cause),
        ),
      );
      return yield* Effect.try({
        try: () => routineSchema.parse(json),
        catch: (cause) => failure("decode routine", input.commandName, "invalid routine", cause),
      });
    }
    return yield* failure("load routine", input.commandName, "routine not found");
  });
  const listRoutines: AgentDefinitionService["Service"]["listRoutines"] = Effect.fn(
    "AgentDefinitionService.listRoutines",
  )(function* (input) {
    if (!validName(input.agent.name))
      return yield* failure("list routines", input.agent.name, "invalid name");
    const names = new Set<string>();
    for (const origin of routineOrigins(input)) {
      const relative = catalogFile(origin, `${input.agent.name}/commands`);
      const candidate = yield* Effect.result(
        Effect.gen(function* () {
          const directory = yield* workspacePaths
            .resolveRelativePathWithinRoot({ workspaceRoot: origin.root, relativePath: relative })
            .pipe(
              Effect.mapError((cause) =>
                failure("list routines", input.agent.name, "invalid path", cause),
              ),
            );
          const root = yield* fs
            .realPath(origin.root)
            .pipe(
              Effect.catch((cause) =>
                cause.reason._tag === "NotFound"
                  ? Effect.void
                  : Effect.fail(
                      failure("list routines", input.agent.name, "unreadable catalog", cause),
                    ),
              ),
            );
          if (root === undefined) return [];
          const resolved = yield* fs
            .realPath(directory.absolutePath)
            .pipe(
              Effect.catch((cause) =>
                cause.reason._tag === "NotFound"
                  ? Effect.void
                  : Effect.fail(
                      failure("list routines", input.agent.name, "unreadable directory", cause),
                    ),
              ),
            );
          if (resolved === undefined) return [];
          if (!within(root, resolved))
            return yield* failure("list routines", input.agent.name, "unsafe directory");
          const entries = yield* fs
            .readDirectoryEntries(resolved)
            .pipe(
              Effect.catch((cause) =>
                cause.reason._tag === "NotFound"
                  ? Effect.succeed([])
                  : Effect.fail(
                      failure("list routines", input.agent.name, "unreadable directory", cause),
                    ),
              ),
            );
          return entries;
        }),
      );
      if (candidate._tag === "Failure") {
        yield* Effect.logWarning("Routine catalog enumeration failed", {
          origin: origin.kind,
          cause: candidate.failure,
        });
        continue;
      }
      const entries = candidate.success;
      for (const entry of entries) {
        if (!entry.name.endsWith(".json")) continue;
        const name = entry.name.slice(0, -5);
        if (validName(name)) names.add(name);
        else yield* Effect.logWarning("Ignored an invalid Routine catalog name");
      }
    }
    const summaries: RoutineSummary[] = [];
    for (const commandName of [...names].sort()) {
      const result = yield* Effect.result(loadRoutine({ ...input, commandName }));
      if (result._tag === "Success")
        summaries.push({
          commandName,
          description: result.success.Description,
        });
      else summaries.push({ commandName, disabledReason: result.failure.reason });
    }
    return summaries;
  });
  const prepareMessage: AgentDefinitionService["Service"]["prepareMessage"] = Effect.fn(
    "AgentDefinitionService.prepareMessage",
  )(function* (input) {
    if ("content" in input.item)
      return { kind: "instruction" as const, instruction: input.item.content.join("\n") };
    const file = input.item.markdownFile.trim();
    if (!file || /^(?:[a-zA-Z]:|[\\/])/.test(file) || file.split(/[\\/]+/).includes(".."))
      return yield* failure("prepare markdown", file, "invalid path");
    const owner =
      input.agent.origin.kind === "codeinfo"
        ? { root: input.agent.origin.supportRoot, prefix: "codeinfo_markdown", native: false }
        : {
            root: input.agent.origin.root,
            prefix:
              input.agent.origin.kind === "packaged"
                ? "codeinfo_markdown"
                : "pipelines/codeinfo_markdown",
            native: input.agent.origin.kind === "project",
          };
    const roots = [
      { root: input.workspaceRoot, prefix: "pipelines/codeinfo_markdown", native: true },
      owner,
      ...(input.packagedSupportRoot
        ? [{ root: input.packagedSupportRoot, prefix: "codeinfo_markdown", native: false }]
        : []),
      ...(input.otherProjectRoots ?? []).map((root) => ({
        root,
        prefix: "pipelines/codeinfo_markdown",
        native: true,
      })),
    ];
    for (const candidate of roots) {
      const content = yield* read(
        candidate.root,
        `${candidate.prefix}/${file.replaceAll("\\", "/")}`,
        "read markdown",
        false,
        candidate.prefix,
        candidate.native,
      );
      if (content !== undefined)
        return content.trim()
          ? { kind: "instruction" as const, instruction: content }
          : { kind: "skip" as const };
    }
    return yield* failure("prepare markdown", file, "markdown not found");
  });
  const readPlanScope = Effect.fn("AgentDefinitionService.readPlanScope")((workingRoot: string) =>
    read(workingRoot, "codeInfoStatus/flow-state/current-plan.json", "read plan scope"),
  );
  return AgentDefinitionService.of({
    list,
    resolve,
    listRoutines,
    loadRoutine,
    prepareMessage,
    readPlanScope,
  });
});

export const layer = Layer.effect(AgentDefinitionService, make);
