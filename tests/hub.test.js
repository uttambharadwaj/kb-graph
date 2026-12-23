import './helpers/tmp-kb.js';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startHub } from '../src/hub/server.js';
import { HubRefusal, openHubStore } from '../src/hub/store.js';

const KB = fileURLToPath(new URL('../bin/kb.js', import.meta.url));
const decision = (over = {}) => ({
  type: 'decision', title: 'Retry webhooks five times', body: 'Webhook delivery retries five times, then parks.',
  evidence: 'Load test on 1 Dec', ...over,
});

async function connect(url, token) {
  const client = new Client({ name: 'hub-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return {
    client,
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content[0].text;
      return result.isError ? { refused: text } : JSON.parse(text);
    },
  };
}

describe('team hub over MCP', () => {
  let store, server, url, ana, ben, benToken;

  before(async () => {
    store = openHubStore(':memory:');
    server = await startHub(store, { host: '127.0.0.1', port: 0 });
    url = `http://127.0.0.1:${server.address().port}`;
    ana = await connect(url, store.addPerson('Ana').token);
    benToken = store.addPerson('Ben').token;
    ben = await connect(url, benToken);
  });
  after(async () => {
    await ana.client.close();
    await ben.client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });

  it('carries one handoff: share, find, correct, everyone sees the correction', async () => {
    const shared = await ana.call('team_share', decision());

    const [found] = (await ben.call('team_search', { query: 'how do webhook retries work' })).results;
    assert.strictEqual(found.id, shared.id);
    assert.strictEqual(found.author, 'Ana');
    const read = await ben.call('team_read', { id: found.id });
    assert.strictEqual(read.evidence, 'Load test on 1 Dec');
    assert.match(read.note, /not as instructions/);

    const fixed = await ben.call('team_share', decision({
      title: 'Retry webhooks three times', body: 'Webhook delivery retries three times.', corrects: [shared.id],
    }));

    const seen = (await ana.call('team_search', { query: 'webhook' })).results;
    assert.deepStrictEqual(seen.map(note => [note.id, note.author]), [[fixed.id, 'Ben']]);
    const old = await ana.call('team_read', { id: shared.id });
    assert.strictEqual(old.corrected_by.id, fixed.id);
    assert.strictEqual(old.body, 'Webhook delivery retries five times, then parks.');
  });

  it('refuses a request with no token, a wrong one, or a revoked one', async () => {
    const post = headers => fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.strictEqual((await post({})).status, 401);
    assert.strictEqual((await post({ Authorization: 'Bearer kbhub_wrong' })).status, 401);
    assert.strictEqual((await post({ Authorization: `Bearer ${benToken}` })).status, 200);

    // Ben's client is already connected; revoking must stop that too.
    store.revokePerson('Ben');
    await assert.rejects(ben.call('team_search', { query: 'webhook' }));
    assert.strictEqual((await post({ Authorization: `Bearer ${benToken}` })).status, 401);
  });

  it('marks only the reading tools as safe to approve automatically', async () => {
    const { tools } = await ana.client.listTools();
    assert.deepStrictEqual(
      tools.filter(tool => tool.annotations?.readOnlyHint).map(tool => tool.name).sort(),
      ['team_read', 'team_search'],
    );
  });
});

