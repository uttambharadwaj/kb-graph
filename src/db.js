import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { DB_PATH, HOOK_ERROR_LOG, KB_DIR } from './paths.js';
import { CLAUDE_AUTH_ERROR } from './claude-cli.js';
import { rejectedCredentials } from './model-meter.js';
import { normalizeTagString, splitTags, canonicalTag, tagSpellings, getTagAliasMap } from './tags.js';
import { STALE_AFTER } from './jobs.js';
import {
  TIERS, DEFAULT_TIER, REF_MAX_CHARS,
  assertTier, byScoreThenTier, normalizeRef, RANK_BUCKET, resolveTier, sourceFamily, tierForSource, tierRank,
} from './tiers.js';
import { logRetrievalResults } from './retrieval.js';
import { canonicalPredicate } from './predicates.js';
import { authoredBody } from './embeddings/embed.js';
import { FTS_OUTCOME_TIE_BUCKET, compareByOutcomeSignal } from './outcome-ranking.js';
import { addColumn, applyMigrations, ensureSchemaReady, hasColumn, hasIndex, hasTable } from './schema.js';
import { sessionCaptureQueueStatus } from './session-capture.js';
import { normalizeVaultPath } from './vault/vault-path.js';

let db = null;

// better-sqlite3's own default when no `timeout` option is passed — made
// explicit so retrieval.js's fast-write path has a real value to restore,
// not a number it has to keep in sync with an implicit default by hand.
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const DOCUMENT_DETACH_REASON = Object.freeze({
  VAULT_MISSING: 'vault_missing',
  EXPLICIT_DELETE: 'explicit_delete',
});
export const TOMBSTONE_REASON = Object.freeze({
  GRACE_EXPIRED: 'detached_grace_expired',
});
export const DETACHED_PURGE_BATCH_SIZE = 100;
export const KB_WRITER_SCHEMA_VERSION = 30;
export const IDENTITY_REPAIR_STATUS = Object.freeze({
  APPLYING: 'applying',
  APPLIED: 'applied',
  UNDOING: 'undoing',
  UNDONE: 'undone',
});
const DETACHMENT_SCHEMA_MARKER = 'document-detachment-v1';
const DETACHED_CONTENT_HASH_SENTINEL = 'detached';

export function configureKnowledgeBaseConnection(database) {
  database.function(
    'kb_writer_schema_version',
    { deterministic: true },
    () => KB_WRITER_SCHEMA_VERSION,
  );
}

function getDb() {
  if (!db) {
    const opened = new Database(DB_PATH);
    configureKnowledgeBaseConnection(opened);
    opened.pragma('journal_mode = WAL');
    opened.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    opened.pragma('wal_autocheckpoint = 100');  // Checkpoint every 100 pages (~400KB) to prevent WAL bloat
    try {
      // Verify only. A connection that failed verification must not become the
      // module's `db`, or a caller that swallows this error hands the next one a
      // database this code cannot read.
      ensureSchemaReady(opened, { migrations: MIGRATIONS, label: 'knowledge base', path: DB_PATH });
    } catch (err) {
      opened.close();
      throw err;
    }
    db = opened;

    // Periodic WAL checkpoint every 5 minutes to keep WAL file small
    setInterval(() => {
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch (e) {
        console.error('[KB] WAL checkpoint failed:', e.message);
      }
    }, 5 * 60 * 1000).unref();
  }
  return db;
}

// Our own model subprocesses, by the opening words of what we send them.
// Prefixes, not full text: the prompts have been edited since, and a row only
// has to be recognisable, not reproducible.
const OWN_PROMPT_PREFIXES = [
  'You are a Memory Extractor%',
  'You are the auto-debrief%',
  'You maintain the CURRENT-STATE%',
  'You are a knowledge base summarizer%',
];

// Surface names are literals rather than retrieval.js's constants: that module
// and this one are already a cycle, and this SQL is built at module load, so
// importing them throws "cannot access before initialization" whenever
// retrieval.js is the entry point.
const OWN_SUBPROCESS_SESSIONS = `
  SELECT DISTINCT session FROM retrievals
  WHERE surface = 'hint' AND session IS NOT NULL
    AND (${OWN_PROMPT_PREFIXES.map(prefix => `query LIKE '${prefix}'`).join(' OR ')})
    AND session NOT IN (
      SELECT session FROM retrievals
      WHERE surface NOT IN ('hint', 'briefing') AND session IS NOT NULL
    )
`;

