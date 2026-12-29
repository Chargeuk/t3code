import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { KnowledgeRunSummary, KnowledgeSourceSummary } from "@t3tools/contracts/knowledge";
import { T, Var, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironment, useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { knowledgeEnvironment } from "../../state/knowledge";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { KnowledgeSettings } from "./KnowledgeSettings";
import { KnowledgeSourceForm } from "./KnowledgeSourceForm";

export function KnowledgePage() {
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  const environmentId =
    environments.find((entry) => entry.environmentId === selectedId)?.environmentId ??
    environments.find((entry) => entry.environmentId === primaryId)?.environmentId ??
    environments[0]?.environmentId ??
    null;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-y-auto">
      <WorkspacePageContainer>
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold">
              <T>Knowledge</T>
            </h1>
            <p className="text-sm text-muted-foreground">
              <T>Index repositories on an environment.</T>
            </p>
          </div>
          {environmentId !== null ? (
            <div className="w-64 max-w-full">
              <Select
                value={environmentId}
                onValueChange={(id) => {
                  const next = environments.find((entry) => entry.environmentId === id);
                  if (next) setSelectedId(next.environmentId);
                }}
              >
                <SelectTrigger aria-label={gt`Knowledge environment`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {environments.map((entry) => (
                    <SelectItem key={entry.environmentId} value={entry.environmentId}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </header>
        {environmentId !== null ? (
          <KnowledgeEnvironmentPage key={environmentId} environmentId={environmentId} />
        ) : (
          <p role="status">
            {isReady
              ? gt`Connect an environment to index repositories.`
              : gt`Loading environments…`}
          </p>
        )}
      </WorkspacePageContainer>
    </SidebarInset>
  );
}

function KnowledgeEnvironmentPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const query = useEnvironmentQuery(
    connected ? knowledgeEnvironment.knowledgeLive(environmentId) : null,
  );
  const snapshot = query.data;

  return (
    <>
      <KnowledgeSourceForm environmentId={environmentId} disabled={!connected} />
      {!connected ? (
        <p role="status">
          {environment?.label
            ? gt`Reconnect ${{ label: environment.label }} to view Knowledge.`
            : gt`Reconnect this environment to view Knowledge.`}
        </p>
      ) : query.error ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            {query.error}
          </p>
          <Button variant="outline" size="sm" onClick={query.refresh}>
            <T>Reload Knowledge</T>
          </Button>
        </div>
      ) : snapshot === null ? (
        <p role="status">
          <T>Loading Knowledge…</T>
        </p>
      ) : (
        <>
          {snapshot.embeddingIdentity ? (
            <p className="text-sm text-muted-foreground">
              <T>
                Indexed with <Var>{snapshot.embeddingIdentity.selection.provider}</Var> /{" "}
                <Var>{snapshot.embeddingIdentity.selection.model}</Var> ·{" "}
                <Var>{snapshot.embeddingIdentity.dimensions}</Var> dimensions. Remove indexed
                content from all sources before changing the embedding model.
              </T>
            </p>
          ) : null}
          {snapshot.sources.length === 0 ? (
            <p role="status" className="text-sm text-muted-foreground">
              <T>No Knowledge sources yet.</T>
            </p>
          ) : (
            <div className="space-y-4">
              {snapshot.sources.map((source) => (
                <KnowledgeSourceRow
                  key={source.sourceId}
                  environmentId={environmentId}
                  source={source}
                />
              ))}
            </div>
          )}
        </>
      )}
      <KnowledgeSettings environmentId={environmentId} />
    </>
  );
}

function KnowledgeSourceRow({
  environmentId,
  source,
}: {
  readonly environmentId: EnvironmentId;
  readonly source: KnowledgeSourceSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const canAdmit = useAtomValue(knowledgeEnvironment.knowledgeAdmit.permissionAtom(environmentId));
  const canCancel = useAtomValue(
    knowledgeEnvironment.knowledgeCancel.permissionAtom(environmentId),
  );
  const canRemove = useAtomValue(
    knowledgeEnvironment.knowledgeRemove.permissionAtom(environmentId),
  );
  const admit = useAtomCommand(knowledgeEnvironment.knowledgeAdmit, { reportFailure: false });
  const cancel = useAtomCommand(knowledgeEnvironment.knowledgeCancel, { reportFailure: false });
  const remove = useAtomCommand(knowledgeEnvironment.knowledgeRemove, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = source.latestRun;
  const active = run?.status === "running" && run.operation === "ingest";
  const unsettled =
    run?.status === "queued" || run?.status === "running" || run?.status === "cleanup";
  const ingestBlocked = unsettled && (run?.operation === "remove" || run?.status === "cleanup");

  const act = async (action: "admit" | "cancel" | "remove") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result =
      action === "admit"
        ? await admit({ environmentId, input: { target: { sourceId: source.sourceId } } })
        : action === "cancel" && run !== null
          ? await cancel({ environmentId, input: { runId: run.runId } })
          : await remove({ environmentId, input: { sourceId: source.sourceId } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(formatEnvironmentQueryError(result.cause, m));
    }
  };

  return (
    <section aria-label={source.root} className="space-y-3 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="break-all font-mono text-sm font-medium">{source.root}</h2>
          <p className="text-xs text-muted-foreground">
            <T>
              <Var>{source.fileCount}</Var> indexed files · <Var>{source.chunkCount}</Var> chunks
            </T>
          </p>
        </div>
        {run ? (
          <Badge variant={run.status === "failed" ? "error" : "secondary"}>{run.status}</Badge>
        ) : null}
      </div>
      {run ? (
        <KnowledgeRunProgress run={run} />
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>Not indexed.</T>
        </p>
      )}
      {source.astCoverage ? (
        <p className="text-xs text-muted-foreground">
          <T>
            AST: <Var>{source.astCoverage.supportedFileCount}</Var> supported ·{" "}
            <Var>{source.astCoverage.skippedFileCount}</Var> skipped ·{" "}
            <Var>{source.astCoverage.failedFileCount}</Var> failed
          </T>
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={busy || !canAdmit || ingestBlocked}
          onClick={() => void act("admit")}
        >
          {source.indexedAt === null ? gt`Ingest` : gt`Re-ingest`}
        </Button>
        {active ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !canCancel}
            onClick={() => void act("cancel")}
          >
            <T>Cancel ingest</T>
          </Button>
        ) : null}
        {!unsettled ? (
          <Button
            variant="destructive-outline"
            size="sm"
            disabled={busy || !canRemove}
            onClick={() => void act("remove")}
          >
            <T>Remove indexed content</T>
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function KnowledgeRunProgress({ run }: { readonly run: KnowledgeRunSummary }) {
  const gt = useGT();
  return (
    <div className="space-y-1 text-sm">
      <p role="status">
        {run.operation === "remove" ? gt`Remove indexed content` : gt`Ingest`}
        {run.status === "queued"
          ? run.queuePosition === null
            ? gt` · Queue position pending`
            : gt` · Queue position ${{ position: run.queuePosition }}`
          : ""}
        {run.stage ? ` · ${run.stage}` : ""}
      </p>
      {run.currentFile ? <p className="break-all font-mono text-xs">{run.currentFile}</p> : null}
      <p className="text-xs text-muted-foreground">
        <T>
          <Var>{run.counts.processedFiles}</Var> / <Var>{run.counts.discoveredFiles}</Var> files
          processed · <Var>{run.counts.addedFiles}</Var> added ·{" "}
          <Var>{run.counts.changedFiles}</Var> changed · <Var>{run.counts.deletedFiles}</Var>{" "}
          deleted · <Var>{run.counts.unchangedFiles}</Var> unchanged ·{" "}
          <Var>{run.counts.embeddedChunks}</Var> / <Var>{run.counts.chunks}</Var> chunks embedded
        </T>
      </p>
      <p className="text-xs text-muted-foreground">
        <T>
          Updated{" "}
          <time dateTime={run.updatedAt}>
            <Var>{run.updatedAt}</Var>
          </time>
        </T>
      </p>
      {run.error ? (
        <p role="alert" className="text-sm text-destructive">
          {run.error.message}
          {run.error.relPath ? ` (${run.error.relPath})` : ""}
        </p>
      ) : null}
    </div>
  );
}