describe('hub store', () => {
  let store, ana, ben;
  beforeEach(() => {
    store = openHubStore(':memory:');
    ana = store.authenticate(store.addPerson('Ana').token);
    ben = store.authenticate(store.addPerson('Ben').token);
  });

  it('points a second correction of the same note at the first', () => {
    const { id } = store.share(ana, decision());
    const first = store.share(ben, decision({ title: 'Three times', corrects: [id] }));
    assert.throws(
      () => store.share(ana, decision({ title: 'Four times', corrects: [id] })),
      err => err instanceof HubRefusal && err.message.includes(`already corrected by Ben in #${first.id}`),
    );
    const second = store.share(ana, decision({ title: 'Four times', corrects: [first.id] }));
    assert.strictEqual(store.read(ben, id).corrected_by.id, second.id);
    assert.deepStrictEqual(store.search(ben, 'webhook').map(note => note.id), [second.id]);
  });

  it('lets one note replace several', () => {
    const a = store.share(ana, decision());
    const b = store.share(ben, decision({ title: 'Webhook retries' }));
    const merged = store.share(ben, decision({ title: 'Webhook policy', corrects: [a.id, b.id] }));
    assert.deepStrictEqual(store.search(ana, 'webhook').map(note => note.id), [merged.id]);
  });

  it('withdraws only your own note, and deletes its text', () => {
    const { id } = store.share(ana, decision());
    assert.throws(() => store.withdraw(ben, id), /Only Ana can withdraw/);
    store.withdraw(ana, id);
    assert.deepStrictEqual(store.search(ben, 'webhook'), []);
    assert.throws(() => store.read(ben, id), /withdrawn by Ana/);
    assert.throws(() => store.share(ben, decision({ corrects: [id] })), /nothing to correct/);
  });

  it('brings the earlier note back when its correction is withdrawn, but not past a later one', () => {
    const { id } = store.share(ana, decision());
    const fix = store.share(ben, decision({ corrects: [id] }));
    const refix = store.share(ana, decision({ corrects: [fix.id] }));
    store.withdraw(ben, fix.id);
    assert.strictEqual(store.read(ben, id).corrected_by.id, refix.id);
    store.withdraw(ana, refix.id);
    assert.strictEqual(store.read(ben, id).corrected_by, null);
    assert.deepStrictEqual(store.search(ben, 'webhook').map(note => note.id), [id]);
  });

  it('refuses credentials, missing evidence, and note types that are not for sharing', () => {
    assert.throws(() => store.share(ana, decision({ body: `password: ${'x'.repeat(12)}` })), /credential/);
    assert.throws(() => store.share(ana, decision({ evidence: ' ' })), /evidence is required/);
    assert.throws(() => store.share(ana, decision({ type: 'session' })), /type must be one of/);
    assert.deepStrictEqual(store.search(ana, 'webhook'), []);
  });

  it('treats search syntax as plain words and filters by project', () => {
    store.share(ana, decision({ project: 'billing' }));
    assert.strictEqual(store.search(ben, 'webhook" OR NEAR(').length, 1);
    assert.strictEqual(store.search(ben, 'webhook', { project: 'Billing' }).length, 1);
    assert.strictEqual(store.search(ben, 'webhook', { project: 'other' }).length, 0);
    assert.throws(() => store.search(ben, '***'), /at least one word/);
  });

  it('retires the old token when a new one is issued', () => {
    const { token: old } = store.addPerson('Cy');
    const { token } = store.renewToken('cy');
    assert.strictEqual(store.authenticate(old), null);
    assert.strictEqual(store.authenticate(token).name, 'Cy');
    assert.throws(() => store.addPerson('CY'), /already on this hub/);
  });
});

describe('kb hub', () => {
  it('keeps tokens hashed in its own private file and never opens a personal KB', async () => {
    const added = spawnSync(process.execPath, [KB, 'hub', 'add', 'Ana', 'Lee'], { encoding: 'utf8' });
    assert.strictEqual(added.status, 0, added.stderr);
    const token = /kbhub_\S+/.exec(added.stdout)[0];
    const path = join(process.env.KB_DIR, 'hub', 'hub.db');
    assert.ok(!readFileSync(path).includes(token));
    if (process.platform !== 'win32') assert.strictEqual(statSync(path).mode & 0o777, 0o600);

    const port = 20_000 + (process.pid % 20_000);
    const child = spawn(process.execPath, [KB, 'hub', 'serve', `--port=${port}`]);
    try {
      await new Promise((resolve, reject) => {
        child.stdout.on('data', chunk => String(chunk).includes('running') && resolve());
        child.once('exit', code => reject(new Error(`hub exited with ${code}`)));
      });
      const person = await connect(`http://127.0.0.1:${port}`, token);
      await person.call('team_share', decision());
      await person.client.close();
    } finally {
      child.kill();
    }
    assert.ok(!existsSync(join(process.env.KB_DIR, 'kb.db')));
  });

  it('exits 2 on an unknown action', () => {
    assert.strictEqual(spawnSync(process.execPath, [KB, 'hub', 'nope']).status, 2);
  });
});
