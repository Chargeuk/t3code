import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  agentCatalogDisabledReason,
  createFreshAgentLaunch,
  routineCatalogDisabledReason,
  routineDiagnosticOperation,
  routineKnowledgeWarning,
} from "@t3tools/client-runtime/state/codeinfo/agents";
import {
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PositiveInt,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { RoutineItemStatus, RoutineStatus } from "@t3tools/contracts/codeinfo/agents";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useLayoutEffect, useRef, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { agentsEnvironment } from "../../state/codeinfo/agents.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

type Props = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
};

const statusLabels = {
  queued: msg("Queued"),
  running: msg("Running"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  stopped: msg("Stopped"),
  unresolved: msg("Status unknown"),
  pending: msg("Pending"),
  skipped: msg("Skipped"),
} satisfies Record<RoutineStatus | RoutineItemStatus, string>;

const outcomeLabels = {
  success: msg("Success"),
  warning: msg("Warning"),
  failure: msg("Failure"),
  skipped: msg("Skipped"),
};

export function AgentRoutines(props: Props) {
  const [open, setOpen] = useState(false);
  const m = useMessages();
  return (
    <View>
      <Button
        tone="text"
        compact
        label={open ? m(msg("Hide Routines")) : m(msg("Routine history"))}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <RoutineHistory
          key={JSON.stringify([props.environmentId, props.projectId, props.threadId])}
          {...props}
        />
      ) : null}
    </View>
  );
}

export function AgentCatalog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onStart: (profileName: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const m = useMessages();
  return (
    <View>
      <Button
        tone="text"
        compact
        label={open ? m(msg("Hide Agents")) : m(msg("Browse Agents and Routines"))}
        onPress={() => setOpen(!open)}
      />
      {open ? <CatalogContents {...props} /> : null}
    </View>
  );
}

export function AgentRoutinesScreen() {
  const params = useRoute().params as DetailRoutes["ThreadAgentRoutines"];
  const m = useMessages();
  const theme = useTheme();
  const shell = useAtomValue(
    environmentThreadShells.threadShellAtom({
      environmentId: params.environmentId,
      threadId: params.threadId,
    }),
  );
  const available =
    shell !== null && shell.projectId === params.projectId && shell.deletedAt === null;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Agents and Routines")) }} />
      <ScrollPage paddingHorizontal={20} paddingTop={8} paddingBottom={24}>
        {available ? (
          <>
            <CatalogContents
              key={JSON.stringify([params.environmentId, params.projectId, params.threadId])}
              {...params}
              disabled={false}
              busy={false}
              onStart={() => {}}
              readOnly
            />
            <RoutineHistory
              key={JSON.stringify([params.environmentId, params.projectId, params.threadId])}
              {...params}
              validateScope
            />
          </>
        ) : (
          <Text color={theme.secondary}>{m(msg("Thread not found"))}</Text>
        )}
      </ScrollPage>
    </View>
  );
}

