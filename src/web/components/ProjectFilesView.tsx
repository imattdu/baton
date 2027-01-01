import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectFileEntry, ProjectRecord } from '../../shared/types.js';
import {
  type DeliverableTextPreview,
  buildProjectFileUrl,
  createProjectEntry,
  deleteProjectEntry,
  fetchProjectFileTextPreview,
  fetchProjectFiles,
  renameProjectEntry,
  saveProjectFile,
  uploadProjectFiles,
} from '../api.js';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  ExpandIcon,
  FilePlusIcon,
  FileTextIcon,
  FilmIcon,
  FolderIcon,
  FolderPlusIcon,
  ImageIcon,
  RefreshIcon,
  SaveIcon,
  SearchIcon,
  TrashIcon,
  UploadIcon,
} from './Icons.js';
import { MarkdownContent } from './MarkdownContent.js';

interface ProjectFilesViewProps {
  projects: ProjectRecord[];
  initialProjectName?: string | null;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
  onGoProjectsTab?: () => void;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function shortenHome(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '' : relPath.slice(0, idx);
}

function renderFileGlyph(entry: ProjectFileEntry) {
  if (entry.kind === 'dir') {
    return <FolderIcon className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--text-secondary)' }} />;
  }
  const ext = entry.ext.toLowerCase();
  if (ext === 'md' || ext === 'markdown') {
    return (
      <span
        className="w-[16px] text-center font-mono text-[10px] font-bold shrink-0"
        style={{ color: '#3B82F6' }}
      >
        M↓
      </span>
    );
  }
  if (ext === 'ts' || ext === 'tsx') {
    return (
      <span
        className="w-[16px] text-center font-mono text-[10px] font-bold shrink-0"
        style={{ color: '#2563EB' }}
      >
        TS
      </span>
    );
  }
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs') {
    return (
      <span
        className="w-[16px] text-center font-mono text-[10px] font-bold shrink-0"
        style={{ color: '#D97706' }}
      >
        JS
      </span>
    );
  }
  if (ext === 'py') {
    return (
      <span
        className="w-[16px] text-center font-mono text-[10px] font-bold shrink-0"
        style={{ color: '#059669' }}
      >
        PY
      </span>
    );
  }
  if (ext === 'json' || ext === 'yml' || ext === 'yaml' || ext === 'toml') {
    return (
      <span
        className="w-[16px] text-center font-mono text-[10px] font-bold shrink-0"
        style={{ color: 'var(--text-muted)' }}
      >
        {'{}'}
      </span>
    );
  }
  if (entry.mediaKind === 'image') {
    return <ImageIcon className="w-[15px] h-[15px] shrink-0" style={{ color: '#8B5CF6' }} />;
  }
  if (entry.mediaKind === 'video') {
    return <FilmIcon className="w-[15px] h-[15px] shrink-0" style={{ color: '#EC4899' }} />;
  }
  return <FileTextIcon className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--text-muted)' }} />;
}

