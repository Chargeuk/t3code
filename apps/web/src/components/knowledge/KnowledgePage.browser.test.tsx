import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { scopeRequiredError } from "@t3tools/client-runtime/rpc";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  type EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  KnowledgeRunId,
  KnowledgeSourceId,
  type KnowledgeAdmitInput,
  type KnowledgeCancelInput,
  type KnowledgeRemoveInput,
  type KnowledgeResolveInput,
  type KnowledgeRunSummary,
  type KnowledgeSnapshot,
  type KnowledgeSourceSummary,
} from "@t3tools/contracts/knowledge";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { installFakeDriver, setFakeScopes } from "../../../test/fakeDriver";
import { answerRpc, ENVIRONMENT_ID, installFakeEnvironment } from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { KnowledgePage } from "./KnowledgePage";

const laptopId = ENVIRONMENT_ID;
const remoteId = EnvironmentId.make("knowledge-remote");
const now = "2026-11-10T00:00:00.000Z";

function source(root: string, status: KnowledgeRunSummary["status"]): KnowledgeSourceSummary {
  return {
    sourceId: KnowledgeSourceId.make(root),
    root,
    createdAt: now,
    updatedAt: now,
    indexedAt: now,
    fileCount: 3,
    chunkCount: 4,
    astCoverage: null,
    latestRun: {
      runId: KnowledgeRunId.make(`run:${root}`),
      sourceId: KnowledgeSourceId.make(root),
      operation: "ingest",
      status,
      admissionOrder: 1,
      queuePosition: status === "queued" ? 1 : null,
      stage: status === "running" ? "embedding" : status === "cleanup" ? "cleanup" : null,
      currentFile: status === "running" ? "src/index.ts" : null,
      cleanupIntent: status === "cleanup" ? "cancel" : null,
      embedding: { provider: "openai", model: "text-embedding-3-small" },
      embeddingIdentity: null,
      counts: {
        discoveredFiles: 3,
        processedFiles: 1,
        addedFiles: 1,
        changedFiles: 0,
        deletedFiles: 0,
        unchangedFiles: 2,
        chunks: 4,
        embeddedChunks: 1,
      },
      error: null,
      admittedAt: now,
      startedAt: status === "queued" ? null : now,
      updatedAt: now,
      finishedAt:
        status === "completed" || status === "failed" || status === "cancelled" ? now : null,
    },
  };
}

function fixture(initial: ReadonlyArray<KnowledgeSourceSummary> = []) {
  const snapshots = new Map<EnvironmentId, KnowledgeSnapshot>([
    [laptopId, { sources: initial, embeddingIdentity: null }],
    [remoteId, { sources: [], embeddingIdentity: null }],
  ]);
  const queues = new Map<
    EnvironmentId,
    Queue.Queue<Exit.Exit<KnowledgeSnapshot, EnvironmentAuthorizationError>>
  >();
  const calls: Array<{ environmentId: EnvironmentId; method: string; input: unknown }> = [];
  const subscriptions = answerRpc(WS_METHODS.knowledgeSubscribe, (_input, environmentId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue =
          yield* Queue.unbounded<Exit.Exit<KnowledgeSnapshot, EnvironmentAuthorizationError>>();
        queues.set(environmentId, queue);
        return Stream.concat(
          Stream.succeed(snapshots.get(environmentId)!),
          Stream.fromQueue(queue).pipe(Stream.mapEffect((exit) => exit)),
        );
      }),
    ),
  );
  const resolve = answerRpc(
    WS_METHODS.knowledgeResolve,
    (input: KnowledgeResolveInput, environmentId) => {
      calls.push({ environmentId, method: "resolve", input });
      return Effect.succeed({ root: `/canonical/${environmentId}/repository`, source: null });
    },
  );
  const admit = answerRpc(
    WS_METHODS.knowledgeAdmit,
    (input: KnowledgeAdmitInput, environmentId) => {
      calls.push({ environmentId, method: "admit", input });
      const snapshot = snapshots.get(environmentId)!;
      const target = input.target;
      const admitted =
        "root" in target
          ? source(target.root, "queued")
          : snapshot.sources.find((entry) => entry.sourceId === target.sourceId)!;
      if ("root" in input.target) publish(environmentId, [...snapshot.sources, admitted]);
      return Effect.succeed({ run: admitted.latestRun! });
    },
  );
  const cancel = answerRpc(
    WS_METHODS.knowledgeCancel,
    (input: KnowledgeCancelInput, environmentId) => {
      calls.push({ environmentId, method: "cancel", input });
      return Effect.succeed({ applied: true, run: source("/active", "running").latestRun! });
    },
  );
  const remove = answerRpc(
    WS_METHODS.knowledgeRemove,
    (input: KnowledgeRemoveInput, environmentId) => {
      calls.push({ environmentId, method: "remove", input });
      return Effect.succeed({ run: source("/active", "cleanup").latestRun! });
    },
  );
  const browse = answerRpc(WS_METHODS.filesystemBrowse, () =>
    Effect.succeed({
      parentPath: "/home/remote",
      entries: [{ name: "repository", fullPath: "/home/remote/repository" }],
    }),
  );
  const models = answerRpc(WS_METHODS.knowledgeEmbeddingModels, () =>
    Effect.succeed({ models: [], failures: [] }),
  );
  function publish(id: EnvironmentId, sources: ReadonlyArray<KnowledgeSourceSummary>) {
    const snapshot = { sources, embeddingIdentity: null };
    snapshots.set(id, snapshot);
    const queue = queues.get(id);
    if (queue) Queue.offerUnsafe(queue, Exit.succeed(snapshot));
  }
  return {
    calls,
    publish,
    fail(id: EnvironmentId) {
      const queue = queues.get(id);
      if (queue)
        Queue.offerUnsafe(queue, Exit.fail(scopeRequiredError(AuthOrchestrationReadScope)));
    },
    [Symbol.dispose]() {
      models[Symbol.dispose]();
      browse[Symbol.dispose]();
      remove[Symbol.dispose]();
      cancel[Symbol.dispose]();
      admit[Symbol.dispose]();
      resolve[Symbol.dispose]();
      subscriptions[Symbol.dispose]();
    },
  };
}

