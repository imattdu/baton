#!/usr/bin/env node
import { createAdaptorServer } from '@hono/node-server';
import { createApp } from './app.js';
import {
  formatHttpUrl,
  isLoopbackHost,
  openBrowser,
  parseCliArgs,
  readPackageVersion,
  resolveListenPort,
  resolveWebDistDir,
  shouldAutoOpenBrowser,
} from './cli.js';
import { InboxDatabase } from './db.js';
import { importLegacyAgyNotifyConfig } from './projects.js';

const CLI_VERSION = readPackageVersion(import.meta.url);

function printHelp(): void {
  console.log(`
Baton v${CLI_VERSION} — Local-First Multi-Agent Async Orchestrator & Workspace

Usage:
  baton [options]
  npx @imattdu/baton [options]

Options:
  -p, --port <number>   HTTP server port (default: 3456, or PORT env; auto-increments if busy)
  --host <address>      Bind host (default: 127.0.0.1, or HOST env)
  --db <path>           SQLite database file path (or BATON_DB env)
  --open                Force opening browser automatically on startup
  --no-open             Do not open browser automatically on startup
  -v, --version         Show version number
  -h, --help            Show this help message

Environment:
  BATON_TOKEN           Required access token when binding non-loopback hosts
  BATON_DB              Custom SQLite database path (default: ~/.config/baton/baton.db)
  BATON_NO_OPEN         Set to 1 to disable opening browser automatically
`);
}

let parsedArgs;
try {
  parsedArgs = parseCliArgs(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

if (parsedArgs.help) {
  printHelp();
  process.exit(0);
}

if (parsedArgs.version) {
  console.log(`baton v${CLI_VERSION}`);
  process.exit(0);
}

const { port: requestedPort, portExplicit, host, dbPath, openFlag } = parsedArgs;
const apiToken =
  (process.env.BATON_TOKEN || process.env.AGENT_RELAY_TOKEN || process.env.AGENT_INBOX_TOKEN)?.trim() ||
  undefined;
if (!isLoopbackHost(host) && !apiToken) {
  console.error(
    `Refusing to bind non-loopback host (${host}) without BATON_TOKEN set for authentication.`,
  );
  process.exit(1);
}

let portResolution;
try {
  portResolution = await resolveListenPort({
    host,
    requestedPort,
    portExplicit,
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

if (portResolution.status === 'already_running') {
  console.log(`\n  Baton is already running at ${portResolution.url}\n`);
  if (shouldAutoOpenBrowser({ host, openFlag })) {
    openBrowser(portResolution.browserUrl);
  }
  process.exit(0);
}

const activePort = portResolution.port;
const db = new InboxDatabase(dbPath);
const recovered = db.recoverStaleRuns();
importLegacyAgyNotifyConfig(db);

const webDistDir = resolveWebDistDir(import.meta.url);
const { app, engine, closeAllStreams, startServices, stopServices, getRuntimeInfo } = createApp(
  db,
  webDistDir,
  { apiToken },
);

const server = createAdaptorServer({ fetch: app.fetch, hostname: host });

try {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(activePort, host);
  });
} catch (err) {
  db.close();
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EADDRINUSE') {
    console.error(
      `Port ${activePort} became busy during startup. Please retry or pass --port <number>.`,
    );
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exit(1);
}

const addr = server.address();
const boundPort = typeof addr === 'object' && addr ? addr.port : activePort;
const url = formatHttpUrl(host, boundPort);
const browserUrl = formatHttpUrl(host, boundPort, { forBrowser: true });
const runtime = await getRuntimeInfo();
const availEngines = runtime.engines
  .filter((e) => e.available && e.engine !== 'mock')
  .map((e) => `${e.engine}${e.version ? ` (${e.version})` : ''}`)
  .join(', ');

if (portResolution.fallbackFrom !== undefined) {
  console.log(
    `\n  Port ${portResolution.fallbackFrom} is in use by another process; using ${boundPort} instead.`,
  );
  console.log(`  Baton v${CLI_VERSION} running at ${url}`);
} else {
  console.log(`\n  Baton v${CLI_VERSION} running at ${url}`);
}
console.log(`  Database: ${db.dbPath}`);
console.log(`  Engines:  ${availEngines || 'mock only'}`);
console.log(
  `  Notion:   ${runtime.source.enabled ? (runtime.source.configured ? 'enabled' : 'missing credentials') : 'disabled'}`,
);
console.log(
  `  Slack:    ${runtime.bot.enabled ? (runtime.bot.configured ? 'socket mode starting…' : 'missing tokens') : 'disabled'}`,
);
if (recovered > 0) {
  console.log(`  Recovered ${recovered} stale running lock(s) from previous shutdown.`);
}
console.log('');

if (shouldAutoOpenBrowser({ host, openFlag })) {
  openBrowser(browserUrl);
}

engine.drainReadyQueue();
await startServices();

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  const forceTimer = setTimeout(() => {
    try {
      db.close();
    } finally {
      process.exit(0);
    }
  }, 4500);
  forceTimer.unref();

  stopServices();
  closeAllStreams();
  if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  const serverClosed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  await Promise.allSettled([serverClosed, engine.shutdownAll(2800)]);
  clearTimeout(forceTimer);
  db.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
