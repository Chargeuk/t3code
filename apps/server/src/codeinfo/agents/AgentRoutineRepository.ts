import {
  CommandId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Agents from "@t3tools/contracts/codeinfo/agents";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { KnowledgeRunId, KnowledgeSourceId } from "@t3tools/contracts/knowledge";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

const Origin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), root: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("packaged"), root: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("codeinfo"),
    root: Schema.String,
    supportRoot: Schema.String,
  }),
]);
const Item = Schema.Struct({
  step: Schema.Number,
  phase: Schema.Literals(["dispatching", "accepted", "admitting", "knowledge"]),
  commandId: Schema.optionalKey(CommandId),
  messageId: Schema.optionalKey(MessageId),
  runId: Schema.optionalKey(RunId),
  preparedHash: Schema.optionalKey(Schema.String),
  preparedMessage: Schema.optionalKey(Schema.String),
  waitMode: Schema.Literals(["terminal", "delegated"]),
  sourceIds: Schema.optionalKey(Schema.Array(KnowledgeSourceId)),
  sourcePosition: Schema.optionalKey(Schema.Number),
  knowledgeRunId: Schema.optionalKey(KnowledgeRunId),
  knowledgeOutcomes: Schema.optionalKey(Schema.Array(Agents.RoutineKnowledgeOutcome)),
});
const RecordSchema = Schema.Struct({
  invocationId: Agents.RoutineInvocationId,
  intentKey: Schema.String,
  projectId: ProjectId,
  profileName: Schema.String,
  origin: Origin,
  commandName: Schema.String,
  definitionFingerprint: Schema.String,
  originalWorkingRoot: Schema.optionalKey(Schema.String),
  startStep: Schema.Number,
  totalSteps: Schema.Number,
  waitMode: Schema.optionalKey(Schema.Literals(["terminal", "delegated"])),
  modelSelection: Schema.optionalKey(ModelSelection),
  threadId: Schema.NullOr(ThreadId),
  currentStep: Schema.Number,
  status: Agents.RoutineStatus,
  stopRequested: Schema.Boolean,
  version: Schema.Number,
  updatedAt: IsoDateTime,
  items: Agents.RoutineProgress.fields.items,
  error: Schema.NullOr(Schema.String),
  active: Schema.NullOr(Item),
});
export type RoutineRecord = typeof RecordSchema.Type;
type Association = { readonly profileName: string; readonly origin: typeof Origin.Type };

export class AgentRoutineRepositoryError extends Schema.TaggedError<AgentRoutineRepositoryError>()(
  "AgentRoutineRepositoryError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agent Routine storage failed during ${this.operation}.`;
  }
}

