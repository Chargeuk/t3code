import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironment } from "../../state/environments";
import { knowledgeEnvironment } from "../../state/knowledge";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { SecretSourceInput, useSecretSources } from "../settings/SecretSourceInput";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const extensionExample = "ts, tsx, md";
const exclusionExample = "generated, *.min.js";
const reposDirectory = ".repos";

export function KnowledgeSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return <KnowledgeSettingsForm key={environmentId} environmentId={environmentId} />;
}

function KnowledgeSettingsForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const settings = useEnvironmentSettings(environmentId, (value) => value.knowledge);
  const update = useUpdateEnvironmentSettings(environmentId);
  const sources = useSecretSources(environmentId);
  const modelsQuery = useEnvironmentQuery(
    connected ? knowledgeEnvironment.knowledgeEmbeddingModels({ environmentId, input: {} }) : null,
  );
  const indexQuery = useEnvironmentQuery(
    connected ? knowledgeEnvironment.knowledgeLive(environmentId) : null,
  );
  const models =
    modelsQuery.error === null && !modelsQuery.isPending ? (modelsQuery.data?.models ?? []) : [];
  const selectedKey = settings.embedding === null ? "none" : JSON.stringify(settings.embedding);
  const selectedListed = models.some((model) => JSON.stringify(model) === selectedKey);
  const modelOptions = [
    { value: "none", label: gt`Choose an embedding model` },
    ...(settings.embedding !== null && !selectedListed
      ? [
          {
            value: selectedKey,
            label: gt`${{ provider: settings.embedding.provider }} / ${{ model: settings.embedding.model }} (configured)`,
          },
        ]
      : []),
    ...models.map((model) => ({
      value: JSON.stringify(model),
      label: `${model.provider === "openai" ? "OpenAI" : "LM Studio"} / ${model.model}`,
    })),
  ];
  const reference = isSecretReference(settings.openaiApiKey) ? settings.openaiApiKey : undefined;
  const secretConfigured =
    reference !== undefined ||
    (typeof settings.openaiApiKey === "string" && settings.openaiApiKey.length > 0);
  const identity = indexQuery.error === null ? indexQuery.data?.embeddingIdentity : null;
  const disabled = !connected || !canWrite;

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        {environment?.label != null ? (
          <T>
            These settings apply to all Knowledge sources on <Var>{environment.label}</Var>.
          </T>
        ) : (
          <T>These settings apply to all Knowledge sources on this environment.</T>
        )}
      </p>
      {!connected ? (
        <p role="status">
          <T>Reconnect this environment to change Knowledge settings.</T>
        </p>
      ) : null}
      {connected && !canWrite ? (
        <p role="status">
          <T>This connection cannot change environment settings.</T>
        </p>
      ) : null}
      <fieldset disabled={disabled} className="min-w-0 space-y-5">
        <SettingsSection title={gt`File filters`}>
          <SettingsRow
            title={
              <label htmlFor="knowledge-includes">
                <T>Included extensions</T>
              </label>
            }
            description={gt`Comma-separated extensions without dots. Leave empty to use defaults; a custom list replaces defaults.`}
            control={
              <div className="w-72 max-w-full">
                <DraftInput
                  id="knowledge-includes"
                  value={settings.includes.join(", ")}
                  placeholder={extensionExample}
                  disabled={disabled}
                  onCommit={(next) =>
                    update({
                      knowledge: {
                        includes: next
                          .split(",")
                          .map((part) => part.trim())
                          .filter(Boolean),
                      },
                    })
                  }
                />
              </div>
            }
          />
          <SettingsRow
            title={
              <label htmlFor="knowledge-excludes">
                <T>Additional exclusions</T>
              </label>
            }
            description={gt`Comma-separated path segments or suffix rules, not general globs. Defaults, including ${{ reposDirectory }}, stay excluded.`}
            control={
              <div className="w-72 max-w-full">
                <DraftInput
                  id="knowledge-excludes"
                  value={settings.excludes.join(", ")}
                  placeholder={exclusionExample}
                  disabled={disabled}
                  onCommit={(next) =>
                    update({
                      knowledge: {
                        excludes: next
                          .split(",")
                          .map((part) => part.trim())
                          .filter(Boolean),
                      },
                    })
                  }
                />
              </div>
            }
          />
        </SettingsSection>
        <SettingsSection title={gt`Embeddings`}>
          <SettingsRow
            title={
              <label htmlFor="knowledge-model">
                <T>Embedding provider and model</T>
              </label>
            }
            description={gt`One embedding model is shared by all indexed sources on this environment.`}
            control={
              <div className="w-80 max-w-full">
                <Select
                  items={modelOptions}
                  value={selectedKey}
                  disabled={disabled || modelsQuery.isPending}
                  onValueChange={(key) => {
                    if (key === "none") update({ knowledge: { embedding: null } });
                    else {
                      const embedding = models.find((model) => JSON.stringify(model) === key);
                      if (embedding) update({ knowledge: { embedding } });
                    }
                  }}
                >
                  <SelectTrigger id="knowledge-model" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {modelOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            }
          />
          <SettingsRow
            title={
              <label htmlFor="knowledge-lmstudio-url">
                <T>LM Studio endpoint</T>
              </label>
            }
            description={gt`Address of LM Studio on this environment or its network.`}
            control={
              <RequiredEndpoint
                id="knowledge-lmstudio-url"
                label={gt`LM Studio endpoint`}
                value={settings.lmStudioBaseUrl}
                defaultValue={DEFAULT_SERVER_SETTINGS.knowledge.lmStudioBaseUrl}
                disabled={disabled}
                onCommit={(next) => update({ knowledge: { lmStudioBaseUrl: next } })}
              />
            }
          />
          <SettingsRow
            title={
              <label htmlFor="knowledge-openai-url">
                <T>OpenAI endpoint</T>
              </label>
            }
            description={gt`Leave empty to use the standard OpenAI endpoint.`}
            control={
              <div className="w-80 max-w-full">
                <DraftInput
                  id="knowledge-openai-url"
                  value={settings.openaiBaseUrl}
                  disabled={disabled}
                  onCommit={(next) => update({ knowledge: { openaiBaseUrl: next.trim() } })}
                />
              </div>
            }
          />
          <SettingsRow
            title={
              <label htmlFor="knowledge-openai-key">
                <T>OpenAI API key</T>
              </label>
            }
            description={gt`Stored on this environment. Enter a replacement or clear the configured value.`}
            control={
              <div className="flex w-80 max-w-full items-start gap-2">
                <div className="min-w-0 flex-1">
                  <SecretSourceInput
                    id="knowledge-openai-key"
                    aria-label={gt`OpenAI API key`}
                    value={reference ?? ""}
                    configured={reference === undefined && secretConfigured}
                    sources={sources}
                    disabled={disabled}
                    onCommit={(next) => update({ knowledge: { openaiApiKey: next } })}
                    onSecretChange={(secret) =>
                      update({ knowledge: { openaiApiKey: secret ?? "" } })
                    }
                  />
                </div>
                {secretConfigured ? (
                  <Button
                    variant="ghost-destructive"
                    size="sm"
                    disabled={disabled}
                    onClick={() => update({ knowledge: { openaiApiKey: "" } })}
                  >
                    <T>Clear API key</T>
                  </Button>
                ) : null}
              </div>
            }
          />
        </SettingsSection>
        <SettingsSection title={gt`Vector storage`}>
          <SettingsRow
            title={
              <label htmlFor="knowledge-chroma-url">
                <T>Chroma URL</T>
              </label>
            }
            description={gt`A changed URL is saved and takes effect for Knowledge once indexed content is removed and pending runs finish.`}
            control={
              <RequiredEndpoint
                id="knowledge-chroma-url"
                label={gt`Chroma URL`}
                value={settings.chromaUrl}
                defaultValue={DEFAULT_SERVER_SETTINGS.knowledge.chromaUrl}
                disabled={disabled}
                onCommit={(next) => update({ knowledge: { chromaUrl: next } })}
              />
            }
          />
        </SettingsSection>
      </fieldset>
      {connected ? (
        <div className="space-y-2">
          <Button
            variant="outline"
            size="sm"
            disabled={modelsQuery.isPending}
            onClick={modelsQuery.refresh}
          >
            <T>Refresh embedding models</T>
          </Button>
          {modelsQuery.isPending ? (
            <p role="status" className="text-sm">
              <T>Loading embedding models…</T>
            </p>
          ) : null}
          {modelsQuery.error ? (
            <p role="alert" className="text-sm text-destructive">
              {modelsQuery.error}
            </p>
          ) : null}
          {!modelsQuery.error && modelsQuery.data
            ? modelsQuery.data.failures.map((failure) => (
                <p key={failure.provider} role="alert" className="text-sm text-destructive">
                  <T>
                    <Var>{failure.provider === "openai" ? "OpenAI" : "LM Studio"}</Var>:{" "}
                    <Var>{failure.error.message}</Var>
                  </T>
                </p>
              ))
            : null}
          <p className="text-xs text-muted-foreground">
            <T>Refresh models after saving endpoint or credential changes.</T>
          </p>
        </div>
      ) : null}
      {identity ? (
        <p className="text-sm text-muted-foreground">
          <T>
            The index uses <Var>{identity.selection.provider}</Var> /{" "}
            <Var>{identity.selection.model}</Var> (<Var>{identity.dimensions}</Var> dimensions). To
            change models, remove indexed content from every source in Knowledge, select the new
            model, then ingest again.
          </T>
        </p>
      ) : null}
      {indexQuery.error ? (
        <p role="alert" className="text-sm text-destructive">
          {indexQuery.error}
        </p>
      ) : null}
    </div>
  );
}

function RequiredEndpoint({
  id,
  label,
  value,
  defaultValue,
  disabled,
  onCommit,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly defaultValue: string;
  readonly disabled: boolean;
  readonly onCommit: (value: string) => void;
}) {
  const [invalid, setInvalid] = useState(false);
  return (
    <div className="w-80 max-w-full space-y-2">
      <DraftInput
        id={id}
        value={value}
        disabled={disabled}
        onFocusCapture={() => setInvalid(false)}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onCommit={(next) => {
          const trimmed = next.trim();
          setInvalid(trimmed.length === 0);
          if (trimmed) onCommit(trimmed);
        }}
      />
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => {
          setInvalid(false);
          onCommit(defaultValue);
        }}
      >
        <T>
          Restore default <Var>{label}</Var>
        </T>
      </Button>
      {invalid ? (
        <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
          <T>Enter an endpoint. The previous value was kept.</T>
        </p>
      ) : null}
    </div>
  );
}