export const MIGRATIONS = [{
  version: 1,
  name: 'documents, full-text index, and vault file tracking',
  applied: db => hasTable(db, 'documents') && hasTable(db, 'vault_files'),
  up: db => db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source TEXT,
      doc_type TEXT NOT NULL,
      tags TEXT DEFAULT '',
      file_path TEXT,
      file_size INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
      title, content, tags,
      content='documents',
      content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents BEGIN
      INSERT INTO documents_fts(rowid, title, content, tags)
      VALUES (new.id, new.title, new.content, new.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, title, content, tags)
      VALUES('delete', old.id, old.title, old.content, old.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS documents_au AFTER UPDATE ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, title, content, tags)
      VALUES('delete', old.id, old.title, old.content, old.tags);
      INSERT INTO documents_fts(rowid, title, content, tags)
      VALUES (new.id, new.title, new.content, new.tags);
    END;

    CREATE INDEX IF NOT EXISTS idx_documents_created_at ON documents(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_documents_type_created_at ON documents(doc_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_documents_source ON documents(source);

    -- Vault file tracking for incremental indexing
    CREATE TABLE IF NOT EXISTS vault_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vault_path TEXT NOT NULL UNIQUE,
      content_hash TEXT NOT NULL,
      document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      title TEXT,
      note_type TEXT,
      tags TEXT DEFAULT '',
      project TEXT,
      status TEXT DEFAULT 'active',
      source TEXT,
      confidence TEXT,
      summary TEXT,
      key_topics TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      indexed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_vault_files_hash ON vault_files(content_hash);
    CREATE INDEX IF NOT EXISTS idx_vault_files_type ON vault_files(note_type);
    CREATE INDEX IF NOT EXISTS idx_vault_files_project ON vault_files(project);
  `),
}, {
  version: 2,
  name: 'vault file summaries',
  applied: db => hasColumn(db, 'vault_files', 'summary') && hasColumn(db, 'vault_files', 'key_topics'),
  up: db => {
    addColumn(db, 'vault_files', 'summary', 'TEXT');
    addColumn(db, 'vault_files', 'key_topics', 'TEXT');
  },
}, {
  version: 3,
  // superseded_at NULL = live and drives the recall filter; the pointer +
  // reason feed the kb_read banner. Superseded is retired, not deleted.
  name: 'document supersession lifecycle',
  applied: db => ['superseded_at', 'superseded_by', 'superseded_reason']
    .every(column => hasColumn(db, 'documents', column)),
  up: db => {
    addColumn(db, 'documents', 'superseded_at', 'DATETIME');
    addColumn(db, 'documents', 'superseded_by', 'INTEGER');
    addColumn(db, 'documents', 'superseded_reason', 'TEXT');
  },
}, {
  version: 4,
  // Epistemic tier (see src/tiers.js). NOT NULL with the floor as its default,
  // so existing rows land on the conservative reading and an untiered note —
  // the unlabelled state the tier exists to remove — cannot occur. The CHECK is
  // built from the tier tuple, not a second copy of it.
  name: 'epistemic tier on documents',
  applied: db => ['tier', 'tier_ref', 'tier_at'].every(column => hasColumn(db, 'documents', column)),
  up: db => {
    const allowed = TIERS.map(t => `'${t}'`).join(', ');
    addColumn(db, 'documents', 'tier', `TEXT NOT NULL DEFAULT '${DEFAULT_TIER}' CHECK (tier IN (${allowed}))`);
    addColumn(db, 'documents', 'tier_ref', 'TEXT');
    addColumn(db, 'documents', 'tier_at', 'DATETIME');
  },
}, {
  version: 5,
  name: 'embeddings, document links, and the temporal fact graph',
  applied: db => hasTable(db, 'embeddings') && hasTable(db, 'tag_aliases'),
  up: db => db.exec(`

    -- Embeddings for semantic search (stored as Float32Array binary blobs)
    CREATE TABLE IF NOT EXISTS embeddings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      vault_path TEXT,
      chunk_index INTEGER DEFAULT 0,
      chunk_text TEXT,
      embedding BLOB NOT NULL,
      dimensions INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_embeddings_doc ON embeddings(document_id);
    CREATE INDEX IF NOT EXISTS idx_embeddings_vault ON embeddings(vault_path);

    -- Doc-to-doc relatedness edges (embedding neighbors at write/backfill time)
    CREATE TABLE IF NOT EXISTS doc_links (
      from_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      to_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      score REAL NOT NULL,
      kind TEXT DEFAULT 'related',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(from_id, to_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_doc_links_from ON doc_links(from_id);
    CREATE INDEX IF NOT EXISTS idx_doc_links_to ON doc_links(to_id);

    -- Temporal fact graph (entities + relationship triples with validity windows)
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT DEFAULT 'unknown',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object TEXT NOT NULL,
      valid_from TEXT,
      valid_to TEXT,
      source TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (subject) REFERENCES entities(id),
      FOREIGN KEY (object) REFERENCES entities(id)
    );

    CREATE INDEX IF NOT EXISTS idx_facts_subject ON facts(subject);
    CREATE INDEX IF NOT EXISTS idx_facts_object ON facts(object);
    CREATE INDEX IF NOT EXISTS idx_facts_predicate ON facts(predicate);
    CREATE INDEX IF NOT EXISTS idx_facts_valid ON facts(valid_from, valid_to);

    -- Alias -> canonical entity id, for what spelling alone cannot fold:
    -- renames (old-name -> new-name) and synonyms. Separator and case variants
    -- need no row here — canonicalEntityId collapses those on the way in.
    CREATE TABLE IF NOT EXISTS entity_aliases (
      alias TEXT PRIMARY KEY,
      canonical TEXT NOT NULL
    );

    -- Alias -> canonical tag (see tags.js)
    CREATE TABLE IF NOT EXISTS tag_aliases (
      alias TEXT PRIMARY KEY,
      canonical TEXT NOT NULL
    );
  `),
}, {
  version: 6,
  name: 'system state, harvest watermarks, and read-path telemetry',
  applied: db => hasTable(db, 'meta') && hasTable(db, 'harvest_log') && hasTable(db, 'retrievals'),
  up: db => db.exec(`
    -- Pipeline heartbeats and other scalar system state (key/value)
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Nightly transcript-harvest watermarks (core schema so health checks
    -- can read it before the first harvest ever runs)
    CREATE TABLE IF NOT EXISTS harvest_log (
      transcript_path TEXT PRIMARY KEY,
      mtime INTEGER NOT NULL,
      harvested_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      facts_added INTEGER,             -- NULL: extraction did not run. 0: it ran and found none.
      notes_added INTEGER DEFAULT 0
    );

    -- Read-path telemetry (see src/retrieval.js). doc_id NULL means a miss —
    -- a search/context query that matched nothing, which is signal, not noise.
    CREATE TABLE IF NOT EXISTS retrievals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      surface TEXT NOT NULL,
      query TEXT,
      session TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_retrievals_doc_id ON retrievals(doc_id);
    CREATE INDEX IF NOT EXISTS idx_retrievals_surface_created ON retrievals(surface, created_at);
    CREATE INDEX IF NOT EXISTS idx_retrievals_session ON retrievals(session, surface, created_at);
  `),
}, {
  version: 7,
  name: 'write-path telemetry for kb_extract',
  applied: db => hasTable(db, 'extractions'),
  up: db => db.exec(`
    -- Write-path telemetry for kb_extract (see src/extract-meter.js) --
    -- the retrievals table's twin for the write path. One row per call --
    -- success, dry run, or failure alike -- carrying shape metrics instead
    -- of the input itself, so a reported recall bug can be correlated
    -- against its call weeks later without the original session. chunk_chars
    -- is a JSON array of per-chunk character counts; chunk_failures counts
    -- chunks that were retried and still lost their facts, which can be > 0
    -- on a call whose overall result otherwise looks like success. from_preview
    -- marks a commit that replayed a prior dry run instead of extracting fresh
    -- -- it never re-sent any chunks, so its near-zero duration_ms is expected,
    -- not an anomaly.
    CREATE TABLE IF NOT EXISTS extractions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      input_hash TEXT NOT NULL,
      input_chars INTEGER NOT NULL,
      chunk_count INTEGER NOT NULL,
      chunk_chars TEXT NOT NULL,
      emitted_count INTEGER NOT NULL,
      skipped_count INTEGER NOT NULL,
      chunk_failures INTEGER NOT NULL DEFAULT 0,
      entity_rejections INTEGER NOT NULL DEFAULT 0,
      claim_rejections INTEGER NOT NULL DEFAULT 0,
      date_overrides INTEGER NOT NULL DEFAULT 0,
      duplicate_skips INTEGER NOT NULL DEFAULT 0,
      accepted_skip_conflicts INTEGER NOT NULL DEFAULT 0,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      model_duration_ms INTEGER NOT NULL DEFAULT 0,
      consolidation_duration_ms INTEGER NOT NULL DEFAULT 0,
      dry_run INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      from_preview INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL,
      source TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_extractions_created_at ON extractions(created_at);
    CREATE INDEX IF NOT EXISTS idx_extractions_hash ON extractions(input_hash);
  `),
}, {
  version: 8,
  // Embeddings originally had no unique key, so INSERT OR REPLACE never
  // conflicted and every re-embed added a duplicate row. Dedupe (keep newest)
  // and enforce uniqueness so REPLACE works as intended.
  name: 'unique embedding per document chunk',
  applied: db => hasIndex(db, 'uq_embeddings_doc_chunk'),
  up: db => db.exec(`
    DELETE FROM embeddings WHERE id NOT IN (
      SELECT MAX(id) FROM embeddings GROUP BY document_id, chunk_index
    );
    CREATE UNIQUE INDEX uq_embeddings_doc_chunk ON embeddings(document_id, chunk_index);
  `),
}, {
  version: 9,
  // Per-term document frequency, read straight off the FTS index. A view over
  // data that already exists: no rows are stored and nothing has to be kept in
  // sync. Relevance scoring needs to know which words are distinctive.
  name: 'per-term document frequency over the full-text index',
  applied: db => hasTable(db, 'documents_fts_vocab'),
  up: db => db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts_vocab USING fts5vocab(documents_fts, 'row');"
  ),
}, {
  version: 10,
  // The session hooks used to fire for our own model subprocesses, so the meter
  // recorded the system pushing notes at itself — 913 of 1421 rows where this
  // was measured. isBatchCall stopped the collection but could not clean up
  // behind itself, and nothing on a row says which kind it is, so every
  // aggregate mixed the two populations with no way to notice from the data.
  //
  // A session is ours iff it emitted a hint for one of our own prompts AND
  // never pulled a note. The second half is what stops a human who pastes one
  // of those prompts from losing their session: they have tools.
  //
  // Matches nothing on a fresh install. Going pending again would mean the
  // batch guard has regressed, which is worth the `kb migrate` it will demand.
  name: 'drop meter rows logged for the system talking to itself',
  applied: db => !hasTable(db, 'retrievals')
    || !db.prepare(`SELECT 1 FROM (${OWN_SUBPROCESS_SESSIONS}) LIMIT 1`).get(),
  up: db => db.exec(`DELETE FROM retrievals WHERE session IN (${OWN_SUBPROCESS_SESSIONS})`),
}, {
  version: 11,
  // Two meters for the surfaces that had none. `retrievals` answers what was
  // read and `extractions` what one tool did with its input; between them sat
  // 26 tools nobody could count calls to, and the write decision — accept or
  // refuse this note — which recorded nothing at all unless it refused.
  //
  // Neither table stores arguments. The read meter already keeps query text
  // where a query is the whole point; doing it here would make a second
  // uncontrolled copy of every note anyone has written.
  name: 'meters for the tool surface and the write decision',
  applied: db => hasTable(db, 'tool_calls') && hasTable(db, 'write_decisions'),
  up: db => db.exec(`
    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool TEXT NOT NULL,
      ok INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      -- Length of the reply, not the reply. The only cheap stand-in for
      -- "did this answer anything" on a tool whose result shape we don't know.
      result_chars INTEGER,
      error TEXT,
      session TEXT,
      agent TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_created ON tool_calls(tool, created_at);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_session_created ON tool_calls(session, created_at);

    CREATE TABLE IF NOT EXISTS write_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      -- The nearest existing note and how close it was, recorded whether or
      -- not it crossed the threshold. The refusals were always visible; it is
      -- the near misses that decide whether the threshold is in the right
      -- place, and those were the rows that did not exist.
      nearest_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      nearest_score REAL,
      threshold REAL NOT NULL,
      refused INTEGER NOT NULL,
      -- Whether the note was later retired is the outcome label this table is
      -- collecting, and documents.superseded_at already holds it: join through
      -- doc_id rather than keeping a second copy that can disagree.
      doc_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      session TEXT,
      agent TEXT,
      source TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_write_decisions_doc ON write_decisions(doc_id);
    CREATE INDEX IF NOT EXISTS idx_write_decisions_session_created
      ON write_decisions(session, created_at);
  `),
}, {
  version: 12,
  // Rows stored before the predicate vocabulary closed still carry whatever
  // spelling the extractor happened to pick that run — 13,090 distinct
  // predicates over 31k facts, 10,004 of them used exactly once. Writes fold
  // now, but a stored row does not fold itself, and until it does the next
  // mention of the same relationship lands on the canonical edge while the old
  // one sits beside it: invisible to the dedup, invisible to the retirement that
  // should have superseded it, and still reading as a true fact. That makes this
  // part of the change rather than a follow-up to it.
  //
  // Predicate spelling only. Direction is the fold-inverses migration's job
  // (`kb fold-inverses`), and doing it in both places would swap every mirrored
  // row twice.
  name: 'fold stored predicates onto the closed vocabulary',
  // The cheap half of the plan: if no distinct predicate folds, nothing folds,
  // and the merge below only ever fires on a collision a fold caused — so the
  // two agree exactly without this reading 31k rows on every connect.
  applied: db => !hasTable(db, 'facts') || predicatesNeedingFold(db).length === 0,
  preview: (db) => {
    const { rewrite, drop } = planPredicateFold(db);
    const onto = new Set(rewrite.map(r => r.predicate)).size;
    return `${rewrite.length} rows fold onto ${onto} predicates, ${drop.length} duplicate rows merge`;
  },
  up: (db) => {
    const { rewrite, drop } = planPredicateFold(db);
    const dropRow = db.prepare('DELETE FROM facts WHERE id = ?');
    const setPredicate = db.prepare('UPDATE facts SET predicate = ? WHERE id = ?');
    // Duplicates first. Nothing depends on the order — facts carries no unique
    // index on the triple — but leaving the row that is about to disappear
    // un-rewritten keeps the two lists disjoint, which is what makes the preview
    // counts add up to what runs.
    for (const id of drop) dropRow.run(id);
    for (const { id, predicate } of rewrite) setPredicate.run(predicate, id);
  },
}, {
  version: 13,
  // The tool meter (v11) covers the 26 MCP tools; nothing metered the model
  // subprocess calls underneath them -- classification, summarization, safety
  // review, harvest, state, extraction -- until one of them hung for 1800s with
  // nothing to show for it. Logged from the single site every caller funnels
  // through (runClaude in claude-cli.js), so a caller added later cannot ship
  // dark by forgetting a log line. extractions (v7) still owns the
  // extract-specific shape (chunk counts, input hash); this is the surface-wide
  // twin every caller gets for free, extract included -- see the comment at its
  // runClaudeJSON call site in extract.js for where the two rows meet.
  name: 'model call metering',
  applied: db => hasTable(db, 'model_calls'),
  up: db => db.exec(`
    CREATE TABLE IF NOT EXISTS model_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      caller TEXT NOT NULL,
      model TEXT NOT NULL,
      ok INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      error TEXT,
      prompt_chars INTEGER NOT NULL,
      response_chars INTEGER,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_model_calls_caller_created ON model_calls(caller, created_at);
  `),
}, {
  version: 14,
  // Historical schema note: this migration introduced day-bucketed rollups
  // when tool_calls and write_decisions were considered prunable. Migration 29
  // later added session/agent/source attribution that these buckets cannot
  // preserve, so current pruning retains those raw tables. Keep the table and
  // its existing data: surface-report still merges historical rollups with raw
  // rows, but src/meters.js no longer writes new rollups.
  name: 'meter rollups for prune coverage preservation',
  applied: db => hasTable(db, 'meter_rollups'),
  up: db => db.exec(`
    CREATE TABLE IF NOT EXISTS meter_rollups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      day TEXT NOT NULL,
      dim TEXT NOT NULL DEFAULT '',
      n INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      empty INTEGER NOT NULL DEFAULT 0,
      duration_sum INTEGER NOT NULL DEFAULT 0,
      duration_max INTEGER NOT NULL DEFAULT 0,
      refused INTEGER NOT NULL DEFAULT 0,
      no_neighbour INTEGER NOT NULL DEFAULT 0,
      later_superseded INTEGER NOT NULL DEFAULT 0
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_meter_rollups_bucket ON meter_rollups(table_name, day, dim);
  `),
}, {
  version: 15,
  // Retrieval aliases: extra tokens the hint scorer counts as a note's
  // identity alongside title and tags. Only ever written through
  // filterAliases (src/hint-relevance.js) — raw model output never lands here.
  name: 'document retrieval aliases',
  applied: db => hasColumn(db, 'documents', 'aliases'),
  up: db => addColumn(db, 'documents', 'aliases', 'TEXT'),
}, {
  version: 16,
  // Command triggers: patterns that let a note fire before a Bash tool call
  // runs. Only ever written through filterTriggers (src/trigger-relevance.js)
  // — raw model output never lands here.
  name: 'document command triggers',
  applied: db => hasColumn(db, 'documents', 'triggers'),
  up: db => addColumn(db, 'documents', 'triggers', 'TEXT'),
}, {
  version: 17,
  // event_id groups the rows one decision produced -- a hint prompt's up to
  // MAX_HINTS doc rows, a SessionStart briefing's state rows -- into the unit
  // follow-through actually measures, so a report reads it off the row
  // instead of reconstructing it from timestamp proximity in SQL. is_test is
  // computed at write time from the session id (isTestSession in
  // retrieval.js) so smoke/manual-verification sessions can be excluded by a
  // column instead of a session-string filter copied into every report query.
  // Additive only: historical rows stay event_id NULL / is_test 0, which a
  // report has to reconstruct for anyway since those rows predate the unit
  // existing at all.
  name: 'event identity and test-session flag on retrievals',
  applied: db => ['event_id', 'is_test'].every(column => hasColumn(db, 'retrievals', column)),
  up: db => {
    addColumn(db, 'retrievals', 'event_id', 'TEXT');
    addColumn(db, 'retrievals', 'is_test', 'INTEGER NOT NULL DEFAULT 0');
  },
}, {
  version: 18,
  // Migration 17 added is_test but only flags it going forward -- every row
  // logged before that landed stays is_test 0 even though it's exactly the
  // smoke/manual-verification traffic the column exists to exclude. This
  // flags those rows in place; it does not delete them, since a flagged row
  // is still a true record of a run against the KB, just not one that
  // should count toward a "did a human follow a hint" measurement.
  //
  // Envelope rows -- query LIKE '<agent-message%' / '<task-notification%',
  // 15 historical rows from before the harness-envelope guard in
  // prompt-hint.js existed -- are deliberately left untouched by this
  // migration. Those are real sessions with the wrong provenance (a subagent
  // report logged as if a human sent it), not test traffic, and is_test
  // means "exclude from measurement", not "wrong shape". The exclusion for
  // them is a report-time LIKE on query, the follow-through report's
  // contract, not a column here.
  name: 'backfill is_test on historical smoke rows',
  // Same guard shape as migration 12's dependency on `facts`: pendingMigrations
  // evaluates every migration's `applied` against the database as it is right
  // now, not after the migrations ahead of it in the list have run -- so on a
  // pre-17 fixture the is_test column this depends on doesn't exist yet, and
  // querying it would throw rather than report "nothing to do here yet".
  // applyMigrations (the sequential path `kb migrate` actually uses) re-checks
  // `applied` once it reaches this entry, by which point 17 has already run.
  applied: db => !hasTable(db, 'retrievals') || !hasColumn(db, 'retrievals', 'is_test') || testSessionBackfillCount(db) === 0,
  preview: db => `${testSessionBackfillCount(db)} rows flagged is_test`,
  up: db => db.exec(`UPDATE retrievals SET is_test = 1 WHERE ${TEST_SESSION_BACKFILL_WHERE}`),
}, {
  version: 19,
  // from_preview was added to migration 7's CREATE TABLE after that migration
  // had already run on live databases. Its `applied` checks hasTable, so those
  // databases report up to date while every extraction-log INSERT fails on the
  // missing column. Missing table = migration 7 hasn't run yet and will create
  // the column itself.
  name: 'from_preview on extractions',
  applied: db => !hasTable(db, 'extractions') || hasColumn(db, 'extractions', 'from_preview'),
  up: db => addColumn(db, 'extractions', 'from_preview', 'INTEGER NOT NULL DEFAULT 0'),
}, {
  version: 20,
  // Which client the read came from (see AGENT in process-ancestry.js).
  // Nullable and never backfilled: every row logged before this landed came
  // from a process whose ancestry was only ever checked for Claude, so
  // stamping them 'claude' now would assert something the walk never proved.
  // Reports read NULL as "unknown" instead.
  name: 'agent tag on retrievals',
  applied: db => hasColumn(db, 'retrievals', 'agent'),
  up: db => addColumn(db, 'retrievals', 'agent', 'TEXT'),
}, {
  version: 21,
  // Migration 7 now creates these columns for fresh databases. Existing
  // databases need the additive migration so grounding regressions become
  // visible as categorized counts instead of one undifferentiated skipped
  // total. addColumn is individually idempotent, so an interrupted migration
  // resumes safely from a partially updated table.
  name: 'grounding rejection counts on extractions',
  applied: db => !hasTable(db, 'extractions') || [
    'entity_rejections', 'claim_rejections', 'date_overrides',
  ].every(column => hasColumn(db, 'extractions', column)),
  up: db => {
    addColumn(db, 'extractions', 'entity_rejections', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'extractions', 'claim_rejections', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'extractions', 'date_overrides', 'INTEGER NOT NULL DEFAULT 0');
  },
}, {
  version: 22,
  // The final response reconciles model accounting with consolidation. These
  // counters make the two repaired failure shapes visible without retaining
  // the source text or the model's assertion prose.
  name: 'extraction disposition reconciliation counts',
  applied: db => !hasTable(db, 'extractions') || [
    'duplicate_skips', 'accepted_skip_conflicts',
  ].every(column => hasColumn(db, 'extractions', column)),
  up: db => {
    addColumn(db, 'extractions', 'duplicate_skips', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'extractions', 'accepted_skip_conflicts', 'INTEGER NOT NULL DEFAULT 0');
  },
}, {
  version: 23,
  // One overall duration cannot distinguish a slow model from local write
  // work, and chunk_count cannot reveal retries. These bounded counters keep
  // the latency diagnosis privacy-safe: no prompts or model output are stored.
  name: 'extraction phase timing and attempt counts',
  applied: db => !hasTable(db, 'extractions') || [
    'attempt_count', 'model_duration_ms', 'consolidation_duration_ms',
  ].every(column => hasColumn(db, 'extractions', column)),
  up: db => {
    addColumn(db, 'extractions', 'attempt_count', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'extractions', 'model_duration_ms', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'extractions', 'consolidation_duration_ms', 'INTEGER NOT NULL DEFAULT 0');
  },
}, {
  version: 24,
  // Reviews are a derived, append-only judgment over the raw fact ledger. The
  // fact/entity ids intentionally are not foreign keys: entity merges and fact
  // dedupes must be able to proceed and make an old review visibly stale,
  // rather than either failing or cascading away the review's provenance.
  name: 'append-only per-fact adjudication reviews',
  applied: db => {
    const required = [
      ['table', 'fact_reviews'],
      ['table', 'fact_review_items'],
      ['trigger', 'fact_reviews_no_update'],
      ['trigger', 'fact_reviews_no_delete'],
      ['trigger', 'fact_review_items_no_update'],
      ['trigger', 'fact_review_items_no_delete'],
      ['trigger', 'fact_review_items_require_live_member'],
      ['trigger', 'fact_review_items_require_current_target'],
      ['trigger', 'fact_review_items_capacity'],
    ];
    const hasObject = db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?');
    return required.every(([type, name]) => hasObject.get(type, name));
  },
  up: db => db.exec(`
    CREATE TABLE IF NOT EXISTS fact_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL,
      predicate TEXT NOT NULL,
      reviewer TEXT NOT NULL CHECK (length(trim(reviewer)) BETWEEN 1 AND 200),
      policy TEXT NOT NULL DEFAULT 'manual-review-v1',
      fact_count INTEGER NOT NULL CHECK (fact_count > 0),
      note TEXT CHECK (note IS NULL OR length(note) <= 4000),
      reviewed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_fact_reviews_group
      ON fact_reviews(subject, predicate, id DESC);

    CREATE TABLE IF NOT EXISTS fact_review_items (
      review_id INTEGER NOT NULL,
      fact_id TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (
        disposition IN ('current', 'superseded', 'synonym', 'rejected', 'abstain')
      ),
      target_fact_id TEXT,
      evidence_ref TEXT,
      reason TEXT CHECK (reason IS NULL OR length(reason) <= 1000),
      PRIMARY KEY (review_id, fact_id),
      CHECK (
        (disposition IN ('superseded', 'synonym') AND target_fact_id IS NOT NULL)
        OR (disposition NOT IN ('superseded', 'synonym') AND target_fact_id IS NULL)
      ),
      CHECK (target_fact_id IS NULL OR target_fact_id <> fact_id),
      CHECK (evidence_ref IS NOT NULL OR disposition = 'abstain'),
      CHECK (
        disposition NOT IN ('rejected', 'abstain')
        OR (reason IS NOT NULL AND length(trim(reason)) > 0)
      )
    );
    CREATE INDEX IF NOT EXISTS idx_fact_review_items_fact ON fact_review_items(fact_id);

    CREATE TRIGGER IF NOT EXISTS fact_reviews_no_update
    BEFORE UPDATE ON fact_reviews BEGIN
      SELECT RAISE(ABORT, 'fact_reviews is append-only');
    END;
    CREATE TRIGGER IF NOT EXISTS fact_reviews_no_delete
    BEFORE DELETE ON fact_reviews BEGIN
      SELECT RAISE(ABORT, 'fact_reviews is append-only');
    END;
    CREATE TRIGGER IF NOT EXISTS fact_review_items_no_update
    BEFORE UPDATE ON fact_review_items BEGIN
      SELECT RAISE(ABORT, 'fact_review_items is append-only');
    END;
    CREATE TRIGGER IF NOT EXISTS fact_review_items_no_delete
    BEFORE DELETE ON fact_review_items BEGIN
      SELECT RAISE(ABORT, 'fact_review_items is append-only');
    END;

    -- Application validation gives precise errors. These triggers are the
    -- lower boundary: direct SQL still cannot invent ids, cross groups, point
    -- at a non-current target, or append items after the declared snapshot is
    -- complete. Targets are inserted first by the writer.
    CREATE TRIGGER IF NOT EXISTS fact_review_items_require_live_member
    BEFORE INSERT ON fact_review_items
    WHEN NOT EXISTS (
      SELECT 1
      FROM fact_reviews r
      JOIN facts f
        ON f.id = NEW.fact_id
       AND f.subject = r.subject
       AND f.predicate = r.predicate
       AND f.valid_to IS NULL
      WHERE r.id = NEW.review_id
    ) BEGIN
      SELECT RAISE(ABORT, 'review item must be a live fact in the reviewed group');
    END;
    CREATE TRIGGER IF NOT EXISTS fact_review_items_require_current_target
    BEFORE INSERT ON fact_review_items
    WHEN NEW.target_fact_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM fact_review_items
      WHERE review_id = NEW.review_id
        AND fact_id = NEW.target_fact_id
        AND disposition = 'current'
    ) BEGIN
      SELECT RAISE(ABORT, 'review target must be a current item in the same review');
    END;
    CREATE TRIGGER IF NOT EXISTS fact_review_items_capacity
    BEFORE INSERT ON fact_review_items
    WHEN (
      SELECT COUNT(*) FROM fact_review_items WHERE review_id = NEW.review_id
    ) >= COALESCE((
      SELECT fact_count FROM fact_reviews WHERE id = NEW.review_id
    ), 0) BEGIN
      SELECT RAISE(ABORT, 'review already contains its declared fact snapshot');
    END;
  `),
}, {
  version: 25,
  // Transcript harvest used to summarize only the head and tail of long
  // sessions, then mark the transcript complete. These checkpoints track the
  // exact content spans that have actually been read, without storing transcript
  // text. Offsets plus hashes let appended transcripts reuse completed prefix
  // work while rewrites, truncation, or rotation are re-read.
  name: 'content checkpoints for transcript harvest chunks',
  applied: db => hasTable(db, 'harvest_chunk_log') && hasIndex(db, 'uq_harvest_chunk_log_content'),
  up: db => db.exec(`
    CREATE TABLE IF NOT EXISTS harvest_chunk_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transcript_path TEXT NOT NULL,
      pass TEXT NOT NULL CHECK (pass IN ('lessons', 'facts')),
      chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
      start_char INTEGER NOT NULL CHECK (start_char >= 0),
      end_char INTEGER NOT NULL CHECK (end_char >= start_char),
      input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
      completed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      notes_added INTEGER,
      facts_added INTEGER,
      error_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_harvest_chunk_log_content
      ON harvest_chunk_log(transcript_path, pass, chunk_index, start_char, end_char, input_hash);
    CREATE INDEX IF NOT EXISTS idx_harvest_chunk_log_transcript_pass
      ON harvest_chunk_log(transcript_path, pass);
  `),
}, {
  version: 26,
  // Outcome feedback is tied to the exact note version the agent saw. A later
  // edit can make an old success irrelevant, so retrieval rows store the version
  // at read time and outcome rows keep that same version beside the evidence.
  // This table is advisory ranking data only: it never writes document tiers.
  name: 'retrieval outcome feedback by document version',
  applied: db => hasColumn(db, 'retrievals', 'doc_version')
    && hasTable(db, 'retrieval_outcomes')
    && hasIndex(db, 'uq_retrieval_outcomes_evidence'),
  up: db => {
    addColumn(db, 'retrievals', 'doc_version', 'TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS retrieval_outcomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        retrieval_id INTEGER REFERENCES retrievals(id) ON DELETE SET NULL,
        doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        doc_version TEXT NOT NULL,
        session TEXT,
        event_id TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('helped', 'corrected', 'stale')),
        evidence_kind TEXT NOT NULL,
        evidence_ref TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(session, doc_id, doc_version, outcome, evidence_ref)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_retrieval_outcomes_evidence
        ON retrieval_outcomes(session, doc_id, doc_version, outcome, evidence_ref);
      CREATE INDEX IF NOT EXISTS idx_retrieval_outcomes_doc_version
        ON retrieval_outcomes(doc_id, doc_version, outcome);
      CREATE INDEX IF NOT EXISTS idx_retrieval_outcomes_retrieval
        ON retrieval_outcomes(retrieval_id);
    `);
  },
}, {
  version: 27,
  // A complete JSON envelope can arrive before the CLI process exits. Keeping
  // that instant separate from close() identifies hook/process-shutdown tail
  // without storing prompts or responses.
  name: 'model response and shutdown phase timing',
  applied: db => !hasTable(db, 'model_calls') || [
    'response_ready_ms', 'shutdown_tail_ms',
  ].every(column => hasColumn(db, 'model_calls', column)),
  up: db => {
    addColumn(db, 'model_calls', 'response_ready_ms', 'INTEGER');
    addColumn(db, 'model_calls', 'shutdown_tail_ms', 'INTEGER');
  },
}, {
  version: 28,
  // A parser upgrade can make a transcript useful after an older version
  // watermarked it as too short. Keep the parser generation on the watermark
  // so those rows are re-offered once without retrying known-short sessions
  // forever.
  name: 'transcript parser generation on harvest watermarks',
  applied: db => !hasTable(db, 'harvest_log') || hasColumn(db, 'harvest_log', 'parser_version'),
  up: db => addColumn(db, 'harvest_log', 'parser_version', 'INTEGER'),
}, {
  version: 29,
  // Attribution begins at this migration. Historical rows stay NULL because
  // their originating session, agent, and write surface cannot be recovered
  // without guessing. Session-first indexes keep the follow-through report's
  // bounded same-session time windows off full table scans.
  name: 'session and agent attribution on write and tool meters',
  applied: db => [
    ['write_decisions', 'session'],
    ['write_decisions', 'agent'],
    ['write_decisions', 'source'],
    ['tool_calls', 'agent'],
  ].every(([table, column]) => hasColumn(db, table, column))
    && hasIndex(db, 'idx_write_decisions_session_created')
    && hasIndex(db, 'idx_tool_calls_session_created'),
  up: db => {
    addColumn(db, 'write_decisions', 'session', 'TEXT');
    addColumn(db, 'write_decisions', 'agent', 'TEXT');
    addColumn(db, 'write_decisions', 'source', 'TEXT');
    addColumn(db, 'tool_calls', 'agent', 'TEXT');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_write_decisions_session_created
        ON write_decisions(session, created_at);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_session_created
        ON tool_calls(session, created_at);
    `);
  },
}, {
  version: 30,
  // Missing vault files are a reversible source-state transition, not document
  // deletion. Keep the document row and its historical foreign keys intact;
  // current-state readers filter detached_at and the retained vault_files row
  // is the stable path/hash identity used for same-path and exact-hash return.
  name: 'document detachment lifecycle and audited tombstones',
  applied: db => [
    ['documents', 'detached_at'],
    ['documents', 'detached_reason'],
    ['vault_files', 'missing_at'],
    ['vault_files', 'detached_content_hash'],
  ].every(([table, column]) => hasColumn(db, table, column))
    && hasTable(db, 'document_tombstones')
    && hasIndex(db, 'idx_documents_attached_current')
    && hasIndex(db, 'idx_vault_files_present_hash')
    && hasIndex(db, 'idx_vault_files_missing_hash')
    && db.prepare(`
      SELECT COUNT(*) AS count
      FROM sqlite_master
      WHERE type = 'trigger'
        AND name IN (
          'documents_ai',
          'documents_ad',
          'documents_au',
          'documents_require_vault_tombstone',
          'documents_require_current_writer_insert',
          'documents_require_current_writer_update',
          'embeddings_require_current_writer_insert',
          'embeddings_require_current_writer_update',
          'embeddings_require_current_writer_delete',
          'vault_files_require_current_writer_insert',
          'vault_files_require_current_writer_update',
          'vault_files_require_current_writer_delete'
        )
    `).get().count === 12
    && !db.prepare(`
      SELECT 1 FROM sqlite_master
      WHERE type = 'trigger' AND name IN ('documents_au_delete', 'documents_au_insert')
    `).get()
    && db.prepare(
      "SELECT value FROM meta WHERE key = 'schema:document-detachment'"
    ).get()?.value === DETACHMENT_SCHEMA_MARKER,
  up: db => {
    addColumn(db, 'documents', 'detached_at', 'DATETIME');
    addColumn(
      db,
      'documents',
      'detached_reason',
      `TEXT CHECK (detached_reason IS NULL OR detached_reason IN ('${
        DOCUMENT_DETACH_REASON.VAULT_MISSING
      }', '${DOCUMENT_DETACH_REASON.EXPLICIT_DELETE}'))`,
    );
    addColumn(db, 'vault_files', 'missing_at', 'DATETIME');
    addColumn(db, 'vault_files', 'detached_content_hash', 'TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS document_tombstones (
        document_id INTEGER PRIMARY KEY,
        vault_path TEXT,
        content_hash TEXT,
        detached_at DATETIME,
        deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        reason TEXT NOT NULL CHECK (reason IN ('${TOMBSTONE_REASON.GRACE_EXPIRED}'))
      );
      CREATE INDEX IF NOT EXISTS idx_documents_attached_current
        ON documents(doc_type, created_at DESC)
        WHERE detached_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_vault_files_present_hash
        ON vault_files(content_hash)
        WHERE missing_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_vault_files_missing_hash
        ON vault_files(detached_content_hash)
        WHERE missing_at IS NOT NULL;

      DROP TRIGGER IF EXISTS documents_ai;
      DROP TRIGGER IF EXISTS documents_ad;
      DROP TRIGGER IF EXISTS documents_au;
      DROP TRIGGER IF EXISTS documents_au_delete;
      DROP TRIGGER IF EXISTS documents_au_insert;

      CREATE TRIGGER documents_ai AFTER INSERT ON documents
      WHEN new.detached_at IS NULL BEGIN
        INSERT INTO documents_fts(rowid, title, content, tags)
        VALUES (new.id, new.title, new.content, new.tags);
      END;
      CREATE TRIGGER documents_ad AFTER DELETE ON documents
      WHEN old.detached_at IS NULL BEGIN
        INSERT INTO documents_fts(documents_fts, rowid, title, content, tags)
        VALUES('delete', old.id, old.title, old.content, old.tags);
      END;
      CREATE TRIGGER documents_au AFTER UPDATE ON documents BEGIN
        INSERT INTO documents_fts(documents_fts, rowid, title, content, tags)
        SELECT 'delete', old.id, old.title, old.content, old.tags
        WHERE old.detached_at IS NULL;
        INSERT INTO documents_fts(rowid, title, content, tags)
        SELECT new.id, new.title, new.content, new.tags
        WHERE new.detached_at IS NULL;
      END;

      CREATE TRIGGER documents_require_vault_tombstone
      BEFORE DELETE ON documents
      WHEN (
          old.source LIKE 'vault:%'
          OR EXISTS (SELECT 1 FROM vault_files WHERE document_id = old.id)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM document_tombstones tombstone
          WHERE tombstone.document_id = old.id
            AND tombstone.detached_at IS old.detached_at
        )
      BEGIN
        SELECT RAISE(ABORT, 'vault-backed document hard delete requires an audited tombstone');
      END;

      CREATE TRIGGER documents_require_current_writer_insert
      BEFORE INSERT ON documents
      WHEN new.source LIKE 'vault:%'
        AND kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;
      CREATE TRIGGER documents_require_current_writer_update
      BEFORE UPDATE ON documents
      WHEN (old.source LIKE 'vault:%' OR new.source LIKE 'vault:%')
        AND kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;

      CREATE TRIGGER embeddings_require_current_writer_insert
      BEFORE INSERT ON embeddings
      WHEN EXISTS (
          SELECT 1 FROM documents
          WHERE id = new.document_id AND source LIKE 'vault:%'
        )
        AND kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;
      CREATE TRIGGER embeddings_require_current_writer_update
      BEFORE UPDATE ON embeddings
      WHEN EXISTS (
          SELECT 1 FROM documents
          WHERE id IN (old.document_id, new.document_id) AND source LIKE 'vault:%'
        )
        AND kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;
      CREATE TRIGGER embeddings_require_current_writer_delete
      BEFORE DELETE ON embeddings
      WHEN EXISTS (
          SELECT 1 FROM documents
          WHERE id = old.document_id AND source LIKE 'vault:%'
        )
        AND kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;

      CREATE TRIGGER vault_files_require_current_writer_insert
      BEFORE INSERT ON vault_files
      WHEN kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;
      CREATE TRIGGER vault_files_require_current_writer_update
      BEFORE UPDATE ON vault_files
      WHEN kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;
      CREATE TRIGGER vault_files_require_current_writer_delete
      BEFORE DELETE ON vault_files
      WHEN kb_writer_schema_version() < ${KB_WRITER_SCHEMA_VERSION}
      BEGIN
        SELECT RAISE(ABORT, 'vault writer is older than schema 30');
      END;

      INSERT INTO meta (key, value, updated_at)
      VALUES ('schema:document-detachment', '${DETACHMENT_SCHEMA_MARKER}', CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = CURRENT_TIMESTAMP;
    `);
  },
}, {
  version: 31,
  name: 'resumable identity repair ledger',
  applied: db => hasTable(db, 'identity_repair_runs')
    && hasTable(db, 'identity_repair_ledger')
    && hasIndex(db, 'idx_identity_repair_ledger_pending_undo'),
  up: db => db.exec(`
    CREATE TABLE IF NOT EXISTS identity_repair_runs (
      run_id TEXT PRIMARY KEY,
      plan_hash TEXT NOT NULL UNIQUE,
      backup_sha256 TEXT NOT NULL,
      live_schema_version INTEGER NOT NULL,
      backup_schema_version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN (
          '${IDENTITY_REPAIR_STATUS.APPLYING}',
          '${IDENTITY_REPAIR_STATUS.APPLIED}',
          '${IDENTITY_REPAIR_STATUS.UNDOING}',
          '${IDENTITY_REPAIR_STATUS.UNDONE}'
        )
      ),
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS identity_repair_ledger (
      run_id TEXT NOT NULL REFERENCES identity_repair_runs(run_id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      target_table TEXT NOT NULL,
      target_column TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      match_method TEXT NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      undone_at DATETIME,
      PRIMARY KEY (run_id, sequence),
      UNIQUE (run_id, target_table, target_column, row_id)
    );
    CREATE INDEX IF NOT EXISTS idx_identity_repair_ledger_pending_undo
      ON identity_repair_ledger(run_id, sequence DESC)
      WHERE undone_at IS NULL;
  `),
}, {
  version: 32,
  // A Windows indexer stored `\`-separated vault paths, which a WSL/Linux
  // process sharing the vault and database joins as literal filename
  // characters (#190). Rewrite every stored spelling to `/` (see
  // normalizeVaultPath), merge the rows that become one path, then refuse a
  // `\` key at the boundary so an un-upgraded Windows checkout fails loudly
  // instead of forking a note's identity again. The guards are created in the
  // same transaction as the rewrite, so their presence is the applied check.
  name: 'portable vault path separators',
  applied: db => db.prepare(`
    SELECT COUNT(*) AS count
    FROM sqlite_master
    WHERE type = 'trigger' AND name IN (${VAULT_PATH_SEPARATOR_TRIGGERS.map(name => `'${name}'`).join(', ')})
  `).get().count === VAULT_PATH_SEPARATOR_TRIGGERS.length,
  preview: db => {
    const plan = planVaultPathSeparators(db);
    return `${plan.rewrite.length} vault paths rewritten to / separators, `
      + `${plan.drop.length} duplicate rows merged`;
  },
  up: db => {
    // Every write below is skipped when it has nothing to change: preparing a
    // write on these tables compiles migration 30's writer-version triggers,
    // which need a connection from configureKnowledgeBaseConnection.
    const plan = planVaultPathSeparators(db);
    for (const loser of plan.drop) {
      db.prepare('DELETE FROM vault_files WHERE id = ?').run(loser.id);
      if (
        loser.document_id != null
        && !db.prepare('SELECT 1 FROM vault_files WHERE document_id = ?').get(loser.document_id)
      ) {
        detachDocumentRecord(db, loser.document_id, DOCUMENT_DETACH_REASON.VAULT_MISSING);
      }
    }
    for (const { id, vault_path } of plan.rewrite) {
      db.prepare('UPDATE vault_files SET vault_path = ? WHERE id = ?').run(vault_path, id);
    }
    for (const [table, column, scope] of [
      ['documents', 'source', "source LIKE 'vault:%' AND "],
      ['embeddings', 'vault_path', ''],
      ['document_tombstones', 'vault_path', ''],
    ]) {
      const where = `WHERE ${scope}instr(${column}, char(92)) > 0`;
      if (!db.prepare(`SELECT 1 FROM ${table} ${where} LIMIT 1`).get()) continue;
      db.exec(`UPDATE ${table} SET ${column} = replace(${column}, char(92), '/') ${where}`);
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS vault_files_require_portable_path_insert
      BEFORE INSERT ON vault_files
      WHEN instr(new.vault_path, char(92)) > 0
      BEGIN
        SELECT RAISE(ABORT, '${VAULT_PATH_SEPARATOR_ERROR}');
      END;
      CREATE TRIGGER IF NOT EXISTS vault_files_require_portable_path_update
      BEFORE UPDATE OF vault_path ON vault_files
      WHEN instr(new.vault_path, char(92)) > 0
      BEGIN
        SELECT RAISE(ABORT, '${VAULT_PATH_SEPARATOR_ERROR}');
      END;
      CREATE TRIGGER IF NOT EXISTS documents_require_portable_vault_source_insert
      BEFORE INSERT ON documents
      WHEN new.source LIKE 'vault:%' AND instr(new.source, char(92)) > 0
      BEGIN
        SELECT RAISE(ABORT, '${VAULT_PATH_SEPARATOR_ERROR}');
      END;
      CREATE TRIGGER IF NOT EXISTS documents_require_portable_vault_source_update
      BEFORE UPDATE OF source ON documents
      WHEN new.source LIKE 'vault:%' AND instr(new.source, char(92)) > 0
      BEGIN
        SELECT RAISE(ABORT, '${VAULT_PATH_SEPARATOR_ERROR}');
      END;
    `);
  },
}];

const VAULT_PATH_SEPARATOR_TRIGGERS = [
  'vault_files_require_portable_path_insert',
  'vault_files_require_portable_path_update',
  'documents_require_portable_vault_source_insert',
  'documents_require_portable_vault_source_update',
];
const VAULT_PATH_SEPARATOR_ERROR = 'vault paths must use / separators; update this kb-graph checkout';

/**
 * What migration 32 will do: `rewrite` re-spells a row's path, `drop` lists
 * the rows that lose a collision with another spelling of the same path.
 *
 * A collision means one note was indexed from both platforms, so the file
 * exists once and so must its row. The survivor is the live row if exactly
 * one side is live — a detached row already lost the file — and otherwise the
 * older document, which carries the note's promotion, retrieval history, and
 * links. Its stored hash may predate the file; the next reindex sees the
 * mismatch and refreshes the document in place. A loser's document is
 * detached rather than deleted, so its history stays auditable and the
 * ordinary grace-period purge owns its removal.
 */
function planVaultPathSeparators(db) {
  const rows = db.prepare(`
    SELECT id, vault_path, document_id, missing_at
    FROM vault_files
    WHERE replace(vault_path, char(92), '/') IN (
      SELECT replace(vault_path, char(92), '/') FROM vault_files
      WHERE instr(vault_path, char(92)) > 0
    )
    ORDER BY id
  `).all();
  const byPath = new Map();
  for (const row of rows) {
    const path = normalizeVaultPath(row.vault_path);
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push(row);
  }

  const rewrite = [];
  const drop = [];
  for (const [path, group] of byPath) {
    const [survivor, ...losers] = [...group].sort((a, b) =>
      (a.missing_at != null) - (b.missing_at != null)
      || (a.document_id ?? Infinity) - (b.document_id ?? Infinity)
      || a.id - b.id);
    drop.push(...losers);
    if (survivor.vault_path !== path) rewrite.push({ id: survivor.id, vault_path: path });
  }
  return { rewrite, drop };
}

// SQL's restatement of isTestSession() (src/retrieval.js) -- SQLite has no
// REGEXP by default, so the prefix match becomes LIKE. The two must change
// together: a new smoke-id convention added to one and not the other
// silently un-syncs write-time flagging from what this backfill considers
// already covered. `_` is a LIKE wildcard (matches any one character), not a
// literal underscore, so every `_`-separator clause below escapes it --
// without that, `smoke_%` also matches e.g. "smokeXfoo", which the regex
// (literal `[-_]`) does not.
const TEST_SESSION_BACKFILL_WHERE = `
  is_test = 0 AND (
    session IN ('smoke-test', 'smoke-2', 'smoke-compact-test', 'live-verify')
    OR session LIKE 'smoke-%'
    OR session LIKE 'smoke\\_%' ESCAPE '\\'
    OR session LIKE 'test-%'
    OR session LIKE 'test\\_%' ESCAPE '\\'
    OR session LIKE 'fake-%'
    OR session LIKE 'fake\\_%' ESCAPE '\\'
  )
`;

// Recomputed rather than a stored marker, same as migration 12: a row that
// still needs flagging is one the fixture-shaped test can plant, so idempotence
// falls out of the query going to zero rather than out of trusting a flag.
function testSessionBackfillCount(db) {
  return db.prepare(`SELECT COUNT(*) c FROM retrievals WHERE ${TEST_SESSION_BACKFILL_WHERE}`).get().c;
}

// The stored spellings that are not their own canonical form. One column, no
// row bodies: this runs on every connect, through pendingMigrations.
function predicatesNeedingFold(db) {
  return db.prepare('SELECT DISTINCT predicate FROM facts').pluck().all()
    .filter(p => canonicalPredicate(p) !== p);
}

/**
 * What migration 12 will do, as two disjoint lists of row ids.
 *
 * Rows that land on the same (subject, predicate, object) once folded are the
 * same fact written twice, and addFact would have refused the second — so the
 * earliest survives whole and the rest are dropped, which keeps the survivor's
 * source attached to its own date.
 *
 * Two restrictions, both in the do-no-harm direction. Only LIVE rows merge: a
 * retired row and a live one under the same triple are a state that ended and
 * came back, and collapsing them would delete history rather than a duplicate.
 * And a collision merges only where the fold caused it — two rows already
 * identical before this ran are a pre-existing duplicate that dedupeLiveFacts
 * owns, and claiming them here would put rows in `drop` that `applied` cannot
 * see, so the migration would report itself pending forever.
 */
function planPredicateFold(db) {
  // ORDER BY is load-bearing: the first row to claim a triple is the one kept,
  // so it has to be the earliest. NULL sorts first here, matching queryFact's
  // as-of test and dedupeLiveFacts. id breaks ties, because a plan that depends
  // on the order SQLite happened to return is not one you can dry-run.
  const rows = db.prepare(
    'SELECT id, subject, predicate, object, valid_to FROM facts ORDER BY valid_from, id'
  ).all();

  const rewrite = new Map();
  const liveByTriple = new Map();
  for (const row of rows) {
    const folded = canonicalPredicate(row.predicate);
    if (folded !== row.predicate) rewrite.set(row.id, folded);
    if (row.valid_to !== null) continue;
    const key = `${row.subject}\0${folded}\0${row.object}`;
    if (!liveByTriple.has(key)) liveByTriple.set(key, []);
    liveByTriple.get(key).push(row.id);
  }

  const drop = [];
  for (const ids of liveByTriple.values()) {
    if (ids.length < 2 || !ids.some(id => rewrite.has(id))) continue;
    for (const id of ids.slice(1)) {
      drop.push(id);
      rewrite.delete(id);
    }
  }

  return { rewrite: [...rewrite].map(([id, predicate]) => ({ id, predicate })), drop };
}

// Bring a database up to the schema this code needs. `kb migrate` and tests are
// the only callers — connecting verifies instead, so that no ordinary command
// can migrate a database as a side effect of reading it.
function initSchema(db) {
  configureKnowledgeBaseConnection(db);
  return applyMigrations(db, MIGRATIONS);
}

export { initSchema, getDb };

// Every insert into documents lands here, which is what makes it the place an
// unsupported tier claim gets clamped rather than trusted.
export function insertDocument({ title, content, source, doc_type, tags, file_path, file_size, tier, tier_ref }) {
  const normTags = normalizeTagString(tags);
  const graded = resolveTier({ tier, ref: tier_ref });
  const stmt = getDb().prepare(`
    INSERT INTO documents (title, content, source, doc_type, tags, file_path, file_size, tier, tier_ref, tier_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `);
  const result = stmt.run(title, content, source || null, doc_type, normTags, file_path || null, file_size || 0, graded.tier, graded.ref);
  return {
    id: result.lastInsertRowid,
    title,
    content,
    source: source || null,
    doc_type,
    tags: normTags,
    file_path: file_path || null,
    file_size: file_size || 0,
    tier: graded.tier,
    tier_ref: graded.ref,
  };
}

export function updateDocument(id, { title, tags }) {
  const stmt = getDb().prepare(`
    UPDATE documents SET title = ?, tags = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `);
  return stmt.run(title, normalizeTagString(tags), id);
}

function detachDocumentRecord(database, documentId, reason) {
  database.prepare(`
    UPDATE documents
    SET detached_at = COALESCE(detached_at, CURRENT_TIMESTAMP),
        detached_reason = COALESCE(detached_reason, ?)
    WHERE id = ?
  `).run(reason, documentId);
  database.prepare('DELETE FROM embeddings WHERE document_id = ?').run(documentId);
}

export function deleteDocument(id) {
  const database = getDb();
  return database.transaction(() => {
    const doc = database.prepare('SELECT file_path FROM documents WHERE id = ?').get(id);
    if (!doc) return null;
    detachDocumentRecord(database, id, DOCUMENT_DETACH_REASON.EXPLICIT_DELETE);
    database.prepare(`
      UPDATE vault_files
      SET detached_content_hash = COALESCE(detached_content_hash, content_hash),
          content_hash = ?,
          missing_at = COALESCE(missing_at, CURRENT_TIMESTAMP)
      WHERE document_id = ?
    `).run(DETACHED_CONTENT_HASH_SENTINEL, id);
    return doc.file_path;
  })();
}

// Common English stop words to filter from search queries
export const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'shall', 'can', 'need', 'dare', 'ought',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'as',
  'into', 'through', 'during', 'before', 'after', 'above', 'below',
  'between', 'out', 'off', 'over', 'under', 'again', 'further', 'then',
  'and', 'but', 'or', 'nor', 'not', 'so', 'yet', 'both', 'either',
  'neither', 'each', 'every', 'all', 'any', 'few', 'more', 'most',
  'other', 'some', 'such', 'no', 'only', 'own', 'same', 'than', 'too',
  'very', 'just', 'because', 'if', 'when', 'where', 'how', 'what',
  'which', 'who', 'whom', 'this', 'that', 'these', 'those', 'i', 'me',
  'my', 'we', 'our', 'you', 'your', 'he', 'him', 'his', 'she', 'her',
  'it', 'its', 'they', 'them', 'their', 'about', 'up',
]);

