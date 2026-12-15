import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Keep references and digests only. Re-read the authorized result at delivery.
  yield* sql`CREATE TABLE IF NOT EXISTS bot_background (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, anchor TEXT NOT NULL, binding TEXT NOT NULL,
    target TEXT NOT NULL, source TEXT NOT NULL, task TEXT, taskCreated TEXT,
    options INTEGER NOT NULL, maxChars INTEGER NOT NULL, created INTEGER NOT NULL,
    done INTEGER NOT NULL DEFAULT 0, fingerprint TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_background_pending ON bot_background(owner, task) WHERE done=0`;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_background_results ON bot_background(owner, task, created DESC) WHERE fingerprint IS NOT NULL`;
});