const view = () => (
  <AppAtomRegistryProvider>
    <KnowledgePage />
  </AppAtomRegistryProvider>
);

it("renders persisted run changes across remount and keeps admission and cleanup acknowledgements nonterminal", async () => {
  using _driver = installFakeDriver();
  using _environment = installFakeEnvironment([]);
  const active = source("/active", "running");
  const queued = source("/waiting", "queued");
  using data = fixture([active, queued]);
  await using screen = await render(view());
  const row = screen.getByRole("region", { name: "/active", exact: true });
  const waiting = screen.getByRole("region", { name: "/waiting", exact: true });
  await expect.element(row.getByText("src/index.ts")).toBeVisible();
  await expect.element(waiting.getByRole("status")).toMatchTextContent("Queue position 1");
  await expect
    .element(waiting.getByRole("button", { name: "Cancel ingest" }))
    .not.toBeInTheDocument();
  await row.getByRole("button", { name: "Re-ingest" }).click();
  await row.getByRole("button", { name: "Cancel ingest" }).click();
  await expect.element(row.getByText("running", { exact: true })).toBeVisible();
  expect(data.calls).toContainEqual({
    environmentId: laptopId,
    method: "admit",
    input: { target: { sourceId: active.sourceId } },
  });
  expect(data.calls).toContainEqual({
    environmentId: laptopId,
    method: "cancel",
    input: { runId: active.latestRun!.runId },
  });
  await act(() => data.publish(laptopId, [source("/active", "cleanup"), queued]));
  await expect.element(row.getByRole("button", { name: "Re-ingest" })).toBeDisabled();
  await expect.element(row.getByRole("button", { name: "Cancel ingest" })).not.toBeInTheDocument();
  for (const status of ["queued", "running"] as const) {
    await act(() =>
      data.publish(laptopId, [
        { ...active, latestRun: { ...active.latestRun!, operation: "remove", status } },
        queued,
      ]),
    );
    await expect.element(row.getByRole("button", { name: "Re-ingest" })).toBeDisabled();
  }
  const failed = source("/waiting", "failed");
  const failedSource = {
    ...failed,
    latestRun: {
      ...failed.latestRun!,
      error: {
        code: "embedding_request_failed" as const,
        message: "Restore provider access and re-ingest.",
        relPath: "src/b.ts",
      },
    },
  };
  await act(() => data.publish(laptopId, [source("/active", "cancelled"), failedSource]));
  await expect
    .element(waiting.getByRole("alert"))
    .toHaveTextContent("Restore provider access and re-ingest. (src/b.ts)");
  await screen.unmount();
  await using reopened = await render(view());
  await expect
    .element(reopened.getByRole("region", { name: "/waiting" }).getByRole("alert"))
    .toMatchTextContent("Restore provider access");
  const retained = reopened.getByRole("region", { name: "/active" });
  await retained.getByRole("button", { name: "Remove indexed content" }).click();
  expect(data.calls).toContainEqual({
    environmentId: laptopId,
    method: "remove",
    input: { sourceId: active.sourceId },
  });
  await act(() =>
    data.publish(laptopId, [
      {
        ...active,
        indexedAt: null,
        fileCount: 0,
        chunkCount: 0,
        latestRun: {
          ...active.latestRun!,
          operation: "remove",
          status: "completed",
          stage: null,
          currentFile: null,
          finishedAt: now,
        },
      },
      failedSource,
    ]),
  );
  await expect.element(retained.getByText("0 indexed files · 0 chunks")).toBeVisible();
  await expect.element(retained.getByRole("button", { name: "Ingest", exact: true })).toBeEnabled();
});