export function ProjectFilesView({
  projects,
  initialProjectName,
  onNotify,
  onGoProjectsTab,
}: ProjectFilesViewProps) {
  const existingProjects = useMemo(() => projects.filter((p) => p.exists), [projects]);

  const [selectedProject, setSelectedProject] = useState<string>(() => {
    if (initialProjectName && existingProjects.some((p) => p.name === initialProjectName)) {
      return initialProjectName;
    }
    return existingProjects[0]?.name ?? '';
  });

  // JetBrains / VS Code in-place expandable tree state
  const [childrenMap, setChildrenMap] = useState<Record<string, ProjectFileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [treeError, setTreeError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [projPickerOpen, setProjPickerOpen] = useState(false);
  const [projSearch, setProjSearch] = useState('');
  const [activeTargetDir, setActiveTargetDir] = useState('');
  const [treeDragOver, setTreeDragOver] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);

  // Selected file & editor state
  const [selectedFile, setSelectedFile] = useState<ProjectFileEntry | null>(null);
  const [textPreview, setTextPreview] = useState<DeliverableTextPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'preview' | 'edit'>('preview');
  const [draftContent, setDraftContent] = useState('');
  const [savingFile, setSavingFile] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  // Clean in-page CRUD dialogs (zero window.prompt / window.confirm)
  const [createDialog, setCreateDialog] = useState<{
    kind: 'file' | 'dir';
    parentDir: string;
    name: string;
    submitting: boolean;
  } | null>(null);
  const [renameDialog, setRenameDialog] = useState<{
    entry: ProjectFileEntry;
    newName: string;
    submitting: boolean;
  } | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<{
    entry: ProjectFileEntry;
    submitting: boolean;
  } | null>(null);
  const [pendingSwitchFile, setPendingSwitchFile] = useState<ProjectFileEntry | null>(null);

  const isDirty =
    viewMode === 'edit' &&
    Boolean(textPreview) &&
    draftContent !== textPreview?.content;

  const loadDir = useCallback(
    async (projectName: string, dir: string, autoPickFirstFile = false) => {
      setLoadingDirs((prev) => ({ ...prev, [dir]: true }));
      if (dir === '') setTreeError(null);
      try {
        const res = await fetchProjectFiles(projectName, dir);
        setChildrenMap((prev) => ({ ...prev, [dir]: res.entries }));
        if (autoPickFirstFile) {
          const firstFile = res.entries.find((e) => e.kind === 'file') ?? null;
          setSelectedFile(firstFile);
        }
      } catch (err) {
        if (dir === '') {
          setTreeError(err instanceof Error ? err.message : '读取项目目录失败');
        } else {
          onNotify(err instanceof Error ? err.message : '展开目录失败', 'error');
        }
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [dir]: false }));
      }
    },
    [onNotify],
  );

  useEffect(() => {
    if (initialProjectName && existingProjects.some((p) => p.name === initialProjectName)) {
      setSelectedProject(initialProjectName);
    }
  }, [initialProjectName, existingProjects]);

  useEffect(() => {
    if (!selectedProject && existingProjects.length > 0) {
      setSelectedProject(existingProjects[0].name);
    }
  }, [selectedProject, existingProjects]);

  useEffect(() => {
    setSelectedFile(null);
    setTextPreview(null);
    setPreviewError(null);
    setViewMode('preview');
    setDraftContent('');
    setChildrenMap({});
    setExpandedDirs({});
    setActiveTargetDir('');
    setFilterText('');
    if (selectedProject) {
      void loadDir(selectedProject, '', true);
    }
  }, [selectedProject, loadDir]);

  // Fetch text preview when selecting a markdown/text file
  useEffect(() => {
    setCopied(false);
    setLightboxOpen(false);
    setPreviewError(null);
    setTextPreview(null);
    setDraftContent('');

    if (
      !selectedProject ||
      !selectedFile ||
      (selectedFile.mediaKind !== 'text' && selectedFile.mediaKind !== 'markdown')
    ) {
      setViewMode('preview');
      setPreviewLoading(false);
      return;
    }

    let cancelled = false;
    setPreviewLoading(true);
    fetchProjectFileTextPreview(selectedProject, selectedFile.relPath)
      .then((data) => {
        if (cancelled) return;
        setTextPreview(data);
        setDraftContent(data.content);
      })
      .catch((err) => {
        if (!cancelled) {
          setPreviewError(err instanceof Error ? err.message : '加载文本预览失败');
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProject, selectedFile?.relPath]);

  const handleSaveFile = useCallback(async (): Promise<boolean> => {
    if (!selectedProject || !selectedFile || !textPreview || savingFile) return false;
    setSavingFile(true);
    try {
      const { entry } = await saveProjectFile(selectedProject, selectedFile.relPath, draftContent);
      setTextPreview((prev) =>
        prev ? { ...prev, content: draftContent, size: entry.size, truncated: false } : prev,
      );
      setSelectedFile(entry);
      const pDir = parentDirOf(entry.relPath);
      void loadDir(selectedProject, pDir, false);
      onNotify(`已保存 ${entry.name}`);
      return true;
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存失败', 'error');
      return false;
    } finally {
      setSavingFile(false);
    }
  }, [selectedProject, selectedFile, textPreview, savingFile, draftContent, loadDir, onNotify]);

  // Global keyboard shortcuts: Escape closes overlays; Cmd/Ctrl+S saves file in edit mode
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && viewMode === 'edit' && selectedFile) {
        e.preventDefault();
        void handleSaveFile();
        return;
      }
      if (e.key === 'Escape') {
        if (pendingSwitchFile) setPendingSwitchFile(null);
        else if (deleteDialog) setDeleteDialog(null);
        else if (renameDialog) setRenameDialog(null);
        else if (createDialog) setCreateDialog(null);
        else if (lightboxOpen) setLightboxOpen(false);
        else if (projPickerOpen) setProjPickerOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    viewMode,
    selectedFile,
    handleSaveFile,
    pendingSwitchFile,
    deleteDialog,
    renameDialog,
    createDialog,
    lightboxOpen,
    projPickerOpen,
  ]);

  function handleSelectTreeFile(entry: ProjectFileEntry) {
    if (selectedFile?.relPath === entry.relPath) return;
    if (isDirty) {
      setPendingSwitchFile(entry);
      return;
    }
    setViewMode('preview');
    setSelectedFile(entry);
    setActiveTargetDir(parentDirOf(entry.relPath));
  }

  function handleToggleDir(dirRelPath: string) {
    setActiveTargetDir(dirRelPath);
    const nextOpen = !expandedDirs[dirRelPath];
    setExpandedDirs((prev) => ({ ...prev, [dirRelPath]: nextOpen }));
    if (nextOpen && !childrenMap[dirRelPath] && selectedProject) {
      void loadDir(selectedProject, dirRelPath, false);
    }
  }

  async function handleRefreshTree() {
    if (!selectedProject) return;
    const openKeys = ['', ...Object.keys(expandedDirs).filter((k) => expandedDirs[k])];
    await Promise.all(openKeys.map((dir) => loadDir(selectedProject, dir, false)));
  }

  async function handleSubmitCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!createDialog || !selectedProject || !createDialog.name.trim()) return;
    const cleanName = createDialog.name.trim().replace(/^\/+|\/+$/g, '');
    const relPath = createDialog.parentDir ? `${createDialog.parentDir}/${cleanName}` : cleanName;
    setCreateDialog((prev) => (prev ? { ...prev, submitting: true } : null));
    try {
      const { entry } = await createProjectEntry(selectedProject, relPath, createDialog.kind, '');
      const parent = parentDirOf(entry.relPath);
      if (parent) setExpandedDirs((prev) => ({ ...prev, [parent]: true }));
      await loadDir(selectedProject, parent, false);
      if (entry.kind === 'dir') {
        setExpandedDirs((prev) => ({ ...prev, [entry.relPath]: true }));
        setActiveTargetDir(entry.relPath);
        await loadDir(selectedProject, entry.relPath, false);
      } else {
        setSelectedFile(entry);
        if (entry.mediaKind === 'text' || entry.mediaKind === 'markdown') {
          setViewMode('edit');
        } else {
          setViewMode('preview');
        }
      }
      setCreateDialog(null);
      onNotify(`已新建${entry.kind === 'dir' ? '文件夹' : '文件'}「${entry.name}」`);
    } catch (err) {
      setCreateDialog((prev) => (prev ? { ...prev, submitting: false } : null));
      onNotify(err instanceof Error ? err.message : '新建失败', 'error');
    }
  }

  async function handleSubmitRename(e: React.FormEvent) {
    e.preventDefault();
    if (!renameDialog || !selectedProject || !renameDialog.newName.trim()) return;
    const cleanNew = renameDialog.newName.trim().replace(/^\/+|\/+$/g, '');
    const parent = parentDirOf(renameDialog.entry.relPath);
    const nextRelPath = cleanNew.includes('/')
      ? cleanNew
      : parent
        ? `${parent}/${cleanNew}`
        : cleanNew;
    setRenameDialog((prev) => (prev ? { ...prev, submitting: true } : null));
    try {
      const { entry } = await renameProjectEntry(
        selectedProject,
        renameDialog.entry.relPath,
        nextRelPath,
      );
      if (selectedFile?.relPath === renameDialog.entry.relPath) {
        setSelectedFile(entry);
      }
      const nextParent = parentDirOf(entry.relPath);
      await loadDir(selectedProject, parent, false);
      if (nextParent !== parent) await loadDir(selectedProject, nextParent, false);
      setRenameDialog(null);
      onNotify(`已重命名为「${entry.name}」`);
    } catch (err) {
      setRenameDialog((prev) => (prev ? { ...prev, submitting: false } : null));
      onNotify(err instanceof Error ? err.message : '重命名失败', 'error');
    }
  }

  async function handleConfirmDelete() {
    if (!deleteDialog || !selectedProject) return;
    setDeleteDialog((prev) => (prev ? { ...prev, submitting: true } : null));
    try {
      const target = deleteDialog.entry;
      await deleteProjectEntry(selectedProject, target.relPath);
      if (
        selectedFile &&
        (selectedFile.relPath === target.relPath ||
          selectedFile.relPath.startsWith(`${target.relPath}/`))
      ) {
        setSelectedFile(null);
        setTextPreview(null);
        setViewMode('preview');
      }
      const parent = parentDirOf(target.relPath);
      await loadDir(selectedProject, parent, false);
      setDeleteDialog(null);
      onNotify(`已删除「${target.name}」`);
    } catch (err) {
      setDeleteDialog((prev) => (prev ? { ...prev, submitting: false } : null));
      onNotify(err instanceof Error ? err.message : '删除失败', 'error');
    }
  }

  async function handleUploadFiles(fileList: FileList | File[], targetDir = activeTargetDir) {
    if (!selectedProject) return;
    const files = Array.from(fileList).slice(0, 10);
    if (files.length === 0) return;

    const MAX_BYTES = 10 * 1024 * 1024;
    const payload: { name: string; dataBase64: string }[] = [];
    for (const f of files) {
      if (f.size > MAX_BYTES) {
        onNotify(`文件「${f.name}」超过 10 MB，已跳过`, 'error');
        continue;
      }
      const b64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取失败'));
        reader.readAsDataURL(f);
      }).catch(() => '');
      if (b64) payload.push({ name: f.name, dataBase64: b64 });
    }
    if (payload.length === 0) return;

    setUploading(true);
    try {
      const { entries } = await uploadProjectFiles(selectedProject, targetDir, payload);
      if (targetDir) setExpandedDirs((prev) => ({ ...prev, [targetDir]: true }));
      await loadDir(selectedProject, targetDir, false);
      if (entries.length > 0) {
        setViewMode('preview');
        setSelectedFile(entries[0]);
      }
      onNotify(
        `已上传 ${entries.length} 个文件${targetDir ? `到 ${targetDir}/` : ''}`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '上传文件失败', 'error');
    } finally {
      setUploading(false);
    }
  }

  const filteredProjects = useMemo(() => {
    const q = projSearch.trim().toLowerCase();
    if (!q) return existingProjects;
    return existingProjects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q),
    );
  }, [existingProjects, projSearch]);

  const visibleRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const rows: { entry: ProjectFileEntry; depth: number; isExpanded: boolean; isLoading: boolean }[] = [];

    const visit = (parentDir: string, depth: number) => {
      const list = childrenMap[parentDir] ?? [];
      for (const entry of list) {
        const isExpanded = entry.kind === 'dir' && Boolean(expandedDirs[entry.relPath]);
        const isLoading = entry.kind === 'dir' && Boolean(loadingDirs[entry.relPath]);
        if (!q || entry.name.toLowerCase().includes(q) || entry.relPath.toLowerCase().includes(q)) {
          rows.push({ entry, depth, isExpanded, isLoading });
        } else if (entry.kind === 'dir' && isExpanded) {
          const before = rows.length;
          visit(entry.relPath, depth + 1);
          if (rows.length > before) {
            rows.splice(before, 0, { entry, depth, isExpanded, isLoading });
          }
          continue;
        }
        if (entry.kind === 'dir' && isExpanded) {
          visit(entry.relPath, depth + 1);
        }
      }
    };

    visit('', 0);
    return rows;
  }, [childrenMap, expandedDirs, loadingDirs, filterText]);

  async function handleCopy(content: string) {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      onNotify('复制失败，请手动选中复制', 'error');
    }
  }

  if (existingProjects.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-8">
        <div className="panel px-8 py-12 text-center space-y-3 max-w-md">
          <p className="text-[15px] font-medium">暂无可浏览的本地项目目录</p>
          <p className="text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
            请先在「项目管理」里绑定或新建一个本地项目目录，即可在此浏览、编辑与管理文件。
          </p>
          {onGoProjectsTab && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onGoProjectsTab}>
              前往项目管理
            </button>
          )}
        </div>
      </div>
    );
  }

  const activeProjectRecord = existingProjects.find((p) => p.name === selectedProject) ?? null;
  const activeFileUrl =
    selectedProject && selectedFile
      ? buildProjectFileUrl(selectedProject, selectedFile.relPath)
      : '';
  const activeDownloadUrl =
    selectedProject && selectedFile
      ? buildProjectFileUrl(selectedProject, selectedFile.relPath, true)
      : '';
  const isEditableFile =
    selectedFile !== null &&
    (selectedFile.mediaKind === 'text' || selectedFile.mediaKind === 'markdown') &&
    !textPreview?.truncated;

  return (
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
      {/* Left Pane: Full-Height IDE File Tree with Create / Upload / Rename / Delete */}
      <aside
        aria-label="项目目录树"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setTreeDragOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setTreeDragOver(false);
          }
        }}
        onDrop={(e) => {
          if (e.dataTransfer.files?.length) {
            e.preventDefault();
            setTreeDragOver(false);
            void handleUploadFiles(e.dataTransfer.files, activeTargetDir);
          }
        }}
        className="w-full lg:w-[320px] xl:w-[348px] shrink-0 flex flex-col min-h-[260px] lg:min-h-0 max-h-[44vh] lg:max-h-none transition-colors"
        style={{
          background: treeDragOver ? 'var(--surface-subtle)' : 'var(--surface)',
          borderRight: `1px solid ${treeDragOver ? 'var(--text-primary)' : 'var(--border)'}`,
          borderBottom: '1px solid var(--border)',
        }}
      >
        <input
          ref={uploadInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              void handleUploadFiles(e.target.files, activeTargetDir);
              e.target.value = '';
            }
          }}
        />

        {/* Tree Header: Project Switcher + File CRUD Actions */}
        <div
          className="px-3 py-2.5 space-y-2 shrink-0 ui-chrome"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div className="flex items-center justify-between gap-1">
            <div className="relative min-w-0 flex-1">
              <button
                type="button"
                aria-expanded={projPickerOpen}
                aria-haspopup="listbox"
                onClick={() => setProjPickerOpen((v) => !v)}
                className="w-full flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg text-left cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border)' }}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <FolderIcon className="w-4 h-4 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                  <span className="font-mono text-[13.5px] font-semibold truncate">
                    {selectedProject}
                  </span>
                </span>
                <ChevronDownIcon className="w-3.5 h-3.5 shrink-0 opacity-60" />
              </button>

              {projPickerOpen && (
                <>
                  <div
                    className="fixed inset-0 z-20"
                    onClick={() => setProjPickerOpen(false)}
                    aria-hidden="true"
                  />
                  <div className="filter-popover w-72 p-2.5 space-y-2">
                    <div className="relative">
                      <SearchIcon
                        className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                        style={{ color: 'var(--text-muted)' }}
                      />
                      <input
                        type="search"
                        autoFocus
                        value={projSearch}
                        onChange={(e) => setProjSearch(e.target.value)}
                        placeholder="搜索项目名或路径…"
                        className="field-input popover-search-input pl-8"
                        style={{ minHeight: 32 }}
                      />
                    </div>
                    <div className="max-h-60 overflow-y-auto drawer-scroll space-y-0.5" role="listbox">
                      {filteredProjects.map((proj) => {
                        const active = selectedProject === proj.name;
                        return (
                          <button
                            key={proj.name}
                            type="button"
                            role="option"
                            aria-selected={active}
                            onClick={() => {
                              setSelectedProject(proj.name);
                              setProjPickerOpen(false);
                              setProjSearch('');
                            }}
                            className="w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                            style={{
                              background: active ? 'var(--nav-active-bg)' : 'transparent',
                              border: 'none',
                              color: 'var(--text-primary)',
                            }}
                          >
                            <div className="min-w-0">
                              <div className="text-[13.5px] font-mono font-medium truncate">
                                {proj.name}
                              </div>
                              <div
                                className="text-[11.5px] font-mono truncate"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {shortenHome(proj.path)}
                              </div>
                            </div>
                            {active && <CheckIcon className="w-4 h-4 shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-icon shrink-0"
              style={{ width: 30, height: 30 }}
              onClick={() =>
                setCreateDialog({
                  kind: 'file',
                  parentDir: activeTargetDir,
                  name: '',
                  submitting: false,
                })
              }
              aria-label="新建文件"
              title={`新建文件${activeTargetDir ? `（在 ${activeTargetDir}/ 下）` : ''}`}
            >
              <FilePlusIcon className="w-[15px] h-[15px]" />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon shrink-0"
              style={{ width: 30, height: 30 }}
              onClick={() =>
                setCreateDialog({
                  kind: 'dir',
                  parentDir: activeTargetDir,
                  name: '',
                  submitting: false,
                })
              }
              aria-label="新建文件夹"
              title={`新建文件夹${activeTargetDir ? `（在 ${activeTargetDir}/ 下）` : ''}`}
            >
              <FolderPlusIcon className="w-[15px] h-[15px]" />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon shrink-0"
              style={{ width: 30, height: 30 }}
              disabled={uploading}
              onClick={() => uploadInputRef.current?.click()}
              aria-label="上传文件"
              title={`上传本地文件${activeTargetDir ? `到 ${activeTargetDir}/` : ''}（也支持直接拖入）`}
            >
              <UploadIcon className="w-[15px] h-[15px]" />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon shrink-0"
              style={{ width: 30, height: 30 }}
              onClick={() => void handleRefreshTree()}
              aria-label="刷新目录树"
              title="刷新目录树"
            >
              <RefreshIcon className={`w-3.5 h-3.5 ${loadingDirs[''] ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="relative">
            <SearchIcon
              className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              type="search"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="快速筛选文件…"
              aria-label="快速筛选文件"
              className="field-input pl-8"
              style={{ minHeight: 30, fontSize: 13 }}
            />
          </div>

          {activeProjectRecord && (
            <div className="px-1 flex items-center justify-between gap-2 text-[11.5px] font-mono">
              <span className="truncate" style={{ color: 'var(--text-muted)' }} title={activeProjectRecord.path}>
                {shortenHome(activeProjectRecord.path)}
                {activeTargetDir ? `/${activeTargetDir}` : ''}
              </span>
              {activeTargetDir && (
                <button
                  type="button"
                  onClick={() => setActiveTargetDir('')}
                  className="shrink-0 hover:underline cursor-pointer"
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', padding: 0, fontSize: 11 }}
                  title="重置新建/上传目录为项目根目录"
                >
                  回根目录
                </button>
              )}
            </div>
          )}
        </div>

        {/* Expandable Tree Rows */}
        <div
          className="flex-1 overflow-y-auto drawer-scroll py-1.5 px-1.5 ui-chrome"
          role="tree"
          aria-label="项目文件树"
        >
          {treeDragOver && (
            <div
              className="mx-1.5 mb-2 rounded-lg px-3 py-2 text-center text-xs font-medium"
              style={{
                background: 'var(--surface)',
                border: '1px dashed var(--text-primary)',
                color: 'var(--text-primary)',
              }}
            >
              松手上传到 {activeTargetDir ? `${activeTargetDir}/` : '项目根目录'}
            </div>
          )}

          {loadingDirs[''] && visibleRows.length === 0 ? (
            <div className="p-2.5 space-y-2">
              <div className="h-7 rounded-md animate-pulse" style={{ background: 'var(--surface-subtle)' }} />
              <div className="h-7 rounded-md animate-pulse" style={{ background: 'var(--surface-subtle)' }} />
              <div className="h-7 rounded-md animate-pulse" style={{ background: 'var(--surface-subtle)' }} />
            </div>
          ) : treeError ? (
            <div className="p-3 text-[13px]" style={{ color: 'var(--danger-text)' }}>
              {treeError}
            </div>
          ) : visibleRows.length === 0 ? (
            <div className="py-10 text-center space-y-2 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              <p>{filterText ? '没有匹配该关键字的文件' : '目录为空'}</p>
              {!filterText && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    setCreateDialog({ kind: 'file', parentDir: '', name: '', submitting: false })
                  }
                >
                  <FilePlusIcon className="w-3.5 h-3.5" />
                  <span>新建第一个文件</span>
                </button>
              )}
            </div>
          ) : (
            visibleRows.map(({ entry, depth, isExpanded, isLoading }) => {
              const isSelected =
                entry.kind === 'file' && selectedFile?.relPath === entry.relPath;
              return (
                <div
                  key={entry.relPath}
                  role="treeitem"
                  aria-expanded={entry.kind === 'dir' ? isExpanded : undefined}
                  aria-selected={isSelected}
                  className="group relative flex items-center rounded-md transition-colors hover:bg-[var(--surface-hover)]"
                  style={{
                    background: isSelected ? 'var(--nav-active-bg)' : 'transparent',
                  }}
                >
                  {depth > 0 &&
                    Array.from({ length: depth }).map((_, lvl) => (
                      <span
                        key={lvl}
                        aria-hidden="true"
                        className="absolute top-0 bottom-0 pointer-events-none"
                        style={{
                          left: `${lvl * 16 + 15}px`,
                          width: 1,
                          background: 'var(--border)',
                        }}
                      />
                    ))}

                  <button
                    type="button"
                    onClick={() => {
                      if (entry.kind === 'dir') {
                        handleToggleDir(entry.relPath);
                      } else {
                        handleSelectTreeFile(entry);
                      }
                    }}
                    className="flex-1 min-w-0 py-1.5 pr-2 flex items-center justify-between gap-2 text-left cursor-pointer"
                    style={{
                      paddingLeft: `${depth * 16 + 8}px`,
                      background: 'transparent',
                      color: 'var(--text-primary)',
                      border: 'none',
                    }}
                  >
                    <span className="flex items-center gap-1.5 min-w-0 flex-1">
                      {entry.kind === 'dir' ? (
                        <ChevronRightIcon
                          className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                            isExpanded ? 'rotate-90' : ''
                          }`}
                          style={{ color: 'var(--text-muted)' }}
                        />
                      ) : (
                        <span className="w-3.5 shrink-0" aria-hidden="true" />
                      )}
                      {renderFileGlyph(entry)}
                      <span
                        className={`text-[13.5px] font-mono truncate ${
                          isSelected ? 'font-semibold' : 'font-normal'
                        }`}
                      >
                        {entry.name}
                      </span>
                    </span>

                    <span
                      className="text-[11px] tabular-nums shrink-0 group-hover:opacity-0 transition-opacity"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {isLoading ? '…' : entry.kind === 'file' ? formatBytes(entry.size) : ''}
                    </span>
                  </button>

                  {/* Hover Row Actions (VS Code style) */}
                  <div
                    className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5 px-1 py-0.5 rounded-md opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
                    style={{ background: isSelected ? 'var(--nav-active-bg)' : 'var(--surface-hover)' }}
                  >
                    {entry.kind === 'dir' && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCreateDialog({
                              kind: 'file',
                              parentDir: entry.relPath,
                              name: '',
                              submitting: false,
                            });
                          }}
                          className="p-1 rounded hover:bg-[var(--surface)] cursor-pointer"
                          style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)' }}
                          aria-label={`在 ${entry.name} 中新建文件`}
                          title="在此新建文件"
                        >
                          <FilePlusIcon className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCreateDialog({
                              kind: 'dir',
                              parentDir: entry.relPath,
                              name: '',
                              submitting: false,
                            });
                          }}
                          className="p-1 rounded hover:bg-[var(--surface)] cursor-pointer"
                          style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)' }}
                          aria-label={`在 ${entry.name} 中新建子文件夹`}
                          title="新建子文件夹"
                        >
                          <FolderPlusIcon className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenameDialog({ entry, newName: entry.name, submitting: false });
                      }}
                      className="p-1 rounded hover:bg-[var(--surface)] cursor-pointer"
                      style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)' }}
                      aria-label={`重命名 ${entry.name}`}
                      title="重命名"
                    >
                      <EditIcon className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDeleteDialog({ entry, submitting: false });
                      }}
                      className="p-1 rounded hover:bg-[var(--danger-soft)] cursor-pointer"
                      style={{ background: 'transparent', border: 'none', color: 'var(--danger-text)' }}
                      aria-label={`删除 ${entry.name}`}
                      title="删除"
                    >
                      <TrashIcon className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Pane: Full-Height Live Preview + Online Editor */}
      <section
        aria-label="文件预览与编辑区"
        className="flex-1 min-w-0 min-h-0 flex flex-col"
        style={{ background: 'var(--bg)' }}
      >
        {!selectedFile ? (
          <div className="flex-1 flex flex-col items-center justify-center p-10 text-center space-y-3 ui-chrome">
            <FileTextIcon className="w-7 h-7 opacity-35" style={{ color: 'var(--text-muted)' }} />
            <p className="text-[14.5px] font-medium">点选左侧文件预览或编辑，或直接新建 / 上传</p>
            <p className="text-[13px]" style={{ color: 'var(--text-muted)' }}>
              支持在线编辑代码与 Markdown（⌘S 保存）、新建文件/目录、重命名、上传及删除。
            </p>
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  setCreateDialog({ kind: 'file', parentDir: activeTargetDir, name: '', submitting: false })
                }
              >
                <FilePlusIcon className="w-3.5 h-3.5" />
                <span>新建文件</span>
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => uploadInputRef.current?.click()}
              >
                <UploadIcon className="w-3.5 h-3.5" />
                <span>上传文件</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Sticky File Header with Preview/Edit Mode + Save / Rename / Delete */}
            <div
              className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0 ui-chrome"
              style={{
                background: 'var(--surface)',
                borderBottom: '1px solid var(--border)',
              }}
            >
              <div className="min-w-0 flex items-center gap-2.5">
                {renderFileGlyph(selectedFile)}
                <div className="min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-[14px] font-semibold truncate">
                      {selectedFile.relPath}
                    </span>
                    {isDirty && (
                      <span
                        className="inline-flex items-center gap-1 text-[11.5px] font-medium shrink-0"
                        style={{ color: 'var(--warn-text)' }}
                      >
                        <span className="status-dot" style={{ background: 'var(--dot-warn)' }} />
                        未保存
                      </span>
                    )}
                  </div>
                  <div className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {formatBytes(selectedFile.size)} · 更新于 {formatShortTime(selectedFile.mtime)}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {isEditableFile && textPreview && (
                  <div
                    className="inline-flex items-center p-0.5 rounded-lg"
                    style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border)' }}
                  >
                    <button
                      type="button"
                      onClick={() => setViewMode('preview')}
                      className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer"
                      style={{
                        background: viewMode === 'preview' ? 'var(--surface)' : 'transparent',
                        color: viewMode === 'preview' ? 'var(--text-primary)' : 'var(--text-muted)',
                        boxShadow: viewMode === 'preview' ? 'var(--shadow-card)' : 'none',
                        border: 'none',
                      }}
                    >
                      {selectedFile.mediaKind === 'markdown' ? '预览' : '查看'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('edit')}
                      className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer"
                      style={{
                        background: viewMode === 'edit' ? 'var(--surface)' : 'transparent',
                        color: viewMode === 'edit' ? 'var(--text-primary)' : 'var(--text-muted)',
                        boxShadow: viewMode === 'edit' ? 'var(--shadow-card)' : 'none',
                        border: 'none',
                      }}
                    >
                      编辑
                    </button>
                  </div>
                )}

                {viewMode === 'edit' && isDirty && (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setDraftContent(textPreview?.content ?? '')}
                    >
                      放弃
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={savingFile}
                      onClick={() => void handleSaveFile()}
                    >
                      <SaveIcon className="w-3.5 h-3.5" />
                      <span>{savingFile ? '保存中…' : '保存 (⌘S)'}</span>
                    </button>
                  </>
                )}

                {(selectedFile.mediaKind === 'image' || selectedFile.mediaKind === 'video') && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setLightboxOpen(true)}
                  >
                    <ExpandIcon className="w-3.5 h-3.5" />
                    <span>放大查看</span>
                  </button>
                )}

                {textPreview && viewMode === 'preview' && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopy(textPreview.content)}
                  >
                    {copied ? (
                      <>
                        <CheckIcon className="w-3.5 h-3.5" />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="w-3.5 h-3.5" />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                )}

                <a href={activeDownloadUrl} download={selectedFile.name} className="btn btn-sm">
                  <DownloadIcon className="w-3.5 h-3.5" />
                  <span>下载</span>
                </a>

                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  style={{ width: 30, height: 30 }}
                  onClick={() =>
                    setRenameDialog({ entry: selectedFile, newName: selectedFile.name, submitting: false })
                  }
                  aria-label="重命名当前文件"
                  title="重命名"
                >
                  <EditIcon className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-danger"
                  style={{ width: 30, height: 30 }}
                  onClick={() => setDeleteDialog({ entry: selectedFile, submitting: false })}
                  aria-label="删除当前文件"
                  title="删除文件"
                >
                  <TrashIcon className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Full-Height Preview OR Live Code/Markdown Editor */}
            <div className="flex-1 min-h-0 flex flex-col overflow-auto drawer-scroll p-6">
              {selectedFile.mediaKind === 'image' ? (
                <button
                  type="button"
                  onClick={() => setLightboxOpen(true)}
                  className="w-full block text-center cursor-zoom-in rounded-xl overflow-hidden p-3"
                  style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                  title="点击全屏查看原图"
                >
                  <img
                    src={activeFileUrl}
                    alt={selectedFile.name}
                    className="max-w-full max-h-[72vh] mx-auto rounded-lg object-contain block"
                  />
                </button>
              ) : selectedFile.mediaKind === 'video' ? (
                <div
                  className="rounded-xl overflow-hidden max-w-4xl mx-auto w-full"
                  style={{ background: '#0B0B0D', border: '1px solid var(--border)' }}
                >
                  <video
                    key={activeFileUrl}
                    src={activeFileUrl}
                    controls
                    playsInline
                    preload="metadata"
                    className="w-full max-h-[72vh] mx-auto block"
                  />
                </div>
              ) : selectedFile.mediaKind === 'audio' ? (
                <div className="py-12 max-w-md mx-auto w-full">
                  <audio key={activeFileUrl} src={activeFileUrl} controls className="w-full" />
                </div>
              ) : selectedFile.mediaKind === 'text' || selectedFile.mediaKind === 'markdown' ? (
                previewLoading ? (
                  <div
                    className="h-64 rounded-xl animate-pulse"
                    style={{ background: 'var(--surface)' }}
                  />
                ) : previewError ? (
                  <div className="py-12 text-center space-y-3">
                    <p className="text-[14px]" style={{ color: 'var(--text-secondary)' }}>
                      {previewError}
                    </p>
                    <a
                      href={activeDownloadUrl}
                      download={selectedFile.name}
                      className="btn btn-primary btn-sm"
                    >
                      <DownloadIcon className="w-3.5 h-3.5" />
                      <span>直接下载</span>
                    </a>
                  </div>
                ) : textPreview ? (
                  viewMode === 'edit' && !textPreview.truncated ? (
                    <div className="flex-1 min-h-0 flex flex-col max-w-5xl w-full">
                      <textarea
                        aria-label={`编辑 ${selectedFile.name}`}
                        spellCheck={false}
                        value={draftContent}
                        onChange={(e) => setDraftContent(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Tab') {
                            e.preventDefault();
                            const el = e.currentTarget;
                            const start = el.selectionStart;
                            const end = el.selectionEnd;
                            const next = `${draftContent.slice(0, start)}  ${draftContent.slice(end)}`;
                            setDraftContent(next);
                            requestAnimationFrame(() => {
                              el.selectionStart = el.selectionEnd = start + 2;
                            });
                          }
                        }}
                        className="flex-1 min-h-[440px] w-full rounded-xl p-5 font-mono text-[13.5px] leading-[1.7] resize-none selectable-text"
                        style={{
                          background: 'var(--surface)',
                          color: 'var(--text-primary)',
                          border: '1px solid var(--border-strong)',
                          outline: 'none',
                        }}
                      />
                      <div
                        className="pt-2.5 flex items-center justify-between text-xs ui-chrome"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span>支持 Tab 缩进 · 按 ⌘S 立即写入本地项目文件</span>
                        <span className="tabular-nums">
                          {draftContent.split('\n').length} 行 · {draftContent.length} 字符
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="max-w-4xl w-full space-y-3">
                      {textPreview.truncated && (
                        <p className="text-xs" style={{ color: 'var(--warn-text)' }}>
                          文件超过 256 KB，仅支持只读预览前半部分；完整内容请点击右上角「下载」。
                        </p>
                      )}
                      {selectedFile.mediaKind === 'markdown' ? (
                        <div
                          className="rounded-xl p-6 selectable-text"
                          style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                        >
                          <MarkdownContent text={textPreview.content} />
                        </div>
                      ) : (
                        <pre
                          className="p-5 rounded-xl overflow-x-auto text-[13.5px] font-mono leading-[1.68] selectable-text"
                          style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
                        >
                          <code>{textPreview.content}</code>
                        </pre>
                      )}
                    </div>
                  )
                ) : null
              ) : (
                <div className="py-12 text-center space-y-3">
                  <p className="text-[14.5px] font-medium">{selectedFile.name}</p>
                  <p className="text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
                    该文件为二进制格式（{formatBytes(selectedFile.size)}），请直接下载到本地打开。
                  </p>
                  <a
                    href={activeDownloadUrl}
                    download={selectedFile.name}
                    className="btn btn-primary btn-sm"
                  >
                    <DownloadIcon className="w-3.5 h-3.5" />
                    <span>下载文件</span>
                  </a>
                </div>
              )}
            </div>
          </>
        )}
      </section>

      {/* Dialog 1: Create File / Folder */}
      {createDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop-anim"
          style={{ background: 'rgba(0, 0, 0, 0.42)', backdropFilter: 'blur(4px)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setCreateDialog(null);
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label={createDialog.kind === 'dir' ? '新建文件夹' : '新建文件'}
            onSubmit={handleSubmitCreate}
            className="w-full max-w-md rounded-2xl overflow-hidden modal-sheet-anim"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div
              className="px-5 py-3.5 flex items-center justify-between ui-chrome"
              style={{ borderBottom: '1px solid var(--border)' }}
            >
              <h2 className="text-[15px] font-semibold">
                {createDialog.kind === 'dir' ? '新建文件夹' : '新建文件'}
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="关闭"
                onClick={() => setCreateDialog(null)}
              >
                <CloseIcon className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3">
              <div className="text-xs font-mono truncate" style={{ color: 'var(--text-muted)' }}>
                目录：{selectedProject}/{createDialog.parentDir ? `${createDialog.parentDir}/` : ''}
              </div>
              <div>
                <label htmlFor="new-entry-name" className="field-label">
                  {createDialog.kind === 'dir' ? '文件夹名称' : '文件名（可含子路径，如 docs/notes.md）'}
                </label>
                <input
                  id="new-entry-name"
                  type="text"
                  required
                  autoFocus
                  spellCheck={false}
                  value={createDialog.name}
                  onChange={(e) =>
                    setCreateDialog((prev) => (prev ? { ...prev, name: e.target.value } : null))
                  }
                  placeholder={createDialog.kind === 'dir' ? '例如：docs' : '例如：notes.md'}
                  className="field-input font-mono"
                />
              </div>
            </div>

            <div
              className="px-5 py-3 flex justify-end gap-2 ui-chrome"
              style={{ background: 'var(--surface-subtle)', borderTop: '1px solid var(--border)' }}
            >
              <button type="button" className="btn btn-sm" onClick={() => setCreateDialog(null)}>
                取消
              </button>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={createDialog.submitting || !createDialog.name.trim()}
              >
                {createDialog.submitting ? '创建中…' : '确认新建'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Dialog 2: Rename Entry */}
      {renameDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop-anim"
          style={{ background: 'rgba(0, 0, 0, 0.42)', backdropFilter: 'blur(4px)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setRenameDialog(null);
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label="重命名"
            onSubmit={handleSubmitRename}
            className="w-full max-w-md rounded-2xl overflow-hidden modal-sheet-anim"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div
              className="px-5 py-3.5 flex items-center justify-between ui-chrome"
              style={{ borderBottom: '1px solid var(--border)' }}
            >
              <h2 className="text-[15px] font-semibold">重命名</h2>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="关闭"
                onClick={() => setRenameDialog(null)}
              >
                <CloseIcon className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3">
              <div className="text-xs font-mono truncate" style={{ color: 'var(--text-muted)' }}>
                原路径：{renameDialog.entry.relPath}
              </div>
              <div>
                <label htmlFor="rename-entry-input" className="field-label">
                  新名称
                </label>
                <input
                  id="rename-entry-input"
                  type="text"
                  required
                  autoFocus
                  spellCheck={false}
                  value={renameDialog.newName}
                  onChange={(e) =>
                    setRenameDialog((prev) => (prev ? { ...prev, newName: e.target.value } : null))
                  }
                  className="field-input font-mono"
                />
              </div>
            </div>

            <div
              className="px-5 py-3 flex justify-end gap-2 ui-chrome"
              style={{ background: 'var(--surface-subtle)', borderTop: '1px solid var(--border)' }}
            >
              <button type="button" className="btn btn-sm" onClick={() => setRenameDialog(null)}>
                取消
              </button>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={renameDialog.submitting || !renameDialog.newName.trim()}
              >
                {renameDialog.submitting ? '重命名中…' : '确认重命名'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Dialog 3: Delete Confirmation */}
      {deleteDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop-anim"
          style={{ background: 'rgba(0, 0, 0, 0.42)', backdropFilter: 'blur(4px)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setDeleteDialog(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="确认删除"
            className="w-full max-w-md rounded-2xl overflow-hidden modal-sheet-anim"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div className="p-5 space-y-2.5">
              <h2 className="text-[15.5px] font-semibold">
                确认删除{deleteDialog.entry.kind === 'dir' ? '整个文件夹' : '文件'}？
              </h2>
              <p className="text-[13.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                将从本地磁盘永久移除{' '}
                <code className="md-inline-code">{deleteDialog.entry.relPath}</code>
                {deleteDialog.entry.kind === 'dir' ? ' 及其内部全部内容' : ''}，此操作不可撤销。
              </p>
            </div>

            <div
              className="px-5 py-3 flex justify-end gap-2 ui-chrome"
              style={{ background: 'var(--surface-subtle)', borderTop: '1px solid var(--border)' }}
            >
              <button type="button" className="btn btn-sm" onClick={() => setDeleteDialog(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={deleteDialog.submitting}
                onClick={() => void handleConfirmDelete()}
              >
                <TrashIcon className="w-3.5 h-3.5" />
                <span>{deleteDialog.submitting ? '删除中…' : '确认删除'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dialog 4: Unsaved Edits Guard */}
      {pendingSwitchFile && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop-anim"
          style={{ background: 'rgba(0, 0, 0, 0.42)', backdropFilter: 'blur(4px)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPendingSwitchFile(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="存在未保存修改"
            className="w-full max-w-md rounded-2xl overflow-hidden modal-sheet-anim"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div className="p-5 space-y-2">
              <h2 className="text-[15.5px] font-semibold">当前文件有未保存的修改</h2>
              <p className="text-[13.5px]" style={{ color: 'var(--text-secondary)' }}>
                切换到 <code className="md-inline-code">{pendingSwitchFile.name}</code> 前，是否先保存当前更改？
              </p>
            </div>
            <div
              className="px-5 py-3 flex justify-end gap-2 ui-chrome"
              style={{ background: 'var(--surface-subtle)', borderTop: '1px solid var(--border)' }}
            >
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPendingSwitchFile(null)}
              >
                继续编辑
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => {
                  const target = pendingSwitchFile;
                  setPendingSwitchFile(null);
                  setViewMode('preview');
                  setSelectedFile(target);
                  setActiveTargetDir(parentDirOf(target.relPath));
                }}
              >
                放弃修改
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={async () => {
                  const ok = await handleSaveFile();
                  if (ok) {
                    const target = pendingSwitchFile;
                    setPendingSwitchFile(null);
                    setViewMode('preview');
                    setSelectedFile(target);
                    setActiveTargetDir(parentDirOf(target.relPath));
                  }
                }}
              >
                保存并切换
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen In-Page Lightbox */}
      {lightboxOpen && selectedFile && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-8 modal-backdrop-anim"
          style={{
            background: 'rgba(9, 9, 11, 0.88)',
            backdropFilter: 'blur(8px)',
            WebkitBackdropFilter: 'blur(8px)',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`全屏预览 ${selectedFile.name}`}
            className="w-full max-w-5xl flex flex-col items-center gap-4 modal-sheet-anim"
          >
            <div className="w-full flex items-center justify-between gap-3 text-white ui-chrome">
              <span className="font-mono text-[14px] truncate opacity-90">
                {selectedFile.relPath}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <a href={activeDownloadUrl} download={selectedFile.name} className="btn btn-sm">
                  <DownloadIcon className="w-3.5 h-3.5" />
                  <span>下载</span>
                </a>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setLightboxOpen(false)}
                >
                  <CloseIcon className="w-4 h-4" />
                  <span>关闭</span>
                </button>
              </div>
            </div>

            {selectedFile.mediaKind === 'image' ? (
              <img
                src={activeFileUrl}
                alt={selectedFile.name}
                className="max-w-full max-h-[82vh] rounded-xl object-contain"
              />
            ) : (
              <video
                src={activeFileUrl}
                controls
                autoPlay
                playsInline
                className="max-w-full max-h-[82vh] rounded-xl bg-black"
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