function CatalogContents({
  environmentId,
  projectId,
  disabled,
  busy,
  onStart,
  readOnly,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onStart: (profileName: string) => void;
  readonly readOnly?: boolean;
  readonly threadId?: ThreadId;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [selection, setSelection] = useState<string | null>(null);
  const [routineSelection, setRoutineSelection] = useState<{
    agent: string;
    routine: string;
  } | null>(null);
  const [step, setStep] = useState("1");
  const [continuation, setContinuation] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [launchAttempt] = useState(() => createFreshAgentLaunch(randomUUID));
  const [continuationAttempt] = useState(() => createFreshAgentLaunch(randomUUID));
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const canLaunch = useAtomValue(agentsEnvironment.agentLaunch.permissionAtom(environmentId));
  const result = useAtomValue(
    agentsEnvironment.agentCatalog({
      environmentId,
      input: { projectId, ...(threadId === undefined ? {} : { threadId }) },
    }),
  );
  const catalog = AsyncResult.getOrElse(result, () => null);
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const continueAgent = async (profileName: string) => {
    if (
      threadId === undefined ||
      launching ||
      continuationAttempt.busy ||
      launchAttempt.busy ||
      !message.trim() ||
      !appAtomRegistry.get(agentsEnvironment.agentLaunch.permissionAtom(environmentId)) ||
      appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId)) !==
        "connected"
    )
      return;
    const shell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
    );
    const currentCatalog = appAtomRegistry.get(
      agentsEnvironment.agentCatalog({ environmentId, input: { projectId, threadId } }),
    );
    if (
      shell === null ||
      shell.projectId !== projectId ||
      shell.deletedAt !== null ||
      currentCatalog._tag !== "Success" ||
      currentCatalog.waiting ||
      !currentCatalog.value.agents.some(
        (agent) => agent.name === profileName && !agent.disabledReason,
      )
    )
      return;
    const input = {
      projectId,
      threadId,
      reuseExistingThread: true,
      profileName,
      initialMessage: { text: message, attachments: [] },
    };
    const attempt = continuationAttempt.begin(JSON.stringify([environmentId, input]));
    if (attempt === null) return;
    setLaunching(true);
    setError(null);
    const settled = await settlePromise(() =>
      runAtomCommand(
        appAtomRegistry,
        agentsEnvironment.agentLaunch,
        {
          environmentId,
          input: { ...input, creationSource: "mobile", commandId: attempt.commandId },
        },
        { reportFailure: false },
      ),
    );
    const outcome = settled._tag === "Failure" ? settled : settled.value;
    continuationAttempt.finish(outcome._tag === "Success");
    const currentShell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
    );
    if (
      !mounted.current ||
      currentShell === null ||
      currentShell.projectId !== projectId ||
      currentShell.deletedAt !== null
    )
      return;
    setLaunching(false);
    if (outcome._tag === "Failure") {
      const detail =
        errorDisplayMessage(squashAtomCommandFailure(outcome), mNow) ?? mNow(msg("Try again."));
      setError(mNow(msg`Could not start the Agent or Routine: ${{ detail }}`));
    } else {
      setContinuation(null);
      setMessage("");
    }
  };
  const startRoutine = async (profileName: string, commandName: string) => {
    if (
      threadId === undefined ||
      launchAttempt.busy ||
      continuationAttempt.busy ||
      !appAtomRegistry.get(agentsEnvironment.agentLaunch.permissionAtom(environmentId))
    )
      return;
    const shell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
    );
    if (shell === null || shell.projectId !== projectId || shell.deletedAt !== null) return;
    const number = Number(step);
    if (!/^[1-9]\d*$/.test(step) || !Number.isSafeInteger(number)) {
      setError(m(msg("Enter a valid starting step.")));
      return;
    }
    const input = {
      projectId,
      threadId,
      profileName,
      commandName,
      startStep: PositiveInt.make(number),
    };
    const attempt = launchAttempt.begin(JSON.stringify([environmentId, input]));
    if (attempt === null) return;
    setLaunching(true);
    setError(null);
    const settled = await settlePromise(() =>
      runAtomCommand(
        appAtomRegistry,
        agentsEnvironment.agentLaunch,
        { environmentId, input: { ...input, commandId: attempt.commandId } },
        { reportFailure: false },
      ),
    );
    const outcome = settled._tag === "Failure" ? settled : settled.value;
    launchAttempt.finish(outcome._tag === "Success");
    const currentShell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
    );
    if (
      !mounted.current ||
      currentShell === null ||
      currentShell.projectId !== projectId ||
      currentShell.deletedAt !== null
    )
      return;
    setLaunching(false);
    if (outcome._tag === "Failure") {
      const detail =
        errorDisplayMessage(squashAtomCommandFailure(outcome), mNow) ?? mNow(msg("Try again."));
      setError(mNow(msg`Could not start the Agent or Routine: ${{ detail }}`));
    } else setRoutineSelection(null);
  };
  return (
    <ScrollView contentInsetAdjustmentBehavior="never" layout={{ height: 200 }}>
      <ScrollViewContent layout={{ gap: 6, paddingLeft: 12, paddingRight: 12, paddingBottom: 8 }}>
        {result._tag === "Failure" ? (
          <Text color={theme.danger}>{m(msg("Could not load Agents and Routines."))}</Text>
        ) : null}
        {catalog === null && result._tag !== "Failure" ? (
          <Text color={theme.muted}>{m(msg("Loading Agents…"))}</Text>
        ) : null}
        {catalog?.agents.length === 0 ? (
          <Text color={theme.muted}>{m(msg("No Agents available."))}</Text>
        ) : null}
        {!canLaunch &&
        !busy &&
        !launching &&
        result._tag === "Success" &&
        ((!readOnly && !disabled && catalog?.agents.some((agent) => !agent.disabledReason)) ||
          (readOnly &&
            threadId !== undefined &&
            catalog?.agents.some((agent) => !agent.disabledReason))) ? (
          <Text color={theme.secondary}>
            {m(msg("You do not have permission to launch Agents or Routines."))}
          </Text>
        ) : null}
        {catalog?.agents.map((agent) => (
          <View key={agent.name} layout={{ gap: 2 }}>
            <Text color={theme.foreground}>{agent.name}</Text>
            {agent.description ? <Text color={theme.secondary}>{agent.description}</Text> : null}
            {agent.disabledReason ? (
              <Text color={theme.danger}>
                {m(agentCatalogDisabledReason(agent.disabledReason))}
              </Text>
            ) : null}
            {!readOnly ? (
              <Button
                compact
                label={m(msg("Select Agent"))}
                disabled={disabled || busy || !canLaunch || !!agent.disabledReason}
                onPress={() => setSelection(agent.name)}
              />
            ) : null}
            {!readOnly && selection === agent.name ? (
              <Button
                compact
                label={busy ? m(msg("Starting…")) : m(msg("Start"))}
                disabled={disabled || busy || !canLaunch || !!agent.disabledReason}
                onPress={() => onStart(agent.name)}
              />
            ) : null}
            {readOnly && threadId !== undefined && !agent.disabledReason ? (
              <>
                <Button
                  compact
                  label={m(msg("Select Agent"))}
                  disabled={
                    launching ||
                    !canLaunch ||
                    !connected ||
                    result._tag !== "Success" ||
                    result.waiting
                  }
                  onPress={() => {
                    if (continuation !== agent.name) {
                      setContinuation(agent.name);
                      setMessage("");
                    }
                    setError(null);
                  }}
                />
                {continuation === agent.name ? (
                  <View layout={{ gap: 4 }}>
                    <Text color={theme.secondary}>{m(msg("Send Message"))}</Text>
                    <TextInput
                      key={agent.name}
                      defaultValue=""
                      onTextChanged={(change) => setMessage(change.text)}
                      onBeforeTextChange={(edit) => (launching ? edit.text : edit.proposedText)}
                      layout={{ minHeight: 40 }}
                    />
                    <Button
                      compact
                      label={launching ? m(msg("Starting…")) : m(msg("Continue"))}
                      disabled={
                        launching ||
                        !canLaunch ||
                        !connected ||
                        result._tag !== "Success" ||
                        result.waiting ||
                        !message.trim()
                      }
                      onPress={() => void continueAgent(agent.name)}
                    />
                  </View>
                ) : null}
              </>
            ) : null}
            {agent.routines.map((routine) => (
              <View key={routine.name} layout={{ paddingLeft: 12 }}>
                <Text color={theme.secondary}>{routine.name}</Text>
                {routine.description ? (
                  <Text color={theme.muted}>{routine.description}</Text>
                ) : null}
                {routine.disabledReason ? (
                  <Text color={theme.danger}>
                    {m(routineCatalogDisabledReason(routine.disabledReason))}
                  </Text>
                ) : null}
                {readOnly && threadId !== undefined ? (
                  <Button
                    compact
                    label={m(msg("Select Routine"))}
                    disabled={
                      launching ||
                      !canLaunch ||
                      result._tag === "Failure" ||
                      !!agent.disabledReason ||
                      !!routine.disabledReason
                    }
                    onPress={() => {
                      if (
                        routineSelection?.agent !== agent.name ||
                        routineSelection.routine !== routine.name
                      ) {
                        setRoutineSelection({ agent: agent.name, routine: routine.name });
                        setStep("1");
                      }
                      setError(null);
                    }}
                  />
                ) : null}
                {routineSelection?.agent === agent.name &&
                routineSelection.routine === routine.name ? (
                  <View layout={{ gap: 4 }}>
                    <Text color={theme.secondary}>{m(msg("Starting step"))}</Text>
                    <TextInput
                      key={JSON.stringify([agent.name, routine.name])}
                      defaultValue="1"
                      onTextChanged={(change) => setStep(change.text)}
                      onBeforeTextChange={(edit) => (launching ? edit.text : edit.proposedText)}
                      layout={{ minHeight: 40 }}
                    />
                    <Button
                      compact
                      label={launching ? m(msg("Starting…")) : m(msg("Start"))}
                      disabled={
                        launching ||
                        !canLaunch ||
                        result._tag === "Failure" ||
                        !!agent.disabledReason ||
                        !!routine.disabledReason
                      }
                      onPress={() => void startRoutine(agent.name, routine.name)}
                    />
                  </View>
                ) : null}
              </View>
            ))}
          </View>
        ))}
        {error ? <Text color={theme.danger}>{error}</Text> : null}
      </ScrollViewContent>
    </ScrollView>
  );
}

