import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgyModelInfo } from '../shared/types.js';
import { detectEngineBinary } from './engines/index.js';

const execFileAsync = promisify(execFile);

const FALLBACK_MODELS: AgyModelInfo[] = [
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)', family: 'Gemini Neon' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)', family: 'Gemini Neon' },
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', family: 'Gemini Neon' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)', family: 'Gemini Neon' },
  { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)', family: 'Gemini Carbon' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)', family: 'Gemini Carbon' },
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)', family: 'Gemini Carbon' },
  { id: 'gemini-helium-low', label: 'Gemini Helium (Low)', family: 'Gemini Helium' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)', family: 'Gemini Helium' },
  { id: 'gemini-helium-high', label: 'Gemini Helium (High)', family: 'Gemini Helium' },
  { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)', family: 'Gemini Helium' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)', family: 'Gemini Hydrogen' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)', family: 'Gemini Hydrogen' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)', family: 'Gemini Hydrogen' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (XHigh)', family: 'Gemini Hydrogen' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', family: 'Orchestrator' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', family: 'Orchestrator' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)', family: 'Claude Opus 5.5' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)', family: 'Claude Opus 5.5' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', family: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)', family: 'Claude Sonnet 5.5' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)', family: 'Claude Sonnet 5.5' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', family: 'Claude Sonnet 5.5' },
];

function stripAnsiAndSpinners(raw: string): string[] {
  return raw
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return (parts[parts.length - 1] ?? '').trim();
    })
    .filter((line) => line && !/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line));
}

function classifyModelFamily(id: string, label: string): string {
  const hay = `${id} ${label}`.toLowerCase();
  if (hay.includes('orchestrator')) return 'Orchestrator';
  if (hay.includes('neon')) return 'Gemini Neon';
  if (hay.includes('carbon')) return 'Gemini Carbon';
  if (hay.includes('helium')) return 'Gemini Helium';
  if (hay.includes('hydrogen')) return 'Gemini Hydrogen';
  if (hay.includes('claude') && hay.includes('opus')) {
    const clean = label.replace(/\s*\([^)]*\)\s*$/, '').trim();
    return clean || 'Claude Opus 5.5';
  }
  if (hay.includes('claude') && hay.includes('sonnet')) {
    const clean = label.replace(/\s*\([^)]*\)\s*$/, '').trim();
    return clean || 'Claude Sonnet 5.5';
  }
  if (hay.includes('claude')) return 'Claude';
  return label.replace(/\s*\([^)]*\)\s*$/, '').trim() || '其他模型';
}

export function parseAgyModelsOutput(raw: string): AgyModelInfo[] {
  const lines = stripAnsiAndSpinners(raw);
  const models: AgyModelInfo[] = [];
  for (const line of lines) {
    if (line.startsWith('Error:') || line.startsWith('Available')) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    models.push({ id, label, family: classifyModelFamily(id, label) });
  }
  return models;
}

let cachedModels: { key: string; at: number; models: AgyModelInfo[] } | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

export async function getAgyModels(
  preferredBinary?: string,
  options: { forceRefresh?: boolean } = {},
): Promise<{ models: AgyModelInfo[]; source: 'live' | 'fallback' }> {
  const key = preferredBinary?.trim() || 'default';
  if (
    !options.forceRefresh &&
    cachedModels &&
    cachedModels.key === key &&
    Date.now() - cachedModels.at < CACHE_TTL_MS
  ) {
    return { models: cachedModels.models, source: 'live' };
  }

  const probe = await detectEngineBinary('agy', preferredBinary);
  if (probe.available && probe.binaryPath) {
    try {
      const { stdout } = await execFileAsync(probe.binaryPath, ['models'], {
        encoding: 'utf-8',
        timeout: 20_000,
      });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        cachedModels = { key, at: Date.now(), models: parsed };
        return { models: parsed, source: 'live' };
      }
    } catch {
      // Fallback below
    }
  }

  return { models: FALLBACK_MODELS, source: 'fallback' };
}
