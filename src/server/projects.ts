import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectRecord } from '../shared/types.js';
import type { InboxDatabase } from './db.js';

const execFileAsync = promisify(execFile);

const NATIVE_PICKER_JXA = `
ObjC.import("AppKit");
ObjC.import("Foundation");

const app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);

const panel = $.NSOpenPanel.openPanel;
panel.canChooseFiles = false;
panel.canChooseDirectories = true;
panel.allowsMultipleSelection = true;
panel.canCreateDirectories = true;
panel.prompt = $("绑定所选目录");
panel.message = $("选择一个或多个项目文件夹（按住 ⌘ 可多选）");

const env = $.NSProcessInfo.processInfo.environment;
const defaultDirObj = env.objectForKey($("AGENT_INBOX_DEFAULT_DIR"));
if (defaultDirObj && !defaultDirObj.isNil()) {
  const defaultDir = ObjC.unwrap(defaultDirObj);
  if (defaultDir) {
    panel.directoryURL = $.NSURL.fileURLWithPath($(defaultDir));
  }
}

app.activateIgnoringOtherApps(true);
const response = panel.runModal;

if (response !== $.NSModalResponseOK) {
  JSON.stringify({ cancelled: true, paths: [] });
} else {
  const urls = panel.URLs;
  const paths = [];
  for (let i = 0; i < urls.count; i++) {
    const p = ObjC.unwrap(urls.objectAtIndex(i).path);
    if (p) paths.push(p);
  }
  JSON.stringify({ cancelled: false, paths });
}
`.trim();

export interface PickedFolder {
  path: string;
  name: string;
  isGitRepo: boolean;
}

export async function openNativeFolderPicker(defaultDir?: string): Promise<{
  supported: boolean;
  cancelled?: boolean;
  folders?: PickedFolder[];
}> {
  if (process.platform !== 'darwin') {
    return { supported: false };
  }

  let initialDir = os.homedir();
  if (defaultDir?.trim()) {
    const expanded = expandHome(defaultDir);
    if (fs.existsSync(expanded) && fs.statSync(expanded).isDirectory()) {
      initialDir = expanded;
    }
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      'osascript',
      ['-l', 'JavaScript', '-e', NATIVE_PICKER_JXA],
      {
        timeout: 120_000,
        env: { ...process.env, AGENT_INBOX_DEFAULT_DIR: initialDir },
      },
    );

    const lines = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const lastLine = lines[lines.length - 1] || '';
    const parsed = JSON.parse(lastLine) as { cancelled?: boolean; paths?: string[] };

    if (parsed.cancelled && stderr && stderr.includes('com.apple.view-bridge')) {
      throw new Error('当前服务运行在受限沙箱中无法弹出 Finder，请在终端执行 npm start 启动。');
    }

    if (parsed.cancelled || !Array.isArray(parsed.paths) || parsed.paths.length === 0) {
      return { supported: true, cancelled: true, folders: [] };
    }

    return {
      supported: true,
      cancelled: false,
      folders: parsed.paths.map((rawPath) => {
        const cleaned = rawPath.replace(/\/+$/, '') || rawPath;
        return {
          path: cleaned,
          name: path.basename(cleaned),
          isGitRepo: fs.existsSync(path.join(cleaned, '.git')),
        };
      }),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('User canceled') || msg.includes('-128')) {
      return { supported: true, cancelled: true, folders: [] };
    }
    throw new Error(msg.includes('沙箱') ? msg : `无法打开 Finder 选框：${msg || '权限受限'}`);
  }
}

export function expandHome(inputPath: string): string {
  return path.resolve(inputPath.replace(/^~(?=$|\/)/, os.homedir()));
}

export function sanitizeProjectSlug(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    /[/\\<>:"|?*\0]/.test(trimmed)
  ) {
    throw new Error(`项目名称不合法（不能包含路径分隔符或特殊字符）：${name}`);
  }
  return trimmed;
}

export function resolveSafeNewProjectPath(rootDir: string, projectName: string): {
  slug: string;
  targetDir: string;
} {
  const slug = sanitizeProjectSlug(projectName);
  const resolvedRoot = expandHome(rootDir);
  const targetDir = path.resolve(resolvedRoot, slug);
  const rel = path.relative(resolvedRoot, targetDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`目标目录超出工作区根目录范围：${projectName}`);
  }
  return { slug, targetDir };
}

export function importLegacyAgyNotifyConfig(db: InboxDatabase): void {
  const existingProjects = db.listProjects();
  const legacyProjectsPath = path.join(os.homedir(), '.config', 'agy-notify', 'projects.json');

  if (existingProjects.length === 0 && fs.existsSync(legacyProjectsPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(legacyProjectsPath, 'utf-8')) as Record<string, string>;
      const defaultIds = db.listAgents().map((a) => a.id);
      for (const [name, dir] of Object.entries(raw)) {
        if (name && typeof dir === 'string' && dir.trim()) {
          db.upsertProject(name, dir, { agentIds: defaultIds });
        }
      }
    } catch {
      // Ignore malformed optional legacy config
    }
  }

  const legacySlackPath = path.join(os.homedir(), '.config', 'agy-notify', 'slack.env');
  if (!db.hasSetting('defaultProjectRoot') && fs.existsSync(legacySlackPath)) {
    try {
      const lines = fs.readFileSync(legacySlackPath, 'utf-8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
        const [k, ...rest] = trimmed.split('=');
        const v = rest.join('=').trim().replace(/^["']|["']$/g, '');
        if (k.trim() === 'NEW_PROJECT_ROOT' && v) {
          db.updateSettings({ defaultProjectRoot: v });
        }
      }
    } catch {
      // Ignore optional legacy env file
    }
  }
}

export function createProjectDirectory(
  rootDir: string,
  projectName: string,
  db: InboxDatabase,
  agentIds?: string[],
): ProjectRecord {
  const { slug, targetDir } = resolveSafeNewProjectPath(rootDir, projectName);
  fs.mkdirSync(targetDir, { recursive: true });
  return db.upsertProject(slug, targetDir, {
    allowPathOverwrite: false,
    agentIds: agentIds ?? db.listAgents().map((a) => a.id),
  });
}