function RoutineHistory({
  environmentId,
  projectId,
  threadId,
  validateScope,
}: Props & {
  readonly validateScope?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const result = useAtomValue(
    agentsEnvironment.routineLive({ environmentId, input: { projectId, threadId } }),
  );
  const canStop = useAtomValue(agentsEnvironment.routineStop.permissionAtom(environmentId));
  const canResume = useAtomValue(agentsEnvironment.routineContinue.permissionAtom(environmentId));
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const snapshot = AsyncResult.getOrElse(result, () => null);
  const unavailable = result._tag === "Failure" || !connected;
  const [stopping, setStopping] = useState<string | null>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const resumeBusy = useRef(false);
  const activeScope = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeScope.current = JSON.stringify([environmentId, projectId, threadId]);
    return () => {
      activeScope.current = null;
    };
  }, [environmentId, projectId, threadId]);
  return (
    <ScrollView contentInsetAdjustmentBehavior="never" layout={{ height: 200 }}>
      <ScrollViewContent layout={{ gap: 8, paddingLeft: 12, paddingRight: 12, paddingBottom: 8 }}>
        {unavailable ? (
          <Text color={theme.danger}>
            {m(msg("Could not load Routine history."))}
            {snapshot && snapshot.invocations.length > 0
              ? ` ${m(msg("Showing what was read before."))}`
              : ""}
          </Text>
        ) : null}
        {snapshot === null && !unavailable ? (
          <Text color={theme.muted}>{m(msg("Loading Routines…"))}</Text>
        ) : null}
        {!unavailable && snapshot?.invocations.length === 0 ? (
          <Text color={theme.muted}>{m(msg("No Routines in this thread."))}</Text>
        ) : null}
        {snapshot?.invocations.map((invocation) => (
          <View key={invocation.invocationId} layout={{ gap: 4 }}>
            <Text color={theme.foreground}>
              {invocation.profileName} / {invocation.commandName}
            </Text>
            <Text color={theme.secondary}>
              {m(statusLabels[invocation.status])} · {invocation.invocationId}
            </Text>
            {invocation.diagnostic ? (
              <Text color={theme.secondary}>
                {m(
                  msg`Step ${{ step: invocation.diagnostic.step }}: ${{ operation: m(routineDiagnosticOperation(invocation.diagnostic.operation)) }}`,
                )}
              </Text>
            ) : null}
            {invocation.currentStep !== null ? (
              <Text color={theme.secondary}>
                {m(
                  msg`Step ${{ step: invocation.currentStep }} of ${{ total: invocation.totalSteps }}`,
                )}
              </Text>
            ) : null}
            {invocation.items.map((item) => (
              <View key={item.step}>
                <Text color={theme.secondary}>
                  {m(msg`Step ${{ step: item.step }} of ${{ total: invocation.totalSteps }}`)}:{" "}
                  {m(statusLabels[item.status])}
                  {item.outcome === null ? "" : ` · ${m(outcomeLabels[item.outcome])}`}
                </Text>
                {item.knowledgeOutcomes?.map((entry) => (
                  <Text key={JSON.stringify([entry.sourceId, entry.runId])} color={theme.secondary}>
                    {entry.sourceId} · {m(outcomeLabels[entry.outcome])}
                  </Text>
                ))}
                {Array.from(
                  new Set(
                    item.knowledgeWarnings?.map((warning) => m(routineKnowledgeWarning(warning))),
                  ),
                ).map((warning) => (
                  <Text key={warning} color={theme.secondary}>
                    {warning}
                  </Text>
                ))}
              </View>
            ))}
            {!unavailable && invocation.status === "running" && canResume ? (
              <Button
                compact
                tone="text"
                label={m(msg("Resume"))}
                disabled={resuming !== null}
                onPress={() => {
                  if (
                    resumeBusy.current ||
                    !appAtomRegistry.get(
                      agentsEnvironment.routineContinue.permissionAtom(environmentId),
                    )
                  )
                    return;
                  if (validateScope) {
                    const shell = appAtomRegistry.get(
                      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
                    );
                    if (shell === null || shell.projectId !== projectId || shell.deletedAt !== null)
                      return;
                  }
                  resumeBusy.current = true;
                  setResuming(invocation.invocationId);
                  void settlePromise(() =>
                    runAtomCommand(
                      appAtomRegistry,
                      agentsEnvironment.routineContinue,
                      {
                        environmentId,
                        input: { projectId, threadId, invocationId: invocation.invocationId },
                      },
                      { reportFailure: false },
                    ),
                  ).then((settled) => {
                    if (
                      activeScope.current !== JSON.stringify([environmentId, projectId, threadId])
                    )
                      return;
                    resumeBusy.current = false;
                    setResuming(null);
                    const outcome = settled._tag === "Failure" ? settled : settled.value;
                    if (outcome._tag === "Failure")
                      alert(mNow(msg("Could not resume Routine.")), mNow(msg("Try again.")));
                  });
                }}
              />
            ) : null}
            {!unavailable &&
            (invocation.status === "queued" || invocation.status === "running") &&
            canStop ? (
              <Button
                compact
                tone="text"
                label={m(msg("Stop Routine"))}
                disabled={stopping !== null}
                onPress={() => {
                  if (stopping !== null) return;
                  if (validateScope) {
                    const shell = appAtomRegistry.get(
                      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
                    );
                    if (shell === null || shell.projectId !== projectId || shell.deletedAt !== null)
                      return;
                  }
                  setStopping(invocation.invocationId);
                  void runAtomCommand(
                    appAtomRegistry,
                    agentsEnvironment.routineStop,
                    {
                      environmentId,
                      input: { projectId, threadId, invocationId: invocation.invocationId },
                    },
                    { reportFailure: false },
                  ).then((outcome) => {
                    setStopping(null);
                    if (outcome._tag === "Failure")
                      alert(
                        mNow(msg("Could not stop Routine")),
                        errorDisplayMessage(squashAtomCommandFailure(outcome), mNow) ??
                          mNow(msg("Try again.")),
                      );
                    else if (!outcome.value.applied)
                      alert(
                        mNow(msg("Could not stop Routine")),
                        mNow(msg("This Routine is no longer running.")),
                      );
                  });
                }}
              />
            ) : null}
          </View>
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