it("isolates folder drafts and uses the selected environment's resolved root while another source runs", async () => {
  using _driver = installFakeDriver();
  using _environment = installFakeEnvironment([]);
  using data = fixture([source("/active", "running")]);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, remoteId);
  });
  await using screen = await render(view());
  await expect.element(screen.getByRole("region", { name: "/active" })).toBeVisible();
  const connectionId = "bearer:knowledge-remote";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId: remoteId,
        label: "Remote",
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: remoteId,
        label: "Remote",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  await userEvent.fill(
    screen.getByRole("textbox", { name: "Repository folder" }),
    "/unsaved-laptop",
  );
  await screen.getByRole("combobox", { name: "Knowledge environment" }).click();
  await page.getByRole("option", { name: "Remote", exact: true }).click();
  await expect.element(screen.getByRole("textbox", { name: "Repository folder" })).toHaveValue("");
  await screen.getByRole("button", { name: "Browse folders" }).click();
  await screen.getByRole("button", { name: "repository", exact: true }).click();
  await expect
    .element(screen.getByRole("textbox", { name: "Repository folder" }))
    .toHaveValue("/home/remote/repository/");
  await screen.getByRole("button", { name: "Add and ingest" }).click();
  await expect
    .element(
      screen
        .getByRole("region", { name: `/canonical/${remoteId}/repository` })
        .getByText("queued", { exact: true }),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Repository folder" })).toHaveValue("");
  expect(data.calls).toContainEqual({
    environmentId: remoteId,
    method: "resolve",
    input: { root: "/home/remote/repository/" },
  });
  expect(data.calls).toContainEqual({
    environmentId: remoteId,
    method: "admit",
    input: { target: { root: `/canonical/${remoteId}/repository` } },
  });
  await screen.getByRole("combobox", { name: "Knowledge environment" }).click();
  await page.getByRole("option", { name: "Render scenarios", exact: true }).click();
  await expect.element(screen.getByRole("region", { name: "/active" })).toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Repository folder" })).toHaveValue("");
  await userEvent.fill(screen.getByRole("textbox", { name: "Repository folder" }), "/another-root");
  await screen.getByRole("button", { name: "Add and ingest" }).click();
  await expect
    .element(
      screen
        .getByRole("region", { name: `/canonical/${laptopId}/repository` })
        .getByText("queued", { exact: true }),
    )
    .toBeVisible();
  expect(data.calls).toContainEqual({
    environmentId: laptopId,
    method: "resolve",
    input: { root: "/another-root" },
  });
  expect(data.calls).toContainEqual({
    environmentId: laptopId,
    method: "admit",
    input: { target: { root: `/canonical/${laptopId}/repository` } },
  });
  await expect
    .element(screen.getByRole("region", { name: "/active" }).getByText("running", { exact: true }))
    .toBeVisible();
});

it("updates action availability when the selected environment's permission is revoked", async () => {
  using _driver = installFakeDriver();
  using _environment = installFakeEnvironment([]);
  using _data = fixture([source("/active", "running"), source("/finished", "completed")]);
  await using screen = await render(view());
  await userEvent.fill(screen.getByRole("textbox", { name: "Repository folder" }), "/another");
  const add = screen.getByRole("button", { name: "Add and ingest" });
  const cancel = screen.getByRole("button", { name: "Cancel ingest" });
  const remove = screen.getByRole("button", { name: "Remove indexed content" });
  await expect.element(add).toBeEnabled();
  await expect.element(cancel).toBeEnabled();
  await expect.element(remove).toBeEnabled();
  await act(() =>
    setFakeScopes(AuthStandardClientScopes.filter((scope) => scope !== "orchestration:operate")),
  );
  await expect.element(add).toBeDisabled();
  await expect.element(cancel).toBeDisabled();
  await expect.element(remove).toBeDisabled();
  await act(() => setFakeScopes(AuthStandardClientScopes));
  await expect.element(add).toBeEnabled();
  await expect.element(cancel).toBeEnabled();
  await expect.element(remove).toBeEnabled();
});

it("hides stale source actions after a subscription failure without adding a gate to permitted admission", async () => {
  using _driver = installFakeDriver();
  using _environment = installFakeEnvironment([]);
  using data = fixture([source("/active", "running")]);
  await using screen = await render(view());
  await expect.element(screen.getByRole("region", { name: "/active" })).toBeVisible();
  await userEvent.fill(screen.getByRole("textbox", { name: "Repository folder" }), "/another");
  await act(() => data.fail(laptopId));
  const reload = screen.getByRole("button", { name: "Reload Knowledge" });
  await expect.element(reload).toBeVisible();
  expect(reload.element().parentElement?.textContent).toContain(
    "This connection requires orchestration:read.",
  );
  await expect.element(screen.getByRole("region", { name: "/active" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Add and ingest" })).toBeEnabled();
});