export function preferConfirmed(results) {
  return results.sort((a, b) => byScoreThenTier(a, b, r => r.rank, RANK_BUCKET, false));
}

// Metered entry point for FTS search. The logging sits below every read
// surface — MCP, REST, CLI — so a new caller cannot ship an unmetered read
// path by forgetting to add a log line; the most it can get wrong is the
// surface label. See logRetrievalResults for when to log here vs. yourself.
export function searchDocuments(query, limit = 20, { tags, project, type, includeSuperseded = false, surface = null } = {}) {
  const results = ftsSearch(query, limit, { tags, project, type, includeSuperseded });
  // One id per call, not per row: two calls landing in the same session in
  // the same second are otherwise indistinguishable to a report that has to
  // reconstruct events from (session, surface, timestamp).
  logRetrievalResults({ results, surface, query, eventId: randomUUID() });
  return results;
}

// A tag is a whole element of the comma-separated list, never a substring of
// it: `auth` must not match a note tagged `oauth`. SQLite has no split, so
// bracket both the stored list and the wanted tag with the separator and
// compare. The inner replace makes an unspaced `a,b` match the same as `a, b`.
const taggedWith = (column) =>
  `(',' || replace(lower(${column}), ', ', ',') || ',') LIKE ?`;

// One clause per requested tag, so callers AND them; the spellings of a single
// tag are ORed inside its clause.
function tagFilterFor(tags, column) {
  const wanted = splitTags(tags);
  // Before touching the alias table: unfiltered search is the common call.
  if (!wanted.length) return { clauses: [], params: [] };
  const aliasMap = getTagAliasMap(getDb());
  const clauses = [], params = [];
  for (const tag of wanted) {
    const spellings = tagSpellings(tag, aliasMap);
    clauses.push(`(${spellings.map(() => taggedWith(column)).join(' OR ')})`);
    params.push(...spellings.map(s => `%,${s},%`));
  }
  return { clauses, params };
}

