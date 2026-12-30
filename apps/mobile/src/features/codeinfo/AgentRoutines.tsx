import { useAtomValue } from "@effect/atom-react";
import { routineKnowledgeWarning } from "@t3tools/client-runtime/state/codeinfo/agents";
import {
  CommandId,
  PositiveInt,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  AgentCatalog,
  RoutineInvocationId,
  RoutineStatus,
  RoutineItemStatus,
} from "@t3tools/contracts/codeinfo/agents";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { uuidv4 } from "../../lib/uuid";
import { agentsEnvironment } from "../../state/codeinfo/agents";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

type Selection = {
  readonly agent: AgentCatalog["agents"][number];
  readonly routine?: AgentCatalog["agents"][number]["routines"][number];
};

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
  const commandId = useRef<CommandId | null>(null);
  const catalog = useEnvironmentQuery(
    agentsEnvironment.agentCatalog({ environmentId, input: { projectId } }),
  );
  const live = useEnvironmentQuery(
    agentsEnvironment.routineLive({ environmentId, input: { projectId, threadId } }),
  );
  const canLaunch = useAtomValue(agentsEnvironment.agentLaunch.permissionAtom(environmentId));
  const canStop = useAtomValue(agentsEnvironment.routineStop.permissionAtom(environmentId));
  const launch = useAtomCommand(agentsEnvironment.agentLaunch, { reportFailure: false });
  const stop = useAtomCommand(agentsEnvironment.routineStop, { reportFailure: false });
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

  const start = async () => {
    if (!selection || busy || !canLaunch) return;
    const number = Number(step);
    if (selection.routine && (!/^[1-9]\d*$/.test(step) || !Number.isSafeInteger(number))) {
      setError(gt`Enter a valid starting step.`);
      return;
    }
    setBusy(true);
    setError(null);
    commandId.current ??= CommandId.make(uuidv4());
    const result = await launch({
      environmentId,
      input: {
        projectId,
        threadId,
        commandId: commandId.current,
        profileName: selection.agent.name,
        ...(selection.routine
          ? { commandName: selection.routine.name, startStep: PositiveInt.make(number) }
          : {}),
        ...(message.trim() ? { initialMessage: { text: message, attachments: [] } } : {}),
      },
    });
    setBusy(false);
    if (AsyncResult.isFailure(result)) {
      const detail = formatEnvironmentQueryError(result.cause, m);
      setError(gt`Could not start the Agent or Routine: ${{ detail }}`);
    } else {
      commandId.current = null;
      setSelection(null);
      setMessage("");
    }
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
          {catalog.data?.agents.map((agent) => (
            <View key={agent.name} className="gap-2 rounded-xl bg-subtle p-3">
              <Text className="font-t3-semibold">{agent.name}</Text>
              {agent.description ? <Text>{agent.description}</Text> : null}
              {agent.disabledReason ? <Text>{agent.disabledReason}</Text> : null}
              <Button
                label={gt`Select Agent`}
                disabled={busy || !canLaunch || !!agent.disabledReason}
                onPress={() => {
                  commandId.current = null;
                  setSelection({ agent });
                  setError(null);
                }}
              />
              {agent.routines.map((routine) => (
                <View key={routine.name} className="gap-1 ps-3">
                  <Text>{routine.name}</Text>
                  {routine.description ? <Text>{routine.description}</Text> : null}
                  {routine.disabledReason ? <Text>{routine.disabledReason}</Text> : null}
                  <Button
                    label={gt`Select Routine`}
                    disabled={
                      busy || !canLaunch || !!agent.disabledReason || !!routine.disabledReason
                    }
                    onPress={() => {
                      commandId.current = null;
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
                      commandId.current = null;
                      setStep(value);
                    }}
                    className="rounded-lg bg-screen p-2"
                  />
                </>
              ) : null}
              <Text>
                <T>Message (optional)</T>
              </Text>
              <TextInput
                accessibilityLabel={gt`Message (optional)`}
                multiline
                editable={!busy}
                value={message}
                onChangeText={(value) => {
                  commandId.current = null;
                  setMessage(value);
                }}
                className="rounded-lg bg-screen p-2"
              />
              <Button
                label={gt`Start`}
                loading={busy}
                disabled={!canLaunch}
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
