import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE agent_thread_associations (
    thread_id TEXT PRIMARY KEY, profile_name TEXT NOT NULL, origin_json TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE routine_invocations (
    invocation_id TEXT PRIMARY KEY, intent_key TEXT NOT NULL, immutable_json TEXT NOT NULL,
    project_id TEXT NOT NULL, thread_id TEXT, status TEXT NOT NULL,
    stop_requested INTEGER NOT NULL CHECK (stop_requested IN (0, 1)),
    version INTEGER NOT NULL CHECK (version >= 0), record_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX routine_thread_idx ON routine_invocations(project_id, thread_id)`;
  yield* sql`CREATE INDEX routine_recovery_idx ON routine_invocations(status)`;
});
