// oxlint-disable effecttsgo/node-builtin-import -- Exercise database persistence with temporary files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as PersistenceSqlite from "../persistence/Sqlite.ts";
import * as CodeInfoSqlite from "./Sqlite.ts";

it.effect("isolates the main and CodeInfo in-memory schemas", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE type = 'table'
          AND name IN ('knowledge_sources', 'knowledge_store_binding', 'orchestration_v2_events')
        ORDER BY name
      `;
      assert.deepEqual(
        tables.map((row) => row.name),
        ["orchestration_v2_events"],
      );
    }).pipe(Effect.provide(PersistenceSqlite.layerMemory));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE type = 'table'
          AND name IN ('knowledge_sources', 'knowledge_store_binding', 'orchestration_v2_events')
        ORDER BY name
      `;
      assert.deepEqual(
        tables.map((row) => row.name),
        ["knowledge_sources", "knowledge_store_binding"],
      );
      const migrations = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepEqual(migrations, [
        { migration_id: 1, name: "RepositoryKnowledge" },
        { migration_id: 2, name: "KnowledgeStoreBinding" },
      ]);
    }).pipe(Effect.provide(CodeInfoSqlite.layerMemory));
  }),
);

it.effect("reopens a CodeInfo database without rerunning its migrations", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-codeinfo-sqlite-"));
  const dbPath = NodePath.join(tempDir, "nested", "codeinfo.sqlite");
  const database = () =>
    CodeInfoSqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO knowledge_sources (source_id, root, created_at, updated_at, ast_coverage_json)
        VALUES ('source', '/repo', 'now', 'now', '{"indexed":true}')
      `;
    }).pipe(Effect.provide(database()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sources = yield* sql<{ readonly ast_coverage_json: string }>`
        SELECT ast_coverage_json FROM knowledge_sources WHERE source_id = 'source'
      `;
      assert.equal(sources[0]?.ast_coverage_json, '{"indexed":true}');
      const migrations = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepEqual(migrations, [
        { migration_id: 1, name: "RepositoryKnowledge" },
        { migration_id: 2, name: "KnowledgeStoreBinding" },
      ]);
    }).pipe(Effect.provide(database()));
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});
