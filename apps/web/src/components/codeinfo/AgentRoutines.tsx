import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  agentCatalogDisabledReason,
  routineCatalogDisabledReason,
  routineDiagnosticOperation,
  routineKnowledgeWarning,
} from "@t3tools/client-runtime/state/codeinfo/agents";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RoutineProgress } from "@t3tools/contracts/codeinfo/agents";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { agentsEnvironment } from "../../state/codeinfo/agents";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export function AgentRoutines(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | null;
  readonly routeThreadId: ThreadId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly modelSelection: ModelSelection | null;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [continuationMessage, setContinuationMessage] = useState("");
  const [startStep, setStartStep] = useState("1");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [resuming, setResuming] = useState(false);
  const resumeBusy = useRef(false);
  const launchAttempt = useRef<{ key: string; commandId: CommandId } | null>(null);
  const continuationAttempt = useRef<{ key: string; commandId: CommandId } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore asynchronous results after this panel's scope unmounts.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listen for palette requests targeting this chat.
  useEffect(() => {
    const onOpen = (event: Event) => {
      const target = (
        event as CustomEvent<{
          environmentId: EnvironmentId;
          projectId: ProjectId;
          threadId: ThreadId;
        }>
      ).detail;
      if (
        target?.environmentId === props.environmentId &&
        target.projectId === props.projectId &&
        target.threadId === props.routeThreadId
      )
        setOpen(true);
    };
    window.addEventListener("t3code:open-agent-routines", onOpen);
    return () => window.removeEventListener("t3code:open-agent-routines", onOpen);
  }, [props.environmentId, props.projectId, props.routeThreadId]);
  const catalog = useEnvironmentQuery(
    open
      ? agentsEnvironment.agentCatalog({
          environmentId: props.environmentId,
          input: { projectId: props.projectId },
        })
      : null,
  );
  const threadCatalog = useEnvironmentQuery(
    open && props.threadId !== null
      ? agentsEnvironment.agentCatalog({
          environmentId: props.environmentId,
          input: { projectId: props.projectId, threadId: props.threadId },
        })
      : null,
  );
  const routinesCatalog = props.threadId === null ? catalog : threadCatalog;
  const live = useEnvironmentQuery(
    props.threadId === null
      ? null
      : agentsEnvironment.routineLive({
          environmentId: props.environmentId,
          input: { projectId: props.projectId, threadId: props.threadId },
        }),
  );
  const canLaunch = useAtomValue(agentsEnvironment.agentLaunch.permissionAtom(props.environmentId));
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(props.environmentId)) === "connected";
  const canStop = useAtomValue(agentsEnvironment.routineStop.permissionAtom(props.environmentId));
  const canResume = useAtomValue(
    agentsEnvironment.routineContinue.permissionAtom(props.environmentId),
  );
  const launch = useAtomCommand(agentsEnvironment.agentLaunch, { reportFailure: false });
  const stop = useAtomCommand(agentsEnvironment.routineStop, { reportFailure: false });
  const resume = useAtomCommand(agentsEnvironment.routineContinue, { reportFailure: false });
  const statusLabel = (
    status:
      | RoutineProgress["status"]
      | RoutineProgress["items"][number]["status"]
      | NonNullable<RoutineProgress["items"][number]["outcome"]>,
  ) => {
    switch (status) {
      case "queued":
        return gt`Queued`;
      case "pending":
        return gt`Pending`;
      case "running":
        return gt`Running`;
      case "completed":
        return gt`Completed`;
      case "failed":
        return gt`Failed`;
      case "stopped":
        return gt`Stopped`;
      case "unresolved":
        return gt`Status unknown`;
      case "skipped":
        return gt`Skipped`;
      case "success":
        return gt`Success`;
      case "warning":
        return gt`Warning`;
      case "failure":
        return gt`Failure`;
    }
  };
  const step = Number(startStep);
  const validStep = Number.isSafeInteger(step) && step > 0;

  async function launchAgent(profileName: string, commandName?: string) {
    const selectedCatalog = commandName === undefined ? catalog : routinesCatalog;
    const selectedAgent = selectedCatalog.data?.agents.find((agent) => agent.name === profileName);
    const selectedRoutine = selectedAgent?.routines.find((routine) => routine.name === commandName);
    if (
      busyRef.current ||
      !canLaunch ||
      !selectedCatalog.isSuccess ||
      !selectedAgent ||
      !!selectedAgent.disabledReason ||
      (commandName !== undefined &&
        (!validStep ||
          props.threadId === null ||
          !selectedRoutine ||
          !!selectedRoutine.disabledReason))
    )
      return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const input = {
      projectId: props.projectId,
      profileName,
      ...(props.modelSelection === null ? {} : { modelSelection: props.modelSelection }),
      ...(commandName !== undefined && props.threadId !== null
        ? { commandName, startStep: step, threadId: props.threadId }
        : {}),
      ...(commandName === undefined && message.trim()
        ? { initialMessage: { text: message, attachments: [] } }
        : {}),
    };
    const key = JSON.stringify([props.environmentId, props.routeThreadId, input]);
    const attempt =
      launchAttempt.current?.key === key
        ? launchAttempt.current
        : { key, commandId: CommandId.make(randomUUID()) };
    launchAttempt.current = attempt;
    const result = await launch({
      environmentId: props.environmentId,
      input: { ...input, commandId: attempt.commandId },
    });
    if (!mounted.current) return;
    busyRef.current = false;
    setBusy(false);
    if (props.currentRouteThreadKeyRef.current !== props.routeThreadKey) return;
    if (result._tag === "Success") {
      launchAttempt.current = null;
      props.onOpenThread(result.value.threadId, props.environmentId);
    } else {
      const reason =
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`The request failed.`;
      setError(
        commandName === undefined
          ? gt`Could not launch Agent ${{ profileName }}: ${{ reason }}`
          : gt`Could not start Routine ${{ commandName }} for ${{ profileName }}: ${{ reason }}`,
      );
    }
  }

  async function continueAgent(profileName: string) {
    if (
      busyRef.current ||
      props.threadId === null ||
      props.currentRouteThreadKeyRef.current !== props.routeThreadKey ||
      !appAtomRegistry.get(agentsEnvironment.agentLaunch.permissionAtom(props.environmentId)) ||
      appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(props.environmentId)) !==
        "connected" ||
      !continuationMessage.trim()
    )
      return;
    const currentCatalog = appAtomRegistry.get(
      agentsEnvironment.agentCatalog({
        environmentId: props.environmentId,
        input: { projectId: props.projectId, threadId: props.threadId },
      }),
    );
    if (
      currentCatalog._tag !== "Success" ||
      currentCatalog.waiting ||
      !currentCatalog.value.agents.some(
        (agent) => agent.name === profileName && !agent.disabledReason,
      )
    )
      return;
    const input = {
      projectId: props.projectId,
      threadId: props.threadId,
      reuseExistingThread: true,
      profileName,
      initialMessage: { text: continuationMessage, attachments: [] },
      ...(props.modelSelection === null ? {} : { modelSelection: props.modelSelection }),
    };
    const key = JSON.stringify([props.environmentId, input]);
    const attempt =
      continuationAttempt.current?.key === key
        ? continuationAttempt.current
        : { key, commandId: CommandId.make(randomUUID()) };
    continuationAttempt.current = attempt;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const result = await launch({
      environmentId: props.environmentId,
      input: { ...input, commandId: attempt.commandId },
    });
    if (!mounted.current) return;
    busyRef.current = false;
    setBusy(false);
    if (props.currentRouteThreadKeyRef.current !== props.routeThreadKey) return;
    if (result._tag === "Success") {
      continuationAttempt.current = null;
      setContinuationMessage("");
    } else {
      const reason =
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`The request failed.`;
      setError(gt`Could not launch Agent ${{ profileName }}: ${{ reason }}`);
    }
  }

  async function resumeRoutine(invocation: RoutineProgress) {
    if (
      busyRef.current ||
      resumeBusy.current ||
      !canResume ||
      props.threadId === null ||
      props.currentRouteThreadKeyRef.current !== props.routeThreadKey
    )
      return;
    resumeBusy.current = true;
    setResuming(true);
    setError(null);
    const result = await resume({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        threadId: props.threadId,
        invocationId: invocation.invocationId,
      },
    });
    if (!mounted.current) return;
    resumeBusy.current = false;
    setResuming(false);
    if (props.currentRouteThreadKeyRef.current !== props.routeThreadKey) return;
    if (result._tag !== "Success") setError(gt`Could not resume Routine.`);
  }

  async function stopRoutine(invocation: RoutineProgress) {
    if (busyRef.current || !canStop || props.threadId === null) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const result = await stop({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        threadId: props.threadId,
        invocationId: invocation.invocationId,
      },
    });
    if (!mounted.current) return;
    busyRef.current = false;
    setBusy(false);
    if (props.currentRouteThreadKeyRef.current !== props.routeThreadKey) return;
    if (result._tag !== "Success") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not stop Routine.`,
      );
    } else if (!result.value.applied) {
      setError(gt`The Routine was already stopped or finished.`);
    }
  }

  return (
    <div className="shrink-0 border-b px-3 py-1">
      <Button size="xs" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        <T>Agents and Routines</T>
      </Button>
      {open ? (
        <div className="max-h-80 overflow-y-auto py-2 text-sm">
          {catalog.error ? (
            <p role="alert">
              {catalog.error}{" "}
              <Button size="xs" variant="outline" onClick={catalog.refresh}>
                <T>Retry</T>
              </Button>
            </p>
          ) : null}
          {catalog.isPending && catalog.data === null ? (
            <p>
              <T>Loading Agents…</T>
            </p>
          ) : null}
          {catalog.data?.agents.length === 0 ? (
            <p>
              <T>No Agents found.</T>
            </p>
          ) : null}
          <label className="block">
            <T>Launch Agent</T> · <T>Initial message (optional)</T>
            <Textarea value={message} onChange={(event) => setMessage(event.currentTarget.value)} />
          </label>
          <label className="block">
            <T>Routine start step</T>
            <Input
              type="number"
              min={1}
              value={startStep}
              onChange={(event) => setStartStep(event.currentTarget.value)}
            />
          </label>
          {!validStep ? (
            <p role="alert">
              <T>Enter a positive whole step number.</T>
            </p>
          ) : null}
          {!canLaunch ? (
            <p>
              <T>You do not have permission to launch Agents or Routines.</T>
            </p>
          ) : null}
          <h3>
            <T>Launch Agent</T>
          </h3>
          {catalog.data?.agents.map((agent) => (
            <div key={agent.name} className="border-t py-2">
              <div className="flex items-center gap-2">
                <strong>{agent.name}</strong>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !canLaunch || !catalog.isSuccess || !!agent.disabledReason}
                  onClick={() => void launchAgent(agent.name)}
                >
                  <T>Launch Agent</T>
                </Button>
              </div>
              {agent.description ? <p>{agent.description}</p> : null}
              {agent.disabledReason ? (
                <p>{messages(agentCatalogDisabledReason(agent.disabledReason))}</p>
              ) : null}
            </div>
          ))}
          {props.threadId !== null && threadCatalog.error ? (
            <p role="alert">
              {threadCatalog.error}{" "}
              <Button size="xs" variant="outline" onClick={threadCatalog.refresh}>
                <T>Retry</T>
              </Button>
            </p>
          ) : null}
          {props.threadId !== null && threadCatalog.isPending && threadCatalog.data === null ? (
            <p>
              <T>Loading Agents…</T>
            </p>
          ) : null}
          {threadCatalog.data?.agents
            .filter((agent) => !agent.disabledReason)
            .map((agent) => (
              <div key={agent.name} className="border-t py-2">
                <strong>{agent.name}</strong>
                <label className="block">
                  {gt`Continue`}
                  <Textarea
                    value={continuationMessage}
                    onChange={(event) => setContinuationMessage(event.currentTarget.value)}
                    disabled={busy}
                  />
                </label>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={
                    busy ||
                    !canLaunch ||
                    !connected ||
                    !threadCatalog.isSuccess ||
                    threadCatalog.isPending ||
                    !continuationMessage.trim()
                  }
                  onClick={() => void continueAgent(agent.name)}
                >
                  {gt`Continue`}
                </Button>
              </div>
            ))}
          <h3>
            <T>Start Routine</T>
          </h3>
          {routinesCatalog.data?.agents.map((agent) => (
            <div key={agent.name} className="border-t py-2">
              <strong>{agent.name}</strong>
              {agent.description ? <p>{agent.description}</p> : null}
              {agent.disabledReason ? (
                <p>{messages(agentCatalogDisabledReason(agent.disabledReason))}</p>
              ) : null}
              {agent.routines.map((routine) => (
                <div key={routine.name} className="ml-3 py-1">
                  <div className="flex items-center gap-2">
                    <span>{routine.name}</span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={
                        busy ||
                        !canLaunch ||
                        !validStep ||
                        !routinesCatalog.isSuccess ||
                        props.threadId === null ||
                        !!agent.disabledReason ||
                        !!routine.disabledReason
                      }
                      onClick={() => void launchAgent(agent.name, routine.name)}
                    >
                      <T>Start Routine</T>
                    </Button>
                  </div>
                  {routine.description ? <p>{routine.description}</p> : null}
                  {routine.disabledReason ? (
                    <p>{messages(routineCatalogDisabledReason(routine.disabledReason))}</p>
                  ) : null}
                </div>
              ))}
            </div>
          ))}
          {live.error ? <p role="alert">{live.error}</p> : null}
          {live.data && live.data.invocations.length > 0 ? (
            <h3>
              <T>Routine history</T>
            </h3>
          ) : null}
          {live.data?.invocations.map((invocation) => (
            <div key={invocation.invocationId} className="border-t py-2">
              <strong>
                {invocation.profileName} / {invocation.commandName}
              </strong>{" "}
              · {statusLabel(invocation.status)}
              {invocation.currentStep !== null ? (
                <p>{gt`Step ${{ step: invocation.currentStep }} of ${{ total: invocation.totalSteps }}`}</p>
              ) : null}
              {invocation.diagnostic ? (
                <p>
                  {gt`Step ${{ step: invocation.diagnostic.step }}: ${{ operation: messages(routineDiagnosticOperation(invocation.diagnostic.operation)) }}`}
                </p>
              ) : null}
              {invocation.status === "running" ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || resuming || !canResume}
                  onClick={() => void resumeRoutine(invocation)}
                >
                  <T>Resume</T>
                </Button>
              ) : null}
              {invocation.status === "queued" || invocation.status === "running" ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !canStop}
                  onClick={() => void stopRoutine(invocation)}
                >
                  <T>Stop Routine</T>
                </Button>
              ) : null}
              {!canStop && (invocation.status === "queued" || invocation.status === "running") ? (
                <p>
                  <T>You do not have permission to stop this Routine.</T>
                </p>
              ) : null}
              <ul>
                {invocation.items.map((item) => (
                  <li key={item.step}>
                    {item.step} / {invocation.totalSteps}: {statusLabel(item.status)}
                    {item.outcome ? ` · ${statusLabel(item.outcome)}` : null}
                    {item.runId ? ` · ${item.runId}` : null}
                    {item.resultRunId && item.resultRunId !== item.runId
                      ? ` · ${item.resultRunId}`
                      : null}
                    {item.knowledgeOutcomes?.length ? (
                      <ul>
                        {item.knowledgeOutcomes.map((result) => (
                          <li key={JSON.stringify([result.sourceId, result.runId])}>
                            {result.sourceId} · {result.runId} · {statusLabel(result.outcome)}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {item.knowledgeWarnings?.length ? (
                      <ul>
                        {Array.from(
                          new Set(
                            item.knowledgeWarnings.map((warning) =>
                              messages(routineKnowledgeWarning(warning)),
                            ),
                          ),
                        ).map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {busy ? (
            <p role="status">
              <T>Working…</T>
            </p>
          ) : null}
          {error ? <p role="alert">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