export class AgentRoutineRepository extends Context.Service<
  AgentRoutineRepository,
  {
    readonly getAssociation: (
      threadId: ThreadId,
    ) => Effect.Effect<Association | null, AgentRoutineRepositoryError>;
    readonly bindAssociation: (
      threadId: ThreadId,
      association: Association,
    ) => Effect.Effect<void, AgentRoutineRepositoryError>;
    readonly createOrGet: (
      record: RoutineRecord,
    ) => Effect.Effect<
      { readonly record: RoutineRecord; readonly created: boolean },
      AgentRoutineRepositoryError
    >;
    readonly get: (
      invocationId: Agents.RoutineInvocationId,
    ) => Effect.Effect<RoutineRecord | null, AgentRoutineRepositoryError>;
    readonly listForThread: (
      projectId: ProjectId,
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<RoutineRecord>, AgentRoutineRepositoryError>;
    readonly subscribeForThread: (
      projectId: ProjectId,
      threadId: ThreadId,
    ) => Stream.Stream<ReadonlyArray<RoutineRecord>, AgentRoutineRepositoryError>;
    readonly listRecoverable: () => Effect.Effect<
      ReadonlyArray<RoutineRecord>,
      AgentRoutineRepositoryError
    >;
    readonly replace: (
      record: RoutineRecord,
      expectedVersion: number,
    ) => Effect.Effect<boolean, AgentRoutineRepositoryError>;
    readonly requestStop: (
      invocationId: Agents.RoutineInvocationId,
      projectId: ProjectId,
      threadId: ThreadId,
    ) => Effect.Effect<boolean, AgentRoutineRepositoryError>;
  }
>()("t3/codeinfo/agents/AgentRoutineRepository") {}

const immutable = (r: RoutineRecord) =>
  JSON.stringify([
    r.invocationId,
    r.intentKey,
    r.projectId,
    r.profileName,
    r.origin.kind,
    r.origin.root,
    r.origin.kind === "codeinfo" ? r.origin.supportRoot : null,
    r.commandName,
    r.definitionFingerprint,
    r.startStep,
    r.totalSteps,
    ...(r.waitMode === undefined ? [] : [r.waitMode]),
    ...(r.originalWorkingRoot === undefined ? [] : [r.originalWorkingRoot]),
  ]);
const originJson = (o: Association["origin"]) =>
  JSON.stringify(
    o.kind === "codeinfo"
      ? { kind: o.kind, root: o.root, supportRoot: o.supportRoot }
      : { kind: o.kind, root: o.root },
  );
const RecordJson = Schema.fromJsonString(RecordSchema);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = Schema.encodeEffect(RecordJson);
const decodeRecordInput = Schema.decodeUnknownEffect(RecordSchema);
const decodeOrigin = Schema.decodeUnknownEffect(Schema.fromJsonString(Origin));
const wrap = <A, E, R>(operation: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new AgentRoutineRepositoryError({ operation, cause })));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.unbounded<{
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(changes));
  const get = Effect.fn("AgentRoutineRepository.get")(
    function* (id: Agents.RoutineInvocationId) {
      const rows = yield* sql<{
        invocation_id: string;
        intent_key: string;
        immutable_json: string;
        project_id: string;
        thread_id: string | null;
        record_json: string;
      }>`SELECT invocation_id, intent_key, immutable_json, project_id, thread_id, record_json FROM routine_invocations WHERE invocation_id = ${id}`;
      const row = rows[0];
      if (row === undefined) return null;
      const record = yield* decodeRecord(row.record_json);
      if (
        row.invocation_id !== record.invocationId ||
        row.intent_key !== record.intentKey ||
        row.project_id !== record.projectId ||
        row.thread_id !== record.threadId ||
        row.immutable_json !== immutable(record)
      ) {
        return yield* new AgentRoutineRepositoryError({
          operation: "get",
          cause: "Stored invocation identity does not match its record",
        });
      }
      return record;
    },
    (effect) => wrap("get", effect),
  );
  const getAssociation = Effect.fn("AgentRoutineRepository.getAssociation")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<{
        profile_name: string;
        origin_json: string;
      }>`SELECT profile_name, origin_json FROM agent_thread_associations WHERE thread_id = ${threadId}`;
      return rows[0]
        ? { profileName: rows[0].profile_name, origin: yield* decodeOrigin(rows[0].origin_json) }
        : null;
    },
    (effect) => wrap("getAssociation", effect),
  );
  const bindAssociation = Effect.fn("AgentRoutineRepository.bindAssociation")(
    function* (threadId: ThreadId, association: Association) {
      const origin = originJson(association.origin);
      const rows =
        yield* sql`INSERT INTO agent_thread_associations(thread_id, profile_name, origin_json) VALUES (${threadId}, ${association.profileName}, ${origin}) ON CONFLICT(thread_id) DO UPDATE SET thread_id = excluded.thread_id WHERE profile_name = excluded.profile_name AND origin_json = excluded.origin_json RETURNING thread_id`;
      if (!rows.length)
        return yield* new AgentRoutineRepositoryError({
          operation: "bindAssociation",
          cause: "Conflicting association",
        });
    },
    (effect) => wrap("bindAssociation", effect),
  );
  const createOrGet = Effect.fn("AgentRoutineRepository.createOrGet")(
    function* (record: RoutineRecord) {
      const valid = yield* decodeRecordInput(record);
      const recordJson = yield* encodeRecord(valid);
      const rows =
        yield* sql`INSERT INTO routine_invocations(invocation_id, intent_key, immutable_json, project_id, thread_id, status, stop_requested, version, record_json) VALUES (${valid.invocationId}, ${valid.intentKey}, ${immutable(valid)}, ${valid.projectId}, ${valid.threadId}, ${valid.status}, ${valid.stopRequested ? 1 : 0}, ${valid.version}, ${recordJson}) ON CONFLICT(invocation_id) DO NOTHING RETURNING invocation_id`;
      if (rows.length && valid.threadId !== null)
        yield* PubSub.publish(changes, { projectId: valid.projectId, threadId: valid.threadId });
      const stored = yield* get(valid.invocationId);
      if (!stored || stored.intentKey !== valid.intentKey || immutable(stored) !== immutable(valid))
        return yield* new AgentRoutineRepositoryError({
          operation: "createOrGet",
          cause: "Conflicting invocation intent",
        });
      return { record: stored, created: rows.length > 0 };
    },
    (effect) => wrap("createOrGet", effect).pipe(Effect.uninterruptible),
  );
  const decodeRows = Effect.fn("AgentRoutineRepository.decodeRows")(function* (
    rows: ReadonlyArray<{
      readonly invocation_id: string;
      readonly project_id: string;
      readonly thread_id: string | null;
      readonly record_json: string;
    }>,
    operation: string,
  ) {
    const records: RoutineRecord[] = [];
    for (const row of rows) {
      const result = yield* Effect.result(decodeRecord(row.record_json));
      if (result._tag === "Failure") {
        yield* Effect.logWarning("Invalid Routine record", {
          operation,
          invocationId: row.invocation_id,
          cause: result.failure._tag,
        });
      } else if (
        result.success.invocationId !== row.invocation_id ||
        result.success.projectId !== row.project_id ||
        result.success.threadId !== row.thread_id
      ) {
        yield* Effect.logWarning("Invalid Routine record", {
          operation,
          invocationId: row.invocation_id,
          cause: "Stored invocation identity does not match its record",
        });
      } else records.push(result.success);
    }
    return records;
  });
  const listForThread = Effect.fn("AgentRoutineRepository.listForThread")(
    function* (projectId: ProjectId, threadId: ThreadId) {
      const rows = yield* sql<{
        invocation_id: string;
        project_id: string;
        thread_id: string | null;
        record_json: string;
      }>`SELECT invocation_id, project_id, thread_id, record_json FROM routine_invocations WHERE project_id = ${projectId} AND thread_id = ${threadId} ORDER BY rowid`;
      return yield* decodeRows(rows, "listForThread");
    },
    (effect) => wrap("listForThread", effect),
  );
  const subscribeForThread: AgentRoutineRepository["Service"]["subscribeForThread"] = (
    projectId,
    threadId,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(listForThread(projectId, threadId)),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (change) => change.projectId === projectId && change.threadId === threadId,
            ),
            Stream.mapEffect(() => listForThread(projectId, threadId)),
          ),
        );
      }),
    );
  const listRecoverable = Effect.fn("AgentRoutineRepository.listRecoverable")(
    function* () {
      const rows = yield* sql<{
        invocation_id: string;
        project_id: string;
        thread_id: string | null;
        record_json: string;
      }>`SELECT invocation_id, project_id, thread_id, record_json FROM routine_invocations WHERE status IN ('queued', 'running') ORDER BY rowid`;
      return yield* decodeRows(rows, "listRecoverable");
    },
    (effect) => wrap("listRecoverable", effect),
  );
  const replace = Effect.fn("AgentRoutineRepository.replace")(
    function* (record: RoutineRecord, expectedVersion: number) {
      const valid = yield* decodeRecordInput({
        ...record,
        version: expectedVersion + 1,
      });
      const recordJson = yield* encodeRecord(valid);
      const { previous, rows } = yield* sql.withTransaction(
        Effect.gen(function* () {
          const previous = yield* get(valid.invocationId);
          const rows =
            yield* sql`UPDATE routine_invocations SET thread_id = ${valid.threadId}, status = ${valid.status}, stop_requested = ${valid.stopRequested ? 1 : 0}, version = ${valid.version}, record_json = ${recordJson} WHERE invocation_id = ${valid.invocationId} AND version = ${expectedVersion} AND immutable_json = ${immutable(valid)} AND status IN ('queued', 'running') AND (stop_requested = 0 OR ${valid.stopRequested ? 1 : 0} = 1 OR ${valid.status} IN ('completed', 'failed', 'stopped', 'unresolved')) RETURNING invocation_id`;
          return { previous, rows };
        }),
      );
      if (rows.length) {
        if (previous?.threadId && previous.threadId !== valid.threadId)
          yield* PubSub.publish(changes, {
            projectId: valid.projectId,
            threadId: previous.threadId,
          });
        if (valid.threadId !== null)
          yield* PubSub.publish(changes, { projectId: valid.projectId, threadId: valid.threadId });
      }
      return rows.length > 0;
    },
    (effect) => wrap("replace", effect).pipe(Effect.uninterruptible),
  );
  const requestStop = Effect.fn("AgentRoutineRepository.requestStop")(
    function* (id: Agents.RoutineInvocationId, projectId: ProjectId, threadId: ThreadId) {
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const scoped = yield* sql<{
            record_json: string;
          }>`SELECT record_json FROM routine_invocations WHERE invocation_id = ${id} AND project_id = ${projectId} AND thread_id = ${threadId}`;
          if (scoped[0] === undefined) return { applied: false, changed: false };
          const record = yield* decodeRecord(scoped[0].record_json);
          if (record.threadId !== threadId)
            return yield* new AgentRoutineRepositoryError({
              operation: "requestStop",
              cause: "Stored invocation identity does not match its record",
            });
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows =
            yield* sql`UPDATE routine_invocations SET stop_requested = 1, version = version + 1, record_json = json_set(record_json, '$.stopRequested', json('true'), '$.version', version + 1, '$.updatedAt', ${now}) WHERE invocation_id = ${id} AND project_id = ${projectId} AND thread_id = ${threadId} AND status IN ('queued', 'running') AND stop_requested = 0 RETURNING invocation_id`;
          if (rows.length) return { applied: true, changed: true };
          const existing =
            yield* sql`SELECT invocation_id FROM routine_invocations WHERE invocation_id = ${id} AND project_id = ${projectId} AND thread_id = ${threadId} AND status IN ('queued', 'running') AND stop_requested = 1`;
          return { applied: existing.length > 0, changed: false };
        }),
      );
      if (result.changed) yield* PubSub.publish(changes, { projectId, threadId });
      return result.applied;
    },
    (effect) => wrap("requestStop", effect).pipe(Effect.uninterruptible),
  );
  return AgentRoutineRepository.of({
    getAssociation,
    bindAssociation,
    createOrGet,
    get,
    listForThread,
    subscribeForThread,
    listRecoverable,
    replace,
    requestStop,
  });
});
export const layer = Layer.effect(AgentRoutineRepository, make);
