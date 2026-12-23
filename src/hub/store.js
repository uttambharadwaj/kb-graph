// The team hub's store: notes people chose to share, and who may read them.
//
// It is a separate database from anyone's own KB and never opens one, so a
// hub cannot leak what was not shared to it. There is one copy of each note,
// here, which is what makes corrections simple: only a current note can be
// corrected, inside one transaction, so the second of two people correcting
// the same note is shown the first correction instead of forking it.
import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'crypto';
import { chmodSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { redactSecrets } from '../capture/terminal.js';

// Session and state notes are one person's working record, not a claim that
// someone else can act on, so there is no type for them here.
export const NOTE_TYPES = ['decision', 'lesson', 'workflow', 'fix', 'research'];
export const LIMITS = Object.freeze({ title: 200, body: 64_000, evidence: 4_000, results: 25 });

const TOKEN_PREFIX = 'kbhub_';
const SNIPPET_TOKENS = 24;

// A refusal the caller can act on, as opposed to a fault in the hub.
export class HubRefusal extends Error {}

const hashToken = token => createHash('sha256').update(token).digest('hex');
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    token_hash TEXT UNIQUE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author_id INTEGER NOT NULL REFERENCES people(id),
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    evidence TEXT NOT NULL,
    project TEXT,
    created_at TEXT NOT NULL,
    withdrawn_at TEXT
  );
  CREATE TABLE IF NOT EXISTS corrections (
    note_id INTEGER NOT NULL REFERENCES notes(id),
    corrects_id INTEGER NOT NULL REFERENCES notes(id),
    PRIMARY KEY (note_id, corrects_id)
  );
  CREATE INDEX IF NOT EXISTS idx_corrections_target ON corrections(corrects_id);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    person_id INTEGER NOT NULL REFERENCES people(id),
    action TEXT NOT NULL,
    note_id INTEGER REFERENCES notes(id)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
    title, body, project, tokenize = 'porter unicode61'
  );
`;

// Every note that corrects this one, directly or through another correction.
const DESCENDANTS = `
  WITH RECURSIVE later(id) AS (
    SELECT note_id FROM corrections WHERE corrects_id = ?
    UNION
    SELECT c.note_id FROM corrections c JOIN later ON c.corrects_id = later.id
  )
  SELECT n.id FROM later JOIN notes n ON n.id = later.id
  WHERE n.withdrawn_at IS NULL ORDER BY n.id DESC LIMIT 1
