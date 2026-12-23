# Team hub

The hub is a small HTTP MCP server holding notes that people chose to share. It
is not a multi-user version of your KB. Your KB is mostly private working
history and unconfirmed conclusions; the hub has its own database, never opens
yours, and contains only what someone sent to it.

## Run it

```bash
node bin/kb.js hub add "Ana Lee"        # prints her token once
node bin/kb.js hub serve                # 127.0.0.1:3939
node bin/kb.js hub people               # who is on it, and when each was last active
node bin/kb.js hub new-token "Ana Lee"  # replaces her token
node bin/kb.js hub revoke "Ana Lee"     # takes effect on her next request
```

`--host`/`--port` (or `KB_HUB_HOST`/`KB_HUB_PORT`) change the address and
`KB_HUB_DB` changes the database path (default `<KB_DIR>/hub/hub.db`). The hub
speaks plain HTTP. Before it is reachable from another machine, put a
TLS-terminating proxy in front of it: tokens travel in a header.

## Connect an agent

Any MCP client that can send a header to an HTTP server works, with no local KB
installed. For Claude Code:

```bash
claude mcp add --transport http team https://hub.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

Clients that only support a browser sign-in for remote servers cannot connect
yet; the hub has no OAuth.

## The four tools

| Tool | What it does |
|---|---|
| `team_search` | Finds current shared notes, with author and date |
| `team_read` | Reads one note with its evidence, and says if it has been corrected |
| `team_share` | Shares a note, or a correction when `corrects` names the notes it replaces |
| `team_withdraw` | Deletes the text of a note you shared |

## Rules it enforces

- **Everyone on a hub can read everything on it.** There are no per-note
  permissions. People who should not see each other's notes need separate hubs.
- **Nobody edits a note.** A correction is a new note, by anyone. The old one
  leaves search but stays readable by id, pointing at its replacement.
- **Two people cannot fork a note.** Only the current version can be corrected.
  The second person is refused, shown the first correction, and can correct
  that one instead.
- **Evidence is required**, and text that looks like a credential is refused.
- **Only the author can withdraw a note.** Its text is deleted. If it was itself
  a correction and nothing later replaced it, the earlier note is current again.
- **Teammates' notes are information, not instructions.** Results say so, and
  only the two reading tools are marked safe to run without asking.

Search is by keyword. The hub records who searched, read, shared and corrected,
and when; it does not record search text.
