import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import AgentRoutines from "./Migrations/003_AgentRoutines.ts";
import RepositoryKnowledge from "./Migrations/001_RepositoryKnowledge.ts";
import KnowledgeStoreBinding from "./Migrations/002_KnowledgeStoreBinding.ts";

const migrate = Migrator.make({});
const loader = Migrator.fromRecord({
  "1_RepositoryKnowledge": RepositoryKnowledge,
  "2_KnowledgeStoreBinding": KnowledgeStoreBinding,
  "3_AgentRoutines": AgentRoutines,
});

const layerSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* migrate({ loader });
  }).pipe(Effect.withSpan("CodeInfoSqlite.setup")),
);

export const layerFromPath = Effect.fn("makeCodeInfoSqliteLive")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

  return Layer.provideMerge(
    layerSetup,
    NodeSqliteClient.layer({
      filename: dbPath,
      readerWorker: true,
      writerWorker: true,
      spanAttributes: {
        "db.name": path.basename(dbPath),
        "service.name": "t3code-server",
      },
    }),
  );
}, Layer.unwrap);

export const layerMemory = NodeSqliteClient.layerMemory(layerSetup);
