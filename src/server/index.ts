#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { InboxDatabase } from './db.js';
import { importLegacyAgyNotifyConfig } from './projects.js';
import { createApp } from './app.js';

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

const CLI_VERSION = '0.2.0';

function printHelp(): void {
  console.log(`
Baton v${CLI_VERSION} — Local-First Multi-Agent Async Orchestrator & Workspace

Usage:
  baton [options]

Options:
  -p, --port <number>   HTTP server port (default: 3456, or PORT env)
  --host <address>      Bind host (default: 127.0.0.1, or HOST env)
  --db <path>           SQLite database file path (or BATON_DB env)
  -v, --version         Show version number
  -h, --help            Show this help message

Environment:
  BATON_TOKEN           Required access token when binding non-loopback hosts
  BATON_DB              Custom SQLite database path (default: ~/.config/baton/baton.db)
`);
}

function parseArgs(argv: string[]): { port: number; host: string; dbPath?: string } {
  let port = Number(process.env.PORT || '3456');
  let host = process.env.HOST || '127.0.0.1';
  let dbPath =
    process.env.BATON_DB || process.env.AGENT_RELAY_DB || process.env.AGENT_INBOX_DB || undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (arg === '--version' || arg === '-v') {
      console.log(`baton v${CLI_VERSION}`);
      process.exit(0);
    } else if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[i + 1];
      i += 1;
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[i + 1];
      i += 1;
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid --port value: ${port} (expected integer 1-65535)`);
    process.exit(1);
  }
  return { port, host, dbPath };
}

const { port, host, dbPath } = parseArgs(process.argv.slice(2));
const apiToken =
  (process.env.BATON_TOKEN || process.env.AGENT_RELAY_TOKEN || process.env.AGENT_INBOX_TOKEN)?.trim() ||
  undefined;
if (!isLoopbackHost(host) && !apiToken) {
  console.error(
    `Refusing to bind non-loopback host (${host}) without BATON_TOKEN set for authentication.`,
  );
  process.exit(1);
}

const db = new InboxDatabase(dbPath);
const recovered = db.recoverStaleRuns();
importLegacyAgyNotifyConfig(db);

const here = path.dirname(fileURLToPath(import.meta.url));
const webDistDir = path.resolve(here, '..', '..', 'dist', 'web');
const { app, engine, closeAllStreams, startServices, stopServices, getRuntimeInfo } = createApp(
  db,
  webDistDir,
  { apiToken },
);

const server = serve({ fetch: app.fetch, port, hostname: host }, async (info) => {
  const url = `http://${host}:${info.port}`;
  const runtime = await getRuntimeInfo();
  const availEngines = runtime.engines
    .filter((e) => e.available && e.engine !== 'mock')
    .map((e) => `${e.engine}${e.version ? ` (${e.version})` : ''}`)
    .join(', ');

  console.log(`\n  Baton v0.2 running at ${url}`);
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

  engine.drainReadyQueue();
  await startServices();
});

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
