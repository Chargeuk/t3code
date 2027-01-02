import { useAtomValue } from "@effect/atom-react";
import {
  agentCatalogDisabledReason,
  routineCatalogDisabledReason,
  routineDiagnosticOperation,
  routineKnowledgeWarning,
} from "@t3tools/client-runtime/state/codeinfo/agents";
import {
  CommandId,
  PositiveInt,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  AgentCatalog as AgentCatalogData,
  RoutineInvocationId,
  RoutineStatus,
  RoutineItemStatus,
} from "@t3tools/contracts/codeinfo/agents";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { uuidv4 } from "../../lib/uuid";
import { agentsEnvironment } from "../../state/codeinfo/agents";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

type Selection = {
  readonly agent: AgentCatalogData["agents"][number];
  readonly routine?: AgentCatalogData["agents"][number]["routines"][number];
};

export function AgentCatalog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onStart: (profileName: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const canLaunch = useAtomValue(agentsEnvironment.agentLaunch.permissionAtom(props.environmentId));
  const catalog = useEnvironmentQuery(
    agentsEnvironment.agentCatalog({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  return (
    <View>
      <Button
        label={open ? gt`Hide Agents` : gt`Browse Agents and Routines`}
        size="compact"
        tone="text"
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <ScrollView style={{ maxHeight: 200 }} keyboardShouldPersistTaps="handled">
          {catalog.error ? <Text>{catalog.error}</Text> : null}
          {catalog.data === null && !catalog.error ? <Text>{gt`Loading Agents…`}</Text> : null}
          {catalog.data?.agents.length === 0 ? <Text>{gt`No Agents available.`}</Text> : null}
          {!canLaunch &&
          !props.disabled &&
          !props.busy &&
          catalog.isSuccess &&
          !catalog.error &&
          catalog.data?.agents.some((agent) => !agent.disabledReason) ? (
            <Text>
              <T>You do not have permission to launch Agents or Routines.</T>
            </Text>
          ) : null}
          {catalog.data?.agents.map((agent) => (
            <View key={agent.name} className="gap-1 p-2">
              <Text className="font-t3-semibold">{agent.name}</Text>
              {agent.description ? <Text>{agent.description}</Text> : null}
              {agent.disabledReason ? (
                <Text>{m(agentCatalogDisabledReason(agent.disabledReason))}</Text>
              ) : null}
              <Button
                label={gt`Select Agent`}
                size="compact"
                disabled={
                  props.disabled ||
                  props.busy ||
                  !canLaunch ||
                  !catalog.isSuccess ||
                  !!catalog.error ||
                  !!agent.disabledReason
                }
                onPress={() => setSelection(agent.name)}
              />
              {selection === agent.name ? (
                <Button
                  label={props.busy ? gt`Starting…` : gt`Start`}
                  size="compact"
                  disabled={
                    props.disabled ||
                    props.busy ||
                    !canLaunch ||
                    !catalog.isSuccess ||
                    !!catalog.error ||
                    !!agent.disabledReason
                  }
                  onPress={() => props.onStart(agent.name)}
                />
              ) : null}
              {agent.routines.map((routine) => (
                <View key={routine.name} className="ps-3">
                  <Text>{routine.name}</Text>
                  {routine.description ? <Text>{routine.description}</Text> : null}
                  {routine.disabledReason ? (
                    <Text>{m(routineCatalogDisabledReason(routine.disabledReason))}</Text>
                  ) : null}
                </View>
              ))}
            </View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

export function AgentRoutines(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const [open, setOpen] = useState(false);
  const gt = useGT();
  return (
    <>
      <Button
        label={gt`Agents and Routines`}
        size="compact"
        tone="text"
        onPress={() => setOpen(true)}
      />
      {open ? <AgentRoutinesPanel {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function AgentRoutinesPanel({
  environmentId,
  projectId,
  threadId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [step, setStep] = useState("1");
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [resuming, setResuming] = useState<{ scope: string } | null>(null);
  const activeScope = useRef<string | null>(null);
  const resumeBusy = useRef<{ scope: string } | null>(null);
  const scope = JSON.stringify([environmentId, projectId, threadId]);
  // Track the mounted scope so a completed request cannot update a different panel.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize asynchronous request ownership with the mounted scope.
  useLayoutEffect(() => {
    activeScope.current = scope;
    return () => {
      activeScope.current = null;
    };
  }, [scope]);
  const attempt = useRef<{ key: string; commandId: CommandId } | null>(null);
  const catalog = useEnvironmentQuery(
    agentsEnvironment.agentCatalog({ environmentId, input: { projectId, threadId } }),
  );
  const live = useEnvironmentQuery(
    agentsEnvironment.routineLive({ environmentId, input: { projectId, threadId } }),
  );
  const canLaunch = useAtomValue(agentsEnvironment.agentLaunch.permissionAtom(environmentId));
  const canStop = useAtomValue(agentsEnvironment.routineStop.permissionAtom(environmentId));
  const canResume = useAtomValue(agentsEnvironment.routineContinue.permissionAtom(environmentId));
  const launch = useAtomCommand(agentsEnvironment.agentLaunch, { reportFailure: false });
  const stop = useAtomCommand(agentsEnvironment.routineStop, { reportFailure: false });
  const resume = useAtomCommand(agentsEnvironment.routineContinue, { reportFailure: false });
  const statuses: Record<RoutineStatus | RoutineItemStatus, string> = {
    queued: gt`Queued`,
    running: gt`Running`,
    completed: gt`Completed`,
    failed: gt`Failed`,
    stopped: gt`Stopped`,
    unresolved: gt`Status unknown`,
    pending: gt`Pending`,
    skipped: gt`Skipped`,
  };

  const outcomes = {
    success: gt`Success`,
    warning: gt`Warning`,
    failure: gt`Failure`,
    skipped: gt`Skipped`,
  };

  const selectedAgent = catalog.data?.agents.find((agent) => agent.name === selection?.agent.name);
  const selectedRoutine = selectedAgent?.routines.find(
    (routine) => routine.name === selection?.routine?.name,
  );
  const selectionAvailable =
    catalog.isSuccess &&
    selectedAgent !== undefined &&
    !selectedAgent.disabledReason &&
    (!selection?.routine || (selectedRoutine !== undefined && !selectedRoutine.disabledReason));

  const start = async () => {
    if (!selection || busy || !canLaunch || !selectionAvailable) return;
    const number = Number(step);
    if (selection.routine && (!/^[1-9]\d*$/.test(step) || !Number.isSafeInteger(number))) {
      setError(gt`Enter a valid starting step.`);
      return;
    }
    const input = {
      projectId,
      threadId,
      profileName: selection.agent.name,
      ...(selection.routine
        ? { commandName: selection.routine.name, startStep: PositiveInt.make(number) }
        : message.trim()
          ? { initialMessage: { text: message, attachments: [] } }
          : {}),
    };
    const key = JSON.stringify([environmentId, input]);
    if (attempt.current?.key !== key) {
      attempt.current = { key, commandId: CommandId.make(uuidv4()) };
    }
    setBusy(true);
    setError(null);
    const result = await launch({
      environmentId,
      input: {
        ...input,
        ...(selection.routine ? {} : { creationSource: "mobile" as const }),
        commandId: attempt.current.commandId,
      },
    });
    setBusy(false);
    if (AsyncResult.isFailure(result)) {
      const detail = formatEnvironmentQueryError(result.cause, m);
      setError(gt`Could not start the Agent or Routine: ${{ detail }}`);
    } else {
      attempt.current = null;
      setSelection(null);
      if (!selection.routine) setMessage("");
    }
  };
  const resumeRoutine = async (invocationId: RoutineInvocationId) => {
    if (busy || resumeBusy.current?.scope === scope || !canResume || activeScope.current !== scope)
      return;
    const attempt = { scope };
    resumeBusy.current = attempt;
    setResuming(attempt);
    setError(null);
    const result = await resume({ environmentId, input: { projectId, threadId, invocationId } });
    if (resumeBusy.current !== attempt) return;
    resumeBusy.current = null;
    if (activeScope.current !== null)
      setResuming((current) => (current === attempt ? null : current));
    if (activeScope.current !== scope) return;
    if (AsyncResult.isFailure(result)) setError(gt`Could not resume Routine.`);
  };
  const stopRoutine = async (invocationId: RoutineInvocationId) => {
    if (busy || !canStop) return;
    setBusy(true);
    setError(null);
    const result = await stop({ environmentId, input: { projectId, threadId, invocationId } });
    setBusy(false);
    if (AsyncResult.isFailure(result)) {
      const detail = formatEnvironmentQueryError(result.cause, m);
      setError(gt`Could not stop the Routine: ${{ detail }}`);
    } else if (!result.value.applied) setError(gt`This Routine is no longer running.`);
  };

  return (
    <Modal
      visible
      animationType="slide"
      onRequestClose={() => {
        if (!busy) onClose();
      }}
    >
      <View
        className="flex-1 bg-screen"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <View className="flex-row items-center justify-between px-4 py-2">
          <Text className="text-lg font-t3-semibold">
            <T>Agents and Routines</T>
          </Text>
          <Button label={gt`Close`} tone="text" disabled={busy} onPress={onClose} />
        </View>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ padding: 16, gap: 12 }}
        >
          {catalog.error ? <Text>{catalog.error}</Text> : null}
          {catalog.isPending ? (
            <Text>
              <T>Loading Agents…</T>
            </Text>
          ) : null}
          {!canLaunch &&
          !busy &&
          catalog.isSuccess &&
          !catalog.error &&
          catalog.data?.agents.some((agent) => !agent.disabledReason) ? (
            <Text>
              <T>You do not have permission to launch Agents or Routines.</T>
            </Text>
          ) : null}
          {catalog.data?.agents.map((agent) => (
            <View key={agent.name} className="gap-2 rounded-xl bg-subtle p-3">
              <Text className="font-t3-semibold">{agent.name}</Text>
              {agent.description ? <Text>{agent.description}</Text> : null}
              {agent.disabledReason ? (
                <Text>{m(agentCatalogDisabledReason(agent.disabledReason))}</Text>
              ) : null}
              <Button
                label={gt`Select Agent`}
                disabled={busy || !canLaunch || !!agent.disabledReason}
                onPress={() => {
                  setSelection({ agent });
                  setError(null);
                }}
              />
              {agent.routines.map((routine) => (
                <View key={routine.name} className="gap-1 ps-3">
                  <Text>{routine.name}</Text>
                  {routine.description ? <Text>{routine.description}</Text> : null}
                  {routine.disabledReason ? (
                    <Text>{m(routineCatalogDisabledReason(routine.disabledReason))}</Text>
                  ) : null}
                  <Button
                    label={gt`Select Routine`}
                    disabled={
                      busy || !canLaunch || !!agent.disabledReason || !!routine.disabledReason
                    }
                    onPress={() => {
                      setSelection({ agent, routine });
                      setStep("1");
                      setError(null);
                    }}
                  />
                </View>
              ))}
            </View>
          ))}
          {selection ? (
            <View className="gap-2 rounded-xl bg-subtle p-3">
              <Text className="font-t3-semibold">
                {selection.agent.name}
                {selection.routine ? ` / ${selection.routine.name}` : ""}
              </Text>
              {selection.routine ? (
                <>
                  <Text>
                    <T>Starting step</T>
                  </Text>
                  <TextInput
                    accessibilityLabel={gt`Starting step`}
                    keyboardType="number-pad"
                    editable={!busy}
                    value={step}
                    onChangeText={(value) => {
                      setStep(value);
                    }}
                    className="rounded-lg bg-screen p-2"
                  />
                </>
              ) : null}
              {!selection.routine ? (
                <>
                  <Text>
                    <T>Message (optional)</T>
                  </Text>
                  <TextInput
                    accessibilityLabel={gt`Message (optional)`}
                    multiline
                    editable={!busy}
                    value={message}
                    onChangeText={setMessage}
                    className="rounded-lg bg-screen p-2"
                  />
                </>
              ) : null}
              <Button
                label={gt`Start`}
                loading={busy}
                disabled={!canLaunch || !selectionAvailable}
                onPress={() => void start()}
              />
            </View>
          ) : null}
          {error ? <Text accessibilityRole="alert">{error}</Text> : null}
          <Text className="text-lg font-t3-semibold">
            <T>Routine history</T>
          </Text>
          {live.error ? <Text>{live.error}</Text> : null}
          {live.isPending ? (
            <Text>
              <T>Loading Routine history…</T>
            </Text>
          ) : null}
          {live.data?.invocations.map((run) => (
            <View key={run.invocationId} className="gap-1 rounded-xl bg-subtle p-3">
              <Text className="font-t3-semibold">
                {run.profileName} / {run.commandName}
              </Text>
              <Text>{statuses[run.status]}</Text>
              {run.diagnostic ? (
                <Text>
                  {gt`Step ${{ step: run.diagnostic.step }}: ${{ operation: m(routineDiagnosticOperation(run.diagnostic.operation)) }}`}
                </Text>
              ) : null}
              {run.currentStep !== null ? (
                <Text>{gt`Step ${{ step: run.currentStep }} of ${{ total: run.totalSteps }}`}</Text>
              ) : null}
              {run.items.map((item) => (
                <View key={item.step}>
                  <Text>
                    {gt`Step ${{ step: item.step }} of ${{ total: run.totalSteps }}`}:{" "}
                    {statuses[item.status]}
                    {item.outcome ? ` (${outcomes[item.outcome]})` : ""}
                  </Text>
                  {item.knowledgeOutcomes?.map((result) => (
                    <Text key={JSON.stringify([result.sourceId, result.runId])} className="ps-3">
                      {result.sourceId}: {outcomes[result.outcome]}
                    </Text>
                  ))}
                  {Array.from(
                    new Set(
                      item.knowledgeWarnings?.map((warning) => m(routineKnowledgeWarning(warning))),
                    ),
                  ).map((warning) => (
                    <Text key={warning} className="ps-3">
                      {warning}
                    </Text>
                  ))}
                </View>
              ))}
              {run.status === "running" ? (
                <Button
                  label={gt`Resume`}
                  disabled={!canResume || busy || resuming?.scope === scope}
                  onPress={() => void resumeRoutine(run.invocationId)}
                />
              ) : null}
              {run.status === "queued" || run.status === "running" ? (
                <Button
                  label={gt`Stop Routine`}
                  disabled={!canStop || busy}
                  onPress={() => void stopRoutine(run.invocationId)}
                />
              ) : null}
            </View>
          ))}
        </ScrollView>
      </View>
    </Modal>
  );
}
