import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { KnowledgeEmbeddingModelsResult } from "@t3tools/contracts/knowledge";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { environmentCatalog } from "../../connection/catalog";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { installFakeDriver, setFakeScopes } from "../../../test/fakeDriver";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  setFakeSettings,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { KnowledgeSettings } from "./KnowledgeSettings";

const laptopId = ENVIRONMENT_ID;
const remoteId = EnvironmentId.make("environment-render-other");

async function setup() {
  await using stack = new AsyncDisposableStack();
  stack.use(installFakeDriver());
  const initial = {
    ...DEFAULT_SERVER_SETTINGS,
    knowledge: { ...DEFAULT_SERVER_SETTINGS.knowledge, openaiApiKey: "••••••" },
  } satisfies ServerSettings;
  stack.use(installFakeEnvironment([], { settings: { knowledge: initial.knowledge } }));
  setFakeScopes([...AuthStandardClientScopes, AuthSettingsWriteScope]);
  const settings = new Map<EnvironmentId, ServerSettings>([
    [laptopId, initial],
    [remoteId, initial],
  ]);
  setFakeSettings(remoteId, initial);
  const writes: Array<{ environmentId: EnvironmentId; patch: ServerSettingsPatch }> = [];
  const fixture = {
    settings,
    writes,
    models: {
      models: [{ provider: "lmstudio", model: "local-embedding" }],
      failures: [
        {
          provider: "openai",
          error: { code: "embedding_unavailable", message: "Check the OpenAI key.", relPath: null },
        },
      ],
    } as KnowledgeEmbeddingModelsResult,
  };
  stack.use(
    answerRpc(WS_METHODS.knowledgeEmbeddingModels, () => Effect.sync(() => fixture.models)),
  );
  stack.use(
    answerRpc(WS_METHODS.knowledgeSubscribe, () =>
      Stream.make({ sources: [], embeddingIdentity: null }).pipe(Stream.concat(Stream.never)),
    ),
  );
  stack.use(
    answerRpc(
      WS_METHODS.serverUpdateSettings,
      (input: { patch: ServerSettingsPatch }, environmentId) =>
        Effect.sync(() => {
          writes.push({ environmentId, patch: input.patch });
          const next = applyServerSettingsPatch(settings.get(environmentId)!, input.patch);
          const key = next.knowledge.openaiApiKey;
          const saved = {
            ...next,
            knowledge: {
              ...next.knowledge,
              openaiApiKey: typeof key === "string" && key.length > 0 ? "••••••" : key,
            },
          };
          settings.set(environmentId, saved);
          setFakeSettings(environmentId, saved);
          return saved;
        }),
    ),
  );
  let remoteRegistered = false;
  stack.defer(async () => {
    if (remoteRegistered) {
      await runAtomCommand(appAtomRegistry, environmentCatalog.remove, remoteId);
    }
  });
  const registerRemote = async () => {
    const connectionId = "bearer:knowledge-test-other";
    const result = await runAtomCommand(
      appAtomRegistry,
      environmentCatalog.register,
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          environmentId: remoteId,
          label: "Other",
          connectionId,
        }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId: remoteId,
          label: "Other",
          httpBaseUrl: "http://other.test",
          wsBaseUrl: "ws://other.test",
        }),
        credential: new BearerConnectionCredential({ token: "token" }),
      }),
    );
    remoteRegistered = result._tag === "Success" && result.value;
    expect(remoteRegistered).toBe(true);
  };
  const resources = stack.move();
  return {
    ...fixture,
    registerRemote,
    get models() {
      return fixture.models;
    },
    set models(value: KnowledgeEmbeddingModelsResult) {
      fixture.models = value;
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

function view(id: EnvironmentId) {
  return (
    <AppAtomRegistryProvider>
      <KnowledgeSettings environmentId={id} />
    </AppAtomRegistryProvider>
  );
}

it("keeps secrets out of drafts, isolates environment edits, and requires explicit clearing", async () => {
  await using fixture = await setup();
  await using screen = await render(view(laptopId));
  await expect.element(screen.getByRole("button", { name: "Clear API key" })).toBeEnabled();
  await fixture.registerRemote();
  const secret = screen.getByLabelText("OpenAI API key");
  await expect.element(secret).toHaveValue("");
  await expect.element(screen.getByRole("button", { name: "Clear API key" })).toBeEnabled();
  await userEvent.fill(secret, "replacement-draft");
  await userEvent.fill(screen.getByRole("textbox", { name: "Included extensions" }), "ts, md");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("textbox", { name: "Included extensions" }))
    .toHaveValue("ts, md");
  await expect.element(secret).toHaveValue("");
  await vi.waitFor(() =>
    expect(
      fixture.writes.some(
        ({ environmentId, patch }) =>
          environmentId === laptopId && patch.knowledge?.includes?.join(",") === "ts,md",
      ),
    ).toBe(true),
  );
  await userEvent.fill(secret, "unsaved-on-laptop");
  await screen.rerender(view(remoteId));
  await expect.element(screen.getByLabelText("OpenAI API key")).toHaveValue("");
  await expect
    .element(screen.getByRole("textbox", { name: "Included extensions" }))
    .toHaveValue("");
  await expect.element(screen.getByRole("button", { name: "Clear API key" })).toBeEnabled();
  await screen.getByRole("button", { name: "Clear API key" }).click();
  await vi.waitFor(() =>
    expect(fixture.writes).toContainEqual({
      environmentId: remoteId,
      patch: { knowledge: { openaiApiKey: "" } },
    }),
  );
  expect(
    fixture.writes.some(({ patch }) => patch.knowledge?.openaiApiKey === "unsaved-on-laptop"),
  ).toBe(false);
  await expect
    .element(screen.getByRole("button", { name: "Clear API key" }))
    .not.toBeInTheDocument();
  await screen.rerender(view(laptopId));
  await expect.element(screen.getByLabelText("OpenAI API key")).toHaveValue("");
  await expect.element(screen.getByRole("button", { name: "Clear API key" })).toBeEnabled();
  await expect
    .element(screen.getByRole("textbox", { name: "Included extensions" }))
    .toHaveValue("ts, md");
});

it("allows an available provider's model despite another discovery failure and retains the configured selection", async () => {
  await using fixture = await setup();
  await using screen = await render(view(laptopId));
  await expect.element(screen.getByRole("button", { name: "Clear API key" })).toBeEnabled();
  await fixture.registerRemote();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("OpenAI: Check the OpenAI key.");
  const picker = screen.getByRole("combobox", { name: "Embedding provider and model" });
  await expect.element(picker).toHaveTextContent("Choose an embedding model");
  await picker.click();
  await page.getByRole("option", { name: "LM Studio / local-embedding", exact: true }).click();
  await expect.element(picker).toHaveTextContent("LM Studio / local-embedding");
  await vi.waitFor(() =>
    expect(fixture.writes).toContainEqual({
      environmentId: laptopId,
      patch: { knowledge: { embedding: { provider: "lmstudio", model: "local-embedding" } } },
    }),
  );
  fixture.models = {
    models: [],
    failures: [
      {
        provider: "lmstudio",
        error: { code: "embedding_unavailable", message: "Reconnect LM Studio.", relPath: null },
      },
    ],
  };
  await screen.getByRole("button", { name: "Refresh embedding models" }).click();
  await expect.element(picker).toHaveTextContent("lmstudio / local-embedding (configured)");
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("LM Studio: Reconnect LM Studio.");
  await screen.rerender(view(remoteId));
  await expect
    .element(screen.getByRole("combobox", { name: "Embedding provider and model" }))
    .toHaveTextContent("Choose an embedding model");
});

it("rejects blank required endpoints and restores their defaults", async () => {
  await using fixture = await setup();
  await using screen = await render(view(laptopId));
  await expect.element(screen.getByRole("button", { name: "Clear API key" })).toBeEnabled();
  for (const [label, key, defaultValue] of [
    ["LM Studio endpoint", "lmStudioBaseUrl", DEFAULT_SERVER_SETTINGS.knowledge.lmStudioBaseUrl],
    ["Chroma URL", "chromaUrl", DEFAULT_SERVER_SETTINGS.knowledge.chromaUrl],
  ] as const) {
    const input = screen.getByRole("textbox", { name: label });
    await userEvent.fill(input, "http://example.test");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(fixture.settings.get(laptopId)!.knowledge[key]).toBe("http://example.test"),
    );
    await userEvent.fill(input, "   ");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
    await vi.waitFor(() =>
      expect(fixture.settings.get(laptopId)!.knowledge[key]).toBe("http://example.test"),
    );
    expect(
      fixture.writes.some(
        ({ patch }) => patch.knowledge?.[key] === "" || patch.knowledge?.[key] === "   ",
      ),
    ).toBe(false);
    await screen.getByRole("button", { name: `Restore default ${label}` }).click();
    await expect.element(input).toHaveValue(defaultValue);
    await expect.element(input).not.toHaveAttribute("aria-invalid", "true");
    await vi.waitFor(() =>
      expect(fixture.settings.get(laptopId)!.knowledge[key]).toBe(defaultValue),
    );
    await userEvent.fill(input, "http://example.test");
    await userEvent.keyboard("{Enter}");
    await userEvent.fill(input, "");
    await screen.getByRole("button", { name: `Restore default ${label}` }).click();
    await expect.element(input).toHaveValue(defaultValue);
    await vi.waitFor(() =>
      expect(fixture.settings.get(laptopId)!.knowledge[key]).toBe(defaultValue),
    );
  }
});