`;

export function openHubStore(path, { now = () => new Date().toISOString() } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // Withdrawing a note must remove its text, not leave it in free pages.
  db.pragma('secure_delete = ON');
  db.exec(SCHEMA);

  const noteRow = db.prepare(`
    SELECT n.*, p.name AS author FROM notes n JOIN people p ON p.id = n.author_id WHERE n.id = ?
  `);
  const latestCorrection = db.prepare(DESCENDANTS).pluck();
  const record = (person, action, noteId = null) => db.prepare(
    'INSERT INTO events (at, person_id, action, note_id) VALUES (?, ?, ?, ?)',
  ).run(now(), person.id, action, noteId);

  function requireNote(id) {
    const note = noteRow.get(id);
    if (!note) throw new HubRefusal(`There is no shared note #${id}.`);
    return note;
  }

  function issueToken(name, save) {
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    save(hashToken(token));
    return { name, token };
  }

  function addPerson(rawName) {
    const name = oneLine(rawName);
    if (!name) throw new HubRefusal('A person needs a name.');
    if (db.prepare('SELECT 1 FROM people WHERE name = ?').get(name)) {
      throw new HubRefusal(`${name} is already on this hub.`);
    }
    return issueToken(name, hash => db.prepare(
      'INSERT INTO people (name, token_hash, created_at) VALUES (?, ?, ?)',
    ).run(name, hash, now()));
  }

  function requirePerson(rawName) {
    const person = db.prepare('SELECT * FROM people WHERE name = ?').get(oneLine(rawName));
    if (!person) throw new HubRefusal(`${oneLine(rawName) || 'That person'} is not on this hub.`);
    return person;
  }

  // Replaces the old token, so it is also the answer to a leaked one.
  function renewToken(rawName) {
    const person = requirePerson(rawName);
    return issueToken(person.name, hash => db.prepare(
      'UPDATE people SET token_hash = ? WHERE id = ?',
    ).run(hash, person.id));
  }

  // The person's notes stay, still under their name.
  function revokePerson(rawName) {
    const person = requirePerson(rawName);
    db.prepare('UPDATE people SET token_hash = NULL WHERE id = ?').run(person.id);
    return { name: person.name };
  }

  const listPeople = () => db.prepare(`
    SELECT p.name, p.token_hash IS NOT NULL AS active,
      (SELECT COUNT(*) FROM notes n WHERE n.author_id = p.id AND n.withdrawn_at IS NULL) AS notes,
      (SELECT MAX(at) FROM events e WHERE e.person_id = p.id) AS last_active
    FROM people p ORDER BY p.name
  `).all().map(row => ({ ...row, active: Boolean(row.active) }));

  function authenticate(token) {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return null;
    return db.prepare('SELECT id, name FROM people WHERE token_hash = ?').get(hashToken(token)) ?? null;
  }

  const share = db.transaction((person, input) => {
    const note = {
      type: input.type,
      title: oneLine(input.title),
      body: String(input.body ?? '').trim(),
      evidence: String(input.evidence ?? '').trim(),
      project: oneLine(input.project) || null,
    };
    if (!NOTE_TYPES.includes(note.type)) throw new HubRefusal(`type must be one of: ${NOTE_TYPES.join(', ')}.`);
    for (const field of ['title', 'body', 'evidence']) {
      if (!note[field]) throw new HubRefusal(`${field} is required.`);
      if (note[field].length > LIMITS[field]) throw new HubRefusal(`${field} is over ${LIMITS[field]} characters.`);
    }
    for (const [field, value] of Object.entries(note)) {
      if (value && redactSecrets(value) !== value) {
        throw new HubRefusal(`The ${field} looks like it contains a credential. Nothing was shared. Remove it and share again.`);
      }
    }

    const corrects = [...new Set(input.corrects ?? [])];
    for (const id of corrects) {
      const target = requireNote(id);
      const later = latestCorrection.get(id);
      if (later) {
        const current = noteRow.get(later);
        throw new HubRefusal(
          `#${id} was already corrected by ${current.author} in #${later} ("${current.title}"). Nothing was shared. `
          + `Read #${later}; if it is still wrong, correct #${later} instead.`,
        );
      }
      if (target.withdrawn_at) throw new HubRefusal(`#${id} was withdrawn by ${target.author}, so there is nothing to correct.`);
    }

    const id = Number(db.prepare(`
      INSERT INTO notes (author_id, type, title, body, evidence, project, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(person.id, note.type, note.title, note.body, note.evidence, note.project, now()).lastInsertRowid);
    db.prepare('INSERT INTO notes_fts (rowid, title, body, project) VALUES (?, ?, ?, ?)')
      .run(id, note.title, note.body, note.project);
    for (const target of corrects) {
      db.prepare('INSERT INTO corrections (note_id, corrects_id) VALUES (?, ?)').run(id, target);
    }
    record(person, corrects.length ? 'correct' : 'share', id);
    return { id, corrects };
  });

  const withdraw = db.transaction((person, id) => {
    const note = requireNote(id);
    if (note.author_id !== person.id) {
      throw new HubRefusal(`Only ${note.author} can withdraw #${id}. If it is wrong, share a correction instead.`);
    }
    if (note.withdrawn_at) throw new HubRefusal(`#${id} is already withdrawn.`);
    db.prepare("UPDATE notes SET withdrawn_at = ?, title = '', body = '', evidence = '', project = NULL WHERE id = ?")
      .run(now(), id);
    db.prepare('DELETE FROM notes_fts WHERE rowid = ?').run(id);
    record(person, 'withdraw', id);
    return { id };
  });

  function read(person, id) {
    const { author_id: _author, ...note } = requireNote(id);
    if (note.withdrawn_at) throw new HubRefusal(`#${id} was withdrawn by ${note.author}.`);
    const later = latestCorrection.get(id);
    const current = later && noteRow.get(later);
    record(person, 'read', id);
    return {
      ...note,
      corrects: db.prepare('SELECT corrects_id FROM corrections WHERE note_id = ? ORDER BY corrects_id').pluck().all(id),
      corrected_by: current ? { id: later, title: current.title, author: current.author, created_at: current.created_at } : null,
    };
  }

  const searchRows = db.prepare(`
    SELECT n.id, n.type, n.title, n.project, n.created_at, p.name AS author,
      snippet(notes_fts, 1, '', '', '…', ${SNIPPET_TOKENS}) AS excerpt
    FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid JOIN people p ON p.id = n.author_id
    WHERE notes_fts MATCH ? AND (? IS NULL OR n.project = ? COLLATE NOCASE)
    ORDER BY bm25(notes_fts, 4.0, 1.0, 2.0), n.id DESC
  `);

  // Only current notes come back: a corrected one is reachable by its id, from
  // the correction, but never offered as an answer.
  function search(person, query, { project = null, limit = 10 } = {}) {
    // Quoting each word keeps FTS5 operators in a question from being syntax.
    const words = String(query).match(/[\p{L}\p{N}]+/gu) ?? [];
    if (!words.length) throw new HubRefusal('Search needs at least one word.');
    const quoted = words.map(word => `"${word}"`);
    const cap = Math.min(limit, LIMITS.results);
    const find = expression => {
      const found = [];
      for (const row of searchRows.iterate(expression, project, project)) {
        if (latestCorrection.get(row.id)) continue;
        found.push(row);
        if (found.length === cap) break;
      }
      return found;
    };
    let results = find(quoted.join(' AND '));
    if (!results.length && quoted.length > 1) results = find(quoted.join(' OR '));
    record(person, 'search');
    return results;
  }

  return {
    addPerson, renewToken, revokePerson, listPeople, authenticate,
    share, withdraw, read, search,
    close: () => db.close(),
  };
}
