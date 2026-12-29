import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE knowledge_store_binding (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), url TEXT NOT NULL)`;
  yield* sql`UPDATE knowledge_sources SET ast_coverage_json = NULL WHERE ast_coverage_json IS NOT NULL`;
});
