import { join } from 'path';
import { formatHttpServerUrl, resolveHttpHost, resolveHttpPort } from '../http-bind.js';
import { startHub } from '../hub/server.js';
import { openHubStore } from '../hub/store.js';
import { KB_DIR } from '../paths.js';
import { UsageError, readFlagValue } from './flags.js';

const DEFAULT_HUB_PORT = 3939;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export const hubDbPath = () => process.env.KB_HUB_DB || join(KB_DIR, 'hub', 'hub.db');

const printToken = ({ name, token }) => {
  console.log(`${name}'s token (shown once, only its hash is kept):\n\n  ${token}\n`);
  console.log('They add the hub to their agent as an HTTP MCP server at <hub address>/mcp, with the header');
  console.log('Authorization: Bearer <token>');
};

async function serve(args, store) {
  const bind = {
    host: resolveHttpHost(readFlagValue(args, '--host') || process.env.KB_HUB_HOST),
    port: resolveHttpPort(readFlagValue(args, '--port') || process.env.KB_HUB_PORT || DEFAULT_HUB_PORT),
  };
  const server = await startHub(store, bind);
  console.log(`Team hub running at ${formatHttpServerUrl(bind)}/mcp`);
  if (!LOOPBACK.has(bind.host)) {
    console.log('It is reachable from other machines and speaks plain HTTP: put a TLS proxy in front, or tokens can be read in transit.');
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.close(() => { store.close(); process.exit(0); });
      server.closeAllConnections();
    });
  }
}

export async function runHubCli(args) {
  const [action, ...rest] = args;
  const name = rest.filter(arg => !arg.startsWith('--')).join(' ');
  const actions = {
    serve: store => serve(rest, store),
    add: store => printToken(store.addPerson(name)),
    'new-token': store => printToken(store.renewToken(name)),
    revoke: store => console.log(`${store.revokePerson(name).name} can no longer sign in. Their notes stay.`),
    people: store => console.log(JSON.stringify(store.listPeople(), null, 2)),
  };
  if (!Object.hasOwn(actions, action ?? '')) {
    throw new UsageError(`kb hub needs one of: ${Object.keys(actions).join(', ')}`);
  }
  const store = openHubStore(hubDbPath());
  await actions[action](store);
  if (action !== 'serve') store.close();
}