// How much of a note's own identity the query terms cover, as a rank bonus.
// Tags match whole or not at all, the same rule the filter uses: sub-token
// overlap ("auth" inside "oauth") is already carried by the tags column's
// bm25 weight, and awarding it here counts a coincidence twice.
export function identityBoost(doc, terms) {
  const title = (doc.title || '').toLowerCase();
  const tags = new Set(splitTags(doc.tags));
  let boost = 0;
  for (const term of terms) {
    if (title.includes(term)) boost += 20;  // title match is very strong
    if (tags.has(term)) boost += 10;        // tag match is strong
  }
  return boost;
}

function preferOutcomeWithinRankBucket(results) {
  const database = getDb();
  return results.sort((a, b) => {
    const bucket = Math.round((a.rank || 0) / FTS_OUTCOME_TIE_BUCKET)
      - Math.round((b.rank || 0) / FTS_OUTCOME_TIE_BUCKET);
    if (bucket) return bucket;
    return tierRank(b.tier) - tierRank(a.tier)
      || compareByOutcomeSignal(database, a, b)
      || ((a.rank || 0) - (b.rank || 0));
  });
}

function ftsSearch(query, limit, { tags, project, type, includeSuperseded }) {
  const { clauses, params } = tagFilterFor(tags ?? '', 'd.tags');
  if (project) {
    clauses.push('EXISTS (SELECT 1 FROM vault_files vf WHERE vf.document_id = d.id AND vf.missing_at IS NULL AND vf.project = ?)');
    params.push(project);
  }
  if (type) {
    clauses.push('d.doc_type = ?');
    params.push(type);
  }
  const filter = clauses.map(c => `AND ${c}`).join(' ');
  // Superseded notes drop out of current-state recall unless explicitly asked
  // for. No bound param — the clause is a literal, so param arrays are unchanged.
  const lifecycleFilter = `AND d.detached_at IS NULL ${
    includeSuperseded ? '' : 'AND d.superseded_at IS NULL'
  }`;

  // Strip punctuation, split into terms, remove stop words
  const terms = query
    .replace(/['"]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .map(t => t.toLowerCase())
    .filter(t => !STOP_WORDS.has(t) && t.length > 1);

  if (terms.length === 0) {
    // All terms were stop words — fall back to original terms
    const fallback = query.replace(/['"]/g, '').split(/\s+/).filter(Boolean);
    if (fallback.length === 0) return [];
    const sanitized = fallback.map(term => `"${term}"`).join(' OR ');
    const stmt = getDb().prepare(`
      SELECT d.id, d.title,
        snippet(documents_fts, 1, '<mark>', '</mark>', '...', 30) as snippet,
        d.doc_type, d.tags, d.tier, d.tier_ref, d.file_size, d.created_at,
        bm25(documents_fts, 10.0, 1.0, 5.0) as rank
      FROM documents_fts f
      JOIN documents d ON d.id = f.rowid
      WHERE documents_fts MATCH ?
      ${filter}
      ${lifecycleFilter}
      ORDER BY rank
      LIMIT ?
    `);
    return preferOutcomeWithinRankBucket(stmt.all(sanitized, ...params, limit));
  }

  // Build FTS5 query: AND-first for precision, OR fallback for recall
  // Title-boosted ranking via bm25() weights: title=10x, content=1x, tags=5x
  const andQuery = terms.map(term => `"${term}" *`).join(' AND ');
  const orQuery = terms.map(term => `"${term}" *`).join(' OR ');

  const stmt = getDb().prepare(`
    SELECT d.id, d.title,
      snippet(documents_fts, 1, '<mark>', '</mark>', '...', 30) as snippet,
      d.doc_type, d.tags, d.tier, d.tier_ref, d.file_size, d.created_at,
      bm25(documents_fts, 10.0, 1.0, 5.0) as rank
    FROM documents_fts f
    JOIN documents d ON d.id = f.rowid
    WHERE documents_fts MATCH ?
    ${filter}
    ${lifecycleFilter}
    ORDER BY rank
    LIMIT ?
  `);

  // Try AND first for precision; fall back to OR if no results
  let results = stmt.all(andQuery, ...params, limit);
  if (results.length === 0 && terms.length > 1) {
    results = stmt.all(orQuery, ...params, limit);
  }

  // If OR gives too many low-quality results, re-rank: boost docs matching more terms
  if (terms.length > 1 && results.length > 0) {
    // rank is negative (lower = better in bm25), so subtract boost to improve ranking
    for (const r of results) r.rank = r.rank - identityBoost(r, terms);
  }

  return preferOutcomeWithinRankBucket(results);
}

export function listDocuments({ type, tag, limit = 50, offset = 0, includeSuperseded = false } = {}) {
  let sql = 'SELECT id, title, doc_type, tags, tier, tier_ref, file_size, source, created_at, updated_at FROM documents';
  const conditions = [];
  const params = [];

  if (type) {
    conditions.push('doc_type = ?');
    params.push(type);
  }
  if (tag) {
    const filter = tagFilterFor(tag, 'tags');
    conditions.push(...filter.clauses);
    params.push(...filter.params);
  }
  if (!includeSuperseded) {
    conditions.push('superseded_at IS NULL');
  }
  conditions.push('detached_at IS NULL');

  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }

  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  return getDb().prepare(sql).all(...params);
}

// Metered for the same reason as searchDocuments. A miss logs a row with a
// NULL doc_id: a read of an id that is gone is a retrieval that failed, and
// dropping it would leave the per-surface miss rate without a denominator.
export function getDocument(id, { surface = null } = {}) {
  const doc = getDb().prepare('SELECT * FROM documents WHERE id = ?').get(id) || null;
  logRetrievalResults({ results: doc ? [doc] : [], surface });
  return doc;
}

// Mark a note superseded (retired, not deleted) or clear it (unset). Returns
// the updated row, or null if `id` is unknown. Guards self-supersession and
// dangling replacement pointers so a bad call fails loud instead of corrupting
// the chain.
export function supersedeDocument(id, { replacementId = null, reason = null, unset = false } = {}) {
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM documents WHERE id = ?').get(id)) return null;

  if (unset) {
    db.prepare(
      'UPDATE documents SET superseded_at = NULL, superseded_by = NULL, superseded_reason = NULL WHERE id = ?'
    ).run(id);
    return getDocument(id);
  }

  if (replacementId != null) {
    if (replacementId === id) {
      throw new Error(`Cannot supersede document #${id} with itself`);
    }
    if (!db.prepare('SELECT 1 FROM documents WHERE id = ?').get(replacementId)) {
      throw new Error(`Replacement document #${replacementId} not found`);
    }
  }

  db.prepare(
    'UPDATE documents SET superseded_at = CURRENT_TIMESTAMP, superseded_by = ?, superseded_reason = ? WHERE id = ?'
  ).run(replacementId, reason, id);
  return getDocument(id);
}

// Read-only supersession *suggestions* from the temporal fact graph. NEVER
// writes superseded_at — a human/agent confirms each via kb_supersede. Facts
// have no document_id, so the note<->fact link is inferred by name/literal
// match; the bar is deliberately high (retired fact + stale note asserting the
// old value + a newer note asserting the new value) to prefer misses over
// false retires.
export function supersedeCandidates({ since = null, limit = 20 } = {}) {
  const db = getDb();
  const like = (s) => `%${s.replace(/([%_\\])/g, '\\$1')}%`;

  let sql = `
    SELECT f.subject, f.predicate, f.valid_to,
           s.name AS subject_name, o.name AS old_object
    FROM facts f
    JOIN entities s ON f.subject = s.id
    JOIN entities o ON f.object = o.id
    WHERE f.valid_to IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM facts live
        WHERE live.subject = f.subject
          AND live.predicate = f.predicate
          AND live.object = f.object
          AND live.valid_to IS NULL
      )
  `;
  const params = [];
  if (since) { sql += ' AND f.valid_to >= ?'; params.push(since); }
  sql += ' ORDER BY f.valid_to DESC';
  const retired = db.prepare(sql).all(...params);

  const currentFact = db.prepare(`
    SELECT o.name AS new_object FROM facts f
    JOIN entities o ON f.object = o.id
    WHERE f.subject = ? AND f.predicate = ? AND f.valid_to IS NULL
      AND f.valid_from IS NOT NULL AND f.valid_from >= ?
    ORDER BY f.valid_from DESC, f.created_at DESC, f.id DESC
    LIMIT 1
  `);
  const staleNotes = db.prepare(`
    SELECT id, title, content, created_at,
           (CASE WHEN title LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END) AS title_hit
    FROM documents
    WHERE superseded_at IS NULL
      AND detached_at IS NULL
      AND doc_type != 'archive'
      AND (title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')
      AND content LIKE ? ESCAPE '\\'
    ORDER BY created_at ASC
  `);
  const replacementNotes = db.prepare(`
    SELECT id, title, content FROM documents
    WHERE superseded_at IS NULL AND detached_at IS NULL AND doc_type != 'archive'
      AND id != ? AND created_at > ?
      AND (title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')
      AND content LIKE ? ESCAPE '\\'
    ORDER BY created_at DESC
  `);
  const authoredIncludes = (content, value) =>
    authoredBody(content).toLowerCase().includes(value.toLowerCase());

  const candidates = [];
  const seen = new Set();

  for (const rf of retired) {
    if (candidates.length >= limit) break;
    if (!rf.subject_name || !rf.old_object) continue;

    // The value that replaced old_object for this (subject, predicate).
    const current = currentFact.get(rf.subject, rf.predicate, rf.valid_to);
    if (!current?.new_object) continue;

    const oldVal = rf.old_object, newVal = current.new_object, subj = rf.subject_name;
    if (oldVal.toLowerCase() === newVal.toLowerCase()) continue;
    const subjLike = like(subj);

    // Stale LIVE notes: subject in title/tags AND the old value in content.
    const stale = staleNotes.all(subjLike, subjLike, subjLike, like(oldVal));

    for (const doc of stale) {
      if (candidates.length >= limit) break;
      if (seen.has(doc.id)) continue;
      if (!authoredIncludes(doc.content, oldVal)) continue;

      // Evidence the note is genuinely behind: a NEWER live note asserts the
      // current value for the same subject.
      const replacement = replacementNotes
        .all(doc.id, doc.created_at, subjLike, subjLike, like(newVal))
        .find(note => authoredIncludes(note.content, newVal));
      if (!replacement) continue;

      seen.add(doc.id);
      candidates.push({
        note_id: doc.id,
        title: doc.title,
        reason: `Asserts ${subj} ${rf.predicate.replace(/_/g, ' ')} "${oldVal}", but that fact was retired ${rf.valid_to} in favor of "${newVal}" (newer note #${replacement.id} asserts it)`,
        suggested_replacement_id: replacement.id,
        score: doc.title_hit ? 0.8 : 0.5,
      });
    }
  }
  return candidates;
}

// Derive tiers for rows that predate the column, from provenance alone.
//
// Raises only. A note above its family's floor got there by a deliberate act —
// an explicit write or a kb_promote — and a re-run must not undo that, which is
// what makes this safe to run repeatedly.
export function backfillTiers({ apply = false } = {}) {
  const db = getDb();
  // The tier follows the note's OWN provenance, which for a vault note is its
  // frontmatter `source:` on vault_files. documents.source holds the indexer's
  // `vault:<path>` and says nothing about where the knowledge came from.
  const rows = db.prepare(`
    SELECT d.id, d.tier,
           CASE WHEN vf.document_id IS NULL THEN d.source ELSE vf.source END AS provenance
    FROM documents d LEFT JOIN vault_files vf ON vf.document_id = d.id
    WHERE d.detached_at IS NULL
  `).all();

  const families = new Map();
  const updates = [];
  for (const row of rows) {
    const family = sourceFamily(row.provenance);
    const target = tierForSource(row.provenance);
    const seen = families.get(family) || { family, tier: target, count: 0, raised: 0 };
    seen.count++;
    if (tierRank(target) > tierRank(row.tier)) {
      seen.raised++;
      updates.push([target, row.id]);
    }
    families.set(family, seen);
  }

  if (apply && updates.length) {
    const stmt = db.prepare('UPDATE documents SET tier = ?, tier_at = CURRENT_TIMESTAMP WHERE id = ?');
    db.transaction(() => { for (const u of updates) stmt.run(...u); })();
  }

  return {
    total: rows.length,
    raised: updates.length,
    applied: apply,
    families: [...families.values()].sort((a, b) => b.count - a.count),
  };
}

export function getStats() {
  const count = getDb().prepare(
    'SELECT COUNT(*) as count FROM documents WHERE detached_at IS NULL'
  ).get().count;
  const detached = getDb().prepare(
    'SELECT COUNT(*) as count FROM documents WHERE detached_at IS NOT NULL'
  ).get().count;
  const totalSize = getDb().prepare(
    'SELECT COALESCE(SUM(file_size), 0) as total FROM documents WHERE detached_at IS NULL'
  ).get().total;
  let dbFileSize = 0;
  try {
    dbFileSize = statSync(DB_PATH).size;
  } catch {
    // DB file may not exist yet
  }
  return { count, detached, totalSize, dbFileSize };
}

// Notes per tag, biggest first. Grouping on the stored string counts tag
// *sets* instead, and those are near-unique — so the biggest "domain" it
// reports is whichever combination happens to repeat, off by ~30x.
export function tagCounts(limit = 15) {
  const aliasMap = getTagAliasMap(getDb());
  const counts = new Map();
  for (const row of getDb().prepare(
    "SELECT tags FROM documents WHERE detached_at IS NULL AND tags != ''"
  ).all()) {
    for (const tag of new Set(splitTags(row.tags).map(t => canonicalTag(t, aliasMap)))) {
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tag, count]) => ({ tag, count }));
}

export function getDocumentCount() {
  return getDb().prepare(
    'SELECT COUNT(*) as count FROM documents WHERE detached_at IS NULL'
  ).get().count;
}

// The reindex path: the vault file is the source of truth, so the tier it
// declares wins on every pass. tier_at only moves when the tier itself does —
// in an UPDATE the right-hand sides still see the pre-update row.
export function updateDocumentFull(
  id,
  { title, content, tags, doc_type, source, file_path, file_size, tier, tier_ref },
  { preserveTier = false } = {},
) {
  if (preserveTier) {
    return getDb().prepare(`
      UPDATE documents
      SET title = ?, content = ?, tags = ?, doc_type = ?, source = ?, file_path = ?,
          file_size = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      title,
      content,
      normalizeTagString(tags),
      doc_type,
      source,
      file_path,
      file_size,
      id,
    );
  }
  const graded = resolveTier({ tier, ref: tier_ref });
  const stmt = getDb().prepare(`
    UPDATE documents SET title = ?, content = ?, tags = ?, doc_type = ?, source = ?, file_path = ?, file_size = ?,
      tier_at = CASE WHEN tier IS ? THEN tier_at ELSE CURRENT_TIMESTAMP END,
      tier = ?, tier_ref = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  return stmt.run(title, content, normalizeTagString(tags), doc_type, source, file_path, file_size, graded.tier, graded.tier, graded.ref, id);
}

// Raise a note's tier because a later session confirmed it, recording what did
// the confirming. Promotion only ever moves up: a caller asking for the tier a
// note already holds, or a lower one, is told no rather than silently ignored.
//
// Deliberately does NOT apply the unattended-source ceiling. That ceiling is
// about what a sweep may assert about its own output; a note it wrote is the
// most likely thing a later session confirms, and 36% of the store came in
// that way. What promotion still requires is the reference.
export function promoteDocumentTier(id, { tier, confirmedBy }) {
  const doc = getDocument(id);
  if (!doc || doc.detached_at) return null;

  const evidence = normalizeRef(confirmedBy);
  if (!evidence) {
    throw new Error(`A promotion must record what confirmed the note, in at most ${REF_MAX_CHARS} characters.`);
  }
  const graded = assertTier({ tier, ref: evidence });
  if (tierRank(graded.tier) <= tierRank(doc.tier)) {
    throw new Error(`#${id} is already ${doc.tier}; kb_promote only raises a tier.`);
  }

  getDb().prepare(
    'UPDATE documents SET tier = ?, tier_ref = ?, tier_at = CURRENT_TIMESTAMP WHERE id = ?'
  ).run(graded.tier, graded.ref, id);
  return getDocument(id);
}

export function getVaultFile(vaultPath) {
  const row = getDb().prepare('SELECT * FROM vault_files WHERE vault_path = ?').get(vaultPath);
  if (row?.detached_content_hash) row.content_hash = row.detached_content_hash;
  return row;
}

export function moveVaultFile({ fromVaultPath, toVaultPath, contentHash }) {
  const database = getDb();
  return database.transaction(() => {
    const target = database.prepare(
      'SELECT document_id FROM vault_files WHERE vault_path = ?'
    ).get(toVaultPath);
    if (target) return target.document_id || null;

    const source = database.prepare(`
      SELECT document_id
      FROM vault_files
      WHERE vault_path = ? AND COALESCE(detached_content_hash, content_hash) = ?
    `).get(fromVaultPath, contentHash);
    if (!source?.document_id) return null;

    const moved = database.prepare(`
      UPDATE vault_files
      SET vault_path = ?, content_hash = ?, detached_content_hash = NULL,
          missing_at = NULL, indexed_at = CURRENT_TIMESTAMP
      WHERE vault_path = ? AND COALESCE(detached_content_hash, content_hash) = ?
    `).run(toVaultPath, contentHash, fromVaultPath, contentHash);
    if (moved.changes !== 1) return null;
    database.prepare(`
      UPDATE documents
      SET detached_at = NULL, detached_reason = NULL
      WHERE id = ?
    `).run(source.document_id);
    return source.document_id;
  }).immediate();
}

export function upsertVaultFile({ vault_path, content_hash, document_id, title, note_type, tags, project, status, source, confidence, summary, key_topics }) {
  const database = getDb();
  return database.transaction(() => {
    const result = database.prepare(`
      INSERT INTO vault_files (vault_path, content_hash, document_id, title, note_type, tags, project, status, source, confidence, summary, key_topics, missing_at, detached_content_hash, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(vault_path) DO UPDATE SET
        content_hash = excluded.content_hash,
        document_id = excluded.document_id,
        title = excluded.title,
        note_type = excluded.note_type,
        tags = excluded.tags,
        project = excluded.project,
        status = excluded.status,
        source = excluded.source,
        confidence = excluded.confidence,
        summary = excluded.summary,
        key_topics = excluded.key_topics,
        missing_at = NULL,
        detached_content_hash = NULL,
        indexed_at = CURRENT_TIMESTAMP
    `).run(
      vault_path,
      content_hash,
      document_id,
      title,
      note_type,
      tags || '',
      project,
      status,
      source,
      confidence,
      summary || null,
      key_topics ? JSON.stringify(key_topics) : null,
    );
    if (document_id) {
      database.prepare(`
        UPDATE documents
        SET detached_at = NULL, detached_reason = NULL
        WHERE id = ?
      `).run(document_id);
    }
    return result;
  })();
}

export function detachVaultFile(vaultPath) {
  const database = getDb();
  return database.transaction(() => {
    const vf = database.prepare(
      'SELECT document_id FROM vault_files WHERE vault_path = ?'
    ).get(vaultPath);
    if (!vf) return false;
    database.prepare(`
      UPDATE vault_files
      SET detached_content_hash = COALESCE(detached_content_hash, content_hash),
          content_hash = ?,
          missing_at = COALESCE(missing_at, CURRENT_TIMESTAMP)
      WHERE vault_path = ?
    `).run(DETACHED_CONTENT_HASH_SENTINEL, vaultPath);
    if (vf.document_id) {
      detachDocumentRecord(database, vf.document_id, DOCUMENT_DETACH_REASON.VAULT_MISSING);
    }
    return true;
  }).immediate();
}

export function getAllVaultPaths() {
  return getDb().prepare(`
    SELECT vf.vault_path,
           COALESCE(vf.detached_content_hash, vf.content_hash) AS content_hash,
           vf.document_id, vf.missing_at, d.detached_at
    FROM vault_files vf
    LEFT JOIN documents d ON d.id = vf.document_id
  `).all();
}

export function detachedDocumentPurgeScope(before) {
  return getDb().prepare(`
    SELECT COUNT(*) AS eligible, COALESCE(MAX(id), 0) AS max_id
    FROM documents
    WHERE detached_at IS NOT NULL AND detached_at <= ?
  `).get(before);
}

export function detachedDocumentBatch({ before, afterId = 0, maxId, limit }) {
  if (
    !Number.isSafeInteger(afterId)
    || !Number.isSafeInteger(maxId)
    || !Number.isSafeInteger(limit)
    || afterId < 0
    || maxId < 0
    || limit <= 0
    || limit > DETACHED_PURGE_BATCH_SIZE
  ) {
    throw new Error('invalid detached document batch bounds');
  }
  return getDb().prepare(`
    SELECT id
    FROM documents
    WHERE detached_at IS NOT NULL
      AND detached_at <= ?
      AND id > ?
      AND id <= ?
    ORDER BY id
    LIMIT ?
  `).all(before, afterId, maxId, limit).map(row => row.id);
}

export function purgeDetachedDocumentBatch(ids, { before }) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  if (
    ids.length > DETACHED_PURGE_BATCH_SIZE
    || ids.some(id => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new Error(
      `detached purge batches require 1-${DETACHED_PURGE_BATCH_SIZE} positive document ids`
    );
  }
  const database = getDb();
  const placeholders = ids.map(() => '?').join(', ');
  return database.transaction(() => {
    database.prepare(`
      INSERT INTO document_tombstones (
        document_id, vault_path, content_hash, detached_at, reason
      )
      SELECT d.id, vf.vault_path,
             COALESCE(vf.detached_content_hash, vf.content_hash),
             d.detached_at, ?
      FROM documents d
      LEFT JOIN vault_files vf ON vf.document_id = d.id
      WHERE d.id IN (${placeholders})
        AND d.detached_at IS NOT NULL
        AND d.detached_at <= ?
    `).run(TOMBSTONE_REASON.GRACE_EXPIRED, ...ids, before);
    database.prepare(`
      DELETE FROM vault_files
      WHERE document_id IN (
        SELECT id FROM documents
        WHERE id IN (${placeholders})
          AND detached_at IS NOT NULL
          AND detached_at <= ?
      )
    `).run(...ids, before);
    return database.prepare(`
      DELETE FROM documents
      WHERE id IN (${placeholders})
        AND detached_at IS NOT NULL
        AND detached_at <= ?
    `).run(...ids, before).changes;
  }).immediate();
}

export function setMeta(key, value) {
  getDb().prepare(
    'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP'
  ).run(key, String(value));
}

// One query behind every surface that decides whether to print a tier, so the
// push surfaces cannot disagree about what the store contains.
export function liveTierCounts() {
  return getDb().prepare(
    'SELECT tier, COUNT(*) AS count FROM documents WHERE superseded_at IS NULL AND detached_at IS NULL GROUP BY tier'
  ).all();
}

export function getMeta(key) {
  return getDb().prepare('SELECT value, updated_at FROM meta WHERE key = ?').get(key) || null;
}

// A backlog is only news when it grows.
//
// The summaries warning stood at "202 notes missing summaries" for weeks. It
// was true every session, so it stopped being read — and an alarm nobody reads
// no longer works for the urgent case either. A count that has not moved since
// last session is a standing decision, not a fault; a count that has climbed is
// a job that has stopped doing its work. Only the second is worth a line.
//
// `record` is passed by the session-start surfaces alone. Read-only callers
// must leave the baseline where it is, or the comparison measures how often the
// snapshot was taken.
function backlogWarning({ key, count, floor, minimumGrowth = 1, message, record }) {
  const seen = getMeta(key);
  const previous = seen ? Number(seen.value) : null;
  function recordCurrentCount() {
    if (record) setMeta(key, count);
  }
  // No baseline yet: adopt this one silently. A fresh install's backlog is its
  // starting condition, not a regression.
  if (previous === null || !Number.isFinite(previous)) {
    recordCurrentCount();
    return null;
  }
  // Recovery establishes a new low-water mark. Sub-threshold growth does not:
  // it accumulates until the debounce threshold is crossed.
  if (count <= floor || count < previous) {
    recordCurrentCount();
    return null;
  }
  if (count - previous < minimumGrowth) return null;
  recordCurrentCount();
  return message(count, previous);
}

function lineCount(path) {
  try {
    return (readFileSync(path, 'utf8').match(/\n/g) || []).length;
  } catch {
    return 0;
  }
}

// One health snapshot for wakeup/status: derived-layer coverage plus job
// heartbeats, with a warning string per stale/failed component. The KB's
// worst historical failure mode is silent degradation — this is the alarm.
//
// `recordBacklog` marks this call as a session boundary, which is the clock the
// backlog warnings measure growth against.
export function getHealth({ recordBacklog = false } = {}) {
  const db = getDb();
  const docs = db.prepare('SELECT COUNT(*) c FROM documents WHERE detached_at IS NULL').get().c;
  const detached = db.prepare(
    'SELECT COUNT(*) c FROM documents WHERE detached_at IS NOT NULL'
  ).get().c;
  const embedded = db.prepare(`
    SELECT COUNT(DISTINCT e.document_id) c
    FROM embeddings e
    JOIN documents d ON d.id = e.document_id
    WHERE d.detached_at IS NULL
  `).get().c;
  const vaultFiles = db.prepare(
    'SELECT COUNT(*) c FROM vault_files WHERE missing_at IS NULL'
  ).get().c;
  const summarized = db.prepare(
    "SELECT COUNT(*) c FROM vault_files WHERE missing_at IS NULL AND summary IS NOT NULL AND summary != ''"
  ).get().c;

  const ageHours = (row) => row ? (Date.now() - new Date(row.updated_at + 'Z').getTime()) / 3600000 : null;
  const reindex = getMeta('last_reindex');
  // A heartbeat has to record that the scheduled maintenance job ran, not what
  // it happened to find. Capture-only recovery also writes harvest_log, so
  // those rows cannot prove the nightly loop is alive.
  const harvest = getMeta('last_harvest');
  const harvestErrors = Number(getMeta('last_harvest_errors')?.value || 0);
  const lastHarvest = harvest?.updated_at || null;
  const harvestAge = lastHarvest ? (Date.now() - new Date(lastHarvest + 'Z').getTime()) / 3600000 : null;
  const synthesis = getMeta('last_synthesis');
  const captureQueue = sessionCaptureQueueStatus();
  const hookErrors = lineCount(HOOK_ERROR_LOG);
  const reconcile = getMeta('last_reconcile');
  const reconcileError = getMeta('last_reconcile_error');
  const reindexRefusal = getMeta('last_reindex_refusal');

  const warnings = [];
  const rejected = rejectedCredentials(CLAUDE_AUTH_ERROR);
  if (rejected) {
    warnings.push(
      `Claude has rejected the KB's credentials since ${rejected.since} UTC (${rejected.failures} failed calls) — `
      + 'automatic capture, state notes and synthesis are stopped; '
      + (process.env.ANTHROPIC_API_KEY
        ? `ANTHROPIC_API_KEY is set (check ${join(KB_DIR, '.env')}) and overrides the claude login: replace or remove it, then restart the KB daemon`
        : "run 'claude' and sign in again"),
    );
  }
  // Both remedies are long-running and neither is free, so each says what it
  // costs and what it touches: nobody should run an unbounded command against
  // the store that holds everything on the strength of a one-word imperative.
  const growth = [
    backlogWarning({
      key: 'backlog_embeddings', count: docs - embedded, floor: 25, record: recordBacklog,
      message: (now, was) => `docs missing embeddings grew ${was} → ${now} — 'kb vault reindex' re-embeds locally (no model API) and writes to this graph`,
    }),
    backlogWarning({
      key: 'backlog_summaries', count: vaultFiles - summarized, floor: 50, record: recordBacklog,
      message: (now, was) => `notes missing summaries grew ${was} → ${now} — 'kb summarize' rewrites note frontmatter in the vault, ~11s and one model call per note (try --limit=N --dry-run first); the graph picks it up on the next reindex`,
    }),
    backlogWarning({
      key: 'hook_error_lines', count: hookErrors, floor: 0, minimumGrowth: 3, record: recordBacklog,
      message: (now, was) => `${now - was} new hook failures since the last briefing (${was} → ${now}) — check hook-errors.log`,
    }),
  ].filter(Boolean);
  warnings.push(...growth);
  // Every tolerance is one period plus slack (src/jobs.js), so a loop that
  // skips a single run is always reportable. Hand-picked numbers let the
  // harvest's grow to twice its period, which made one dead night invisible.
  const reindexAge = ageHours(reindex);
  if (reindexAge === null || reindexAge > STALE_AFTER.reindex) warnings.push(`reindex heartbeat ${reindexAge === null ? 'never recorded' : Math.round(reindexAge) + 'h old'} — check com.kb.reindex launchd job`);
  if (harvestAge === null || harvestAge > STALE_AFTER.harvest) warnings.push(`harvest ${harvestAge === null ? 'never ran' : Math.round(harvestAge) + 'h ago'} — check com.kb.harvest launchd job`);
  if (harvestErrors > 0) warnings.push(`last harvest had ${harvestErrors} extraction error${harvestErrors === 1 ? '' : 's'} — check harvest.err; failed sessions remain queued for retry`);
  if (captureQueue.failed > 0) warnings.push(`${captureQueue.failed} automatic session capture${captureQueue.failed === 1 ? '' : 's'} waiting on retry — check session-capture.log`);
  else if (captureQueue.oldestOverdueMs > 5 * 60 * 1000) warnings.push(`${captureQueue.due} automatic session capture${captureQueue.due === 1 ? '' : 's'} overdue — check the resident KB daemon`);
  const synthAge = ageHours(synthesis);
  if (synthAge === null || synthAge > STALE_AFTER.synthesis) warnings.push(`synthesis ${synthAge === null ? 'never recorded' : Math.round(synthAge / 24) + 'd ago'} — check com.kb.synthesis launchd job`);
  const reconcileAge = ageHours(reconcile);
  if (reconcileAge === null || reconcileAge > STALE_AFTER.reconcile) warnings.push(`reconcile heartbeat ${reconcileAge === null ? 'never recorded' : Math.round(reconcileAge) + 'h old'} — check com.kb.reconcile launchd job`);
  if (reconcileError?.value) warnings.push(`reconcile last failed: ${reconcileError.value}`);
  if (reindexRefusal?.value) {
    try {
      const refusal = JSON.parse(reindexRefusal.value);
      warnings.push(
        `vault reindex refused ${refusal.missing_count}/${refusal.existing_count} missing paths `
        + `(${refusal.reason}) — review vault-index-safety.jsonl`
      );
    } catch {
      warnings.push('vault reindex was refused — review vault-index-safety.jsonl');
    }
  }

  return {
    embeddings: `${embedded}/${docs}`,
    summaries: `${summarized}/${vaultFiles}`,
    detached_documents: detached,
    last_reindex: reindex?.updated_at || null,
    last_harvest: lastHarvest,
    last_synthesis: synthesis?.updated_at || null,
    last_reconcile: reconcile?.updated_at || null,
    session_capture_queue: captureQueue,
    ok: warnings.length === 0,
    warnings,
  };
}
