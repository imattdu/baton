import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type BrowserOpenFlag = 'auto' | 'open' | 'no-open';

export interface ParsedCliArgs {
  port: number;
  portExplicit: boolean;
  host: string;
  dbPath?: string;
  openFlag: BrowserOpenFlag;
  help: boolean;
  version: boolean;
}

export type ListenPortResolution =
  | { status: 'ready'; port: number; fallbackFrom?: number }
  | { status: 'already_running'; port: number; url: string; browserUrl: string };

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function resolveModuleFilePath(metaUrl: string): string {
  const filePath = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

export function readPackageVersion(metaUrl: string, fallback = '0.2.0'): string {
  try {
    const here = path.dirname(resolveModuleFilePath(metaUrl));
    const pkgPath = path.resolve(here, '..', '..', 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof raw.version === 'string' && raw.version.trim()) {
      return raw.version.trim();
    }
  } catch {
    // Fall back when package.json is unavailable
  }
  return fallback;
}

export function resolveWebDistDir(metaUrl: string): string {
  const here = path.dirname(resolveModuleFilePath(metaUrl));
  return path.resolve(here, '..', '..', 'dist', 'web');
}

export function formatHttpUrl(
  host: string,
  port: number,
  options?: { forBrowser?: boolean },
): string {
  let targetHost = host;
  if (options?.forBrowser && (host === '0.0.0.0' || host === '::' || host === '[::]')) {
    targetHost = '127.0.0.1';
  }
  if (targetHost.includes(':') && !targetHost.startsWith('[')) {
    return `http://[${targetHost}]:${port}`;
  }
  return `http://${targetHost}:${port}`;
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false' && normalized !== 'no';
}

export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedCliArgs {
  let port = Number(env.PORT || '3456');
  let portExplicit = Boolean(env.PORT && env.PORT.trim());
  let host = env.HOST || '127.0.0.1';
  let dbPath = env.BATON_DB || env.AGENT_RELAY_DB || env.AGENT_INBOX_DB || undefined;
  let openFlag: BrowserOpenFlag = 'auto';
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--no-open') {
      openFlag = 'no-open';
    } else if (arg === '--open') {
      openFlag = 'open';
    } else if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      port = Number(argv[i + 1]);
      portExplicit = true;
      i += 1;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[i + 1];
      i += 1;
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[i + 1];
      i += 1;
    }
  }

  if (!help && !version && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`Invalid --port value: ${port} (expected integer 1-65535)`);
  }

  return { port, portExplicit, host, dbPath, openFlag, help, version };
}

export function shouldAutoOpenBrowser(options: {
  host: string;
  openFlag: BrowserOpenFlag;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): boolean {
  const { host, openFlag, env = process.env, platform = process.platform } = options;
  if (openFlag === 'no-open') return false;
  if (openFlag === 'open') return true;
  if (isTruthyEnv(env.BATON_NO_OPEN)) return false;
  if (!isLoopbackHost(host)) return false;
  if (isTruthyEnv(env.CI)) return false;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return true;
}

export function buildBrowserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === 'darwin') {
    return { command: 'open', args: [url] };
  }
  if (platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'start', '', url] };
  }
  return { command: 'xdg-open', args: [url] };
}

export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  const { command, args } = buildBrowserOpenCommand(url, platform);
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {
      // Ignore missing browser opener binaries in headless environments
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function isPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const tester = net.createServer();
    tester.unref();
    tester.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolve(false);
        return;
      }
      reject(err);
    });
    tester.once('listening', () => {
      tester.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(true);
      });
    });
    tester.listen(port, host);
  });
}

export async function probeExistingBaton(
  host: string,
  port: number,
  timeoutMs = 800,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const baseUrl = formatHttpUrl(host, port, { forBrowser: true });
  try {
    const res = await fetchImpl(`${baseUrl}/api/auth/status`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as {
        app?: unknown;
        authRequired?: unknown;
        authenticated?: unknown;
      } | null;
      if (body?.app === 'baton') {
        return true;
      }
      if (
        body &&
        typeof body.authRequired === 'boolean' &&
        typeof body.authenticated === 'boolean'
      ) {
        const healthRes = await fetchImpl(`${baseUrl}/api/health`, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (healthRes.ok) {
          const health = (await healthRes.json().catch(() => null)) as {
            ok?: unknown;
            runtime?: { engines?: unknown };
          } | null;
          if (health?.ok === true && Array.isArray(health.runtime?.engines)) {
            return true;
          }
        }
      }
    }
  } catch {
    // Non-HTTP service, timeout, or connection refused
  }
  return false;
}

export async function resolveListenPort(options: {
  host: string;
  requestedPort: number;
  portExplicit: boolean;
  maxAttempts?: number;
  checkPort?: (host: string, port: number) => Promise<boolean>;
  probeBaton?: (host: string, port: number) => Promise<boolean>;
}): Promise<ListenPortResolution> {
  const {
    host,
    requestedPort,
    portExplicit,
    maxAttempts = 20,
    checkPort = isPortAvailable,
    probeBaton = probeExistingBaton,
  } = options;

  const attempts = portExplicit ? 1 : Math.max(1, maxAttempts);
  const lastPort = Math.min(65535, requestedPort + attempts - 1);

  for (let candidate = requestedPort; candidate <= lastPort; candidate += 1) {
    if (await checkPort(host, candidate)) {
      return {
        status: 'ready',
        port: candidate,
        fallbackFrom: candidate !== requestedPort ? requestedPort : undefined,
      };
    }

    const isBaton = await probeBaton(host, candidate);
    const url = formatHttpUrl(host, candidate);
    const browserUrl = formatHttpUrl(host, candidate, { forBrowser: true });
    if (isBaton) {
      if (portExplicit) {
        throw new Error(
          `Port ${candidate} is already in use by a running Baton instance (${url}). Use --port <number> to run another instance.`,
        );
      }
      return {
        status: 'already_running',
        port: candidate,
        url,
        browserUrl,
      };
    }

    if (portExplicit) {
      throw new Error(
        `Port ${candidate} is already in use. Choose another port with --port <number>.`,
      );
    }
  }

  throw new Error(
    `Ports ${requestedPort}-${lastPort} are all in use. Specify an available port with --port <number>.`,
  );
}
