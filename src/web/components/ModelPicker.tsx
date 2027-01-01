import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgyModelInfo, EngineKind } from '../../shared/types.js';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClaudeMarkIcon,
  CpuIcon,
  RefreshIcon,
  SparkleIcon,
} from './Icons.js';

interface ModelPickerProps {
  id?: string;
  value: string;
  engine: EngineKind;
  models: AgyModelInfo[];
  loading?: boolean;
  onRefresh: () => void;
  onChange: (modelId: string) => void;
}

interface EffortVariant {
  id: string;
  label: string;
  shortLabel: string;
  rank: number;
}

interface ModelFamilyGroup {
  family: string;
  provider: 'gemini' | 'claude' | 'orchestrator' | 'other';
  subHeading: string;
  variants: EffortVariant[];
}

const FAMILY_ORDER = [
  'Gemini Neon',
  'Gemini Carbon',
  'Gemini Helium',
  'Gemini Hydrogen',
  'Orchestrator',
  'Claude Opus 5.5',
  'Claude Sonnet 5.5',
];

function parseVariantInfo(m: AgyModelInfo): EffortVariant {
  const rawParen = m.label.match(/\(([^)]+)\)\s*$/)?.[1]?.trim() ?? '';
  const low = (rawParen || m.id).toLowerCase();

  if (low === 'low' || m.id.endsWith('-low')) {
    return { id: m.id, label: '低', shortLabel: '低', rank: 1 };
  }
  if (low === 'medium' || m.id.endsWith('-medium')) {
    return { id: m.id, label: '中', shortLabel: '中', rank: 2 };
  }
  if (low === 'high' || m.id.endsWith('-high')) {
    return { id: m.id, label: '高', shortLabel: '高', rank: 3 };
  }
  if (low === 'xhigh' || m.id.endsWith('-xhigh')) {
    return { id: m.id, label: '极高', shortLabel: '极高', rank: 4 };
  }
  if (low === 'neon') {
    return { id: m.id, label: 'Gemini Neon', shortLabel: 'Neon', rank: 1 };
  }
  if (low === 'carbon') {
    return { id: m.id, label: 'Gemini Carbon', shortLabel: 'Carbon', rank: 2 };
  }
  return { id: m.id, label: rawParen || m.label, shortLabel: rawParen || '标准', rank: 5 };
}

function normalizeFamilyName(m: AgyModelInfo): string {
  if (m.family === 'Claude') {
    const clean = m.label.replace(/\s*\([^)]*\)\s*$/, '').trim();
    return clean || 'Claude';
  }
  return m.family;
}

function detectProvider(family: string): ModelFamilyGroup['provider'] {
  const low = family.toLowerCase();
  if (low.includes('orchestrator')) return 'orchestrator';
  if (low.includes('claude')) return 'claude';
  if (low.includes('gemini')) return 'gemini';
  return 'other';
}

export function groupModelsByFamily(models: AgyModelInfo[]): ModelFamilyGroup[] {
  const map = new Map<string, ModelFamilyGroup>();
  for (const m of models) {
    const family = normalizeFamilyName(m);
    let grp = map.get(family);
    if (!grp) {
      const provider = detectProvider(family);
      grp = {
        family,
        provider,
        subHeading: provider === 'orchestrator' ? '底层内核' : '思考力度',
        variants: [],
      };
      map.set(family, grp);
    }
    const v = parseVariantInfo(m);
    if (!grp.variants.some((x) => x.id === v.id)) {
      grp.variants.push(v);
    }
  }

  for (const grp of map.values()) {
    grp.variants.sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
  }

  return [...map.values()].sort((a, b) => {
    const ia = FAMILY_ORDER.indexOf(a.family);
    const ib = FAMILY_ORDER.indexOf(b.family);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.family.localeCompare(b.family);
  });
}

export function formatModelDisplay(
  modelId: string,
  models: AgyModelInfo[] = [],
): { family: string; effort?: string; provider: ModelFamilyGroup['provider'] } | null {
  const clean = modelId.trim();
  if (!clean) return null;
  const hit = models.find((m) => m.id === clean);
  if (hit) {
    const family = normalizeFamilyName(hit);
    const variant = parseVariantInfo(hit);
    return {
      family,
      effort: variant.shortLabel,
      provider: detectProvider(family),
    };
  }
  // Heuristic fallback for known ID patterns before live models arrive
  const low = clean.toLowerCase();
  const effort = low.endsWith('-xhigh')
    ? '极高'
    : low.endsWith('-high')
      ? '高'
      : low.endsWith('-medium')
        ? '中'
        : low.endsWith('-low')
          ? '低'
          : undefined;
  if (low.includes('orchestrator')) {
    return {
      family: 'Orchestrator',
      effort: low.includes('neon') ? 'Neon' : 'Carbon',
      provider: 'orchestrator',
    };
  }
  if (low.includes('neon')) return { family: 'Gemini Neon', effort, provider: 'gemini' };
  if (low.includes('carbon')) return { family: 'Gemini Carbon', effort, provider: 'gemini' };
  if (low.includes('helium')) return { family: 'Gemini Helium', effort, provider: 'gemini' };
  if (low.includes('hydrogen')) return { family: 'Gemini Hydrogen', effort, provider: 'gemini' };
  if (low.includes('claude-opus-5-5')) return { family: 'Claude Opus 5.5', effort, provider: 'claude' };
  if (low.includes('claude-sonnet-5-5')) return { family: 'Claude Sonnet 5.5', effort, provider: 'claude' };
  return { family: clean, provider: detectProvider(clean) };
}

function ProviderGlyph({ provider }: { provider: ModelFamilyGroup['provider'] }) {
  if (provider === 'gemini') {
    return <SparkleIcon className="w-4 h-4 shrink-0" style={{ color: '#4285F4' }} />;
  }
  if (provider === 'claude') {
    return <ClaudeMarkIcon className="w-4 h-4 shrink-0" style={{ color: '#D97757' }} />;
  }
  if (provider === 'orchestrator') {
    return <CpuIcon className="w-4 h-4 shrink-0" style={{ color: 'var(--text-secondary)' }} />;
  }
  return <CpuIcon className="w-4 h-4 shrink-0" style={{ color: 'var(--text-muted)' }} />;
}

export function ModelPicker({
  id,
  value,
  engine,
  models,
  loading = false,
  onRefresh,
  onChange,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [hoveredFamily, setHoveredFamily] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customDraft, setCustomDraft] = useState('');
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    openUp: boolean;
    subOnLeft: boolean;
    narrow: boolean;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const groups = useMemo(() => groupModelsByFamily(models), [models]);
  const selectedDisplay = useMemo(() => formatModelDisplay(value, models), [value, models]);

  // Default active sub-panel to currently selected family (or first family) when opening
  const activeGroup = useMemo(() => {
    const target = hoveredFamily || selectedDisplay?.family || groups[0]?.family;
    return groups.find((g) => g.family === target) ?? groups[0] ?? null;
  }, [groups, hoveredFamily, selectedDisplay?.family]);

  const computePos = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 12;
    const mainW = Math.min(286, vw - pad * 2);
    const subW = 166;
    const narrow = vw < 560;

    let left = rect.left;
    if (left + mainW > vw - pad) left = vw - pad - mainW;
    if (left < pad) left = pad;

    const spaceRight = vw - (left + mainW + 8) - pad;
    const subOnLeft = !narrow && spaceRight < subW && left - subW - 8 >= pad;

    const spaceBelow = vh - rect.bottom - pad;
    const spaceAbove = rect.top - pad;
    const openUp = spaceBelow < 330 && spaceAbove > spaceBelow;
    const top = openUp ? rect.top - 6 : rect.bottom + 6;

    setCoords({ top, left, openUp, subOnLeft, narrow });
  };

  useLayoutEffect(() => {
    if (!open) return;
    computePos();
    const onResize = () => computePos();
    const onScroll = (e: Event) => {
      if (popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) {
        return;
      }
      computePos();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setCustomOpen(false);
      return;
    }
    setHoveredFamily(selectedDisplay?.family ?? groups[0]?.family ?? null);
    setCustomDraft(value);
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, selectedDisplay?.family, groups, value]);

  // For non-agy/antigravity engines (claude / codex / mock), still allow clean direct text or quick presets
  const supportsAgyCatalog = engine === 'agy' || engine === 'antigravity-app';

  if (!supportsAgyCatalog) {
    return (
      <input
        id={id}
        type="text"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={
          engine === 'claude'
            ? '留空默认，例如：claude-sonnet-4-5'
            : engine === 'codex'
              ? '留空默认，例如：o3 / gpt-5'
              : 'Mock 引擎无需填写模型'
        }
        disabled={engine === 'mock'}
        className="field-input font-mono"
      />
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="field-input flex items-center justify-between gap-2 text-left cursor-pointer"
        style={{
          borderColor: open ? 'var(--text-primary)' : undefined,
        }}
      >
        <span className="flex items-center gap-2 min-w-0 flex-1">
          {selectedDisplay ? (
            <>
              <ProviderGlyph provider={selectedDisplay.provider} />
              <span className="text-[13.5px] font-medium truncate">
                {selectedDisplay.family}
              </span>
              {selectedDisplay.effort && (
                <span
                  className="text-[12px] shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {selectedDisplay.effort}
                </span>
              )}
            </>
          ) : (
            <span className="text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
              默认模型（由引擎自动选择）
            </span>
          )}
        </span>
        <ChevronDownIcon
          className={`w-3.5 h-3.5 shrink-0 opacity-60 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={popoverRef}
            className="fixed z-[95] ui-chrome"
            style={{
              top: coords.top,
              left: coords.left,
              transform: coords.openUp ? 'translateY(-100%)' : undefined,
            }}
          >
            <div className="relative flex items-start">
              {/* Left Panel: Model Families (Antigravity Desktop style) */}
              <div
                role="listbox"
                aria-label="选择模型"
                className="w-[286px] max-w-[calc(100vw-24px)] rounded-xl overflow-hidden flex flex-col"
                style={{
                  background: 'var(--surface)',
                  border: '1px solid var(--border-strong)',
                  boxShadow: 'var(--shadow-modal)',
                }}
              >
                {/* Header: 模型 + quiet refresh icon */}
                <div
                  className="px-3.5 py-2.5 flex items-center justify-between"
                  style={{ borderBottom: '1px solid var(--border)' }}
                >
                  <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    模型
                  </span>
                  <button
                    type="button"
                    onClick={onRefresh}
                    disabled={loading}
                    className="p-1 rounded-md cursor-pointer transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-45"
                    style={{ background: 'transparent', border: 'none', color: 'var(--text-muted)' }}
                    aria-label="刷新模型列表"
                    title="刷新本机 agy 可用模型列表"
                  >
                    <RefreshIcon className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                {/* Default auto option + Family rows */}
                <div className="p-1.5 space-y-0.5 max-h-[320px] overflow-y-auto drawer-scroll">
                  <button
                    type="button"
                    role="option"
                    aria-selected={value === ''}
                    onMouseEnter={() => setHoveredFamily(null)}
                    onClick={() => {
                      onChange('');
                      setOpen(false);
                    }}
                    className="w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                    style={{
                      background: value === '' ? 'var(--nav-active-bg)' : 'transparent',
                      border: 'none',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <span className="text-[13.5px] font-medium">默认模型</span>
                    {value === '' && <CheckIcon className="w-3.5 h-3.5 shrink-0" />}
                  </button>

                  {groups.map((grp) => {
                    const isSelectedFamily = selectedDisplay?.family === grp.family;
                    const isActiveHover = activeGroup?.family === grp.family;
                    const selectedVariant = grp.variants.find((v) => v.id === value);
                    const defaultHint =
                      selectedVariant?.shortLabel ??
                      grp.variants.find((v) => v.rank === 3)?.shortLabel ??
                      grp.variants[0]?.shortLabel;

                    return (
                      <div key={grp.family}>
                        <button
                          type="button"
                          onMouseEnter={() => setHoveredFamily(grp.family)}
                          onFocus={() => setHoveredFamily(grp.family)}
                          onClick={() => {
                            if (coords.narrow) {
                              setHoveredFamily((cur) => (cur === grp.family ? null : grp.family));
                            } else {
                              setHoveredFamily(grp.family);
                            }
                          }}
                          className="w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                          style={{
                            background: isActiveHover ? 'var(--nav-active-bg)' : 'transparent',
                            border: 'none',
                            color: 'var(--text-primary)',
                          }}
                        >
                          <span className="flex items-center gap-2 min-w-0 flex-1">
                            <ProviderGlyph provider={grp.provider} />
                            <span
                              className={`text-[13.5px] truncate ${
                                isSelectedFamily ? 'font-semibold' : 'font-medium'
                              }`}
                            >
                              {grp.family}
                            </span>
                            {defaultHint && (
                              <span
                                className="text-[12px] shrink-0"
                                style={{
                                  color: isSelectedFamily
                                    ? 'var(--text-primary)'
                                    : 'var(--text-muted)',
                                }}
                              >
                                {defaultHint}
                              </span>
                            )}
                          </span>
                          <ChevronRightIcon
                            className="w-3.5 h-3.5 shrink-0 opacity-55"
                          />
                        </button>

                        {/* On narrow mobile screens, expand effort chips inline right below the tapped family */}
                        {coords.narrow && isActiveHover && (
                          <div className="px-2.5 py-1.5 flex flex-wrap gap-1.5">
                            {grp.variants.map((v) => {
                              const active = v.id === value;
                              return (
                                <button
                                  key={v.id}
                                  type="button"
                                  onClick={() => {
                                    onChange(v.id);
                                    setOpen(false);
                                  }}
                                  className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer"
                                  style={{
                                    background: active
                                      ? 'var(--btn-primary-bg)'
                                      : 'var(--surface-subtle)',
                                    color: active
                                      ? 'var(--btn-primary-fg)'
                                      : 'var(--text-primary)',
                                    border: '1px solid var(--border)',
                                  }}
                                >
                                  {v.label}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Custom Model ID Escape Hatch */}
                <div
                  className="p-2"
                  style={{
                    borderTop: '1px solid var(--border)',
                    background: 'var(--surface-subtle)',
                  }}
                >
                  {customOpen ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        autoFocus
                        spellCheck={false}
                        value={customDraft}
                        onChange={(e) => setCustomDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            onChange(customDraft.trim());
                            setOpen(false);
                          }
                        }}
                        placeholder="输入自定义模型 ID…"
                        className="field-input popover-search-input font-mono flex-1"
                        style={{ minHeight: 28, padding: '2px 8px', fontSize: 12 }}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm shrink-0"
                        style={{ minHeight: 28, padding: '0 9px', fontSize: 12 }}
                        onClick={() => {
                          onChange(customDraft.trim());
                          setOpen(false);
                        }}
                      >
                        确定
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setCustomOpen(true)}
                      className="w-full px-2 py-1 rounded-md text-left text-xs cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--text-muted)',
                      }}
                    >
                      自定义模型 ID…
                    </button>
                  )}
                </div>
              </div>

              {/* Right Cascading Sub-Panel: 思考力度 (Desktop) */}
              {!coords.narrow && activeGroup && (
                <div
                  role="listbox"
                  aria-label={`${activeGroup.family} ${activeGroup.subHeading}`}
                  className="w-[166px] rounded-xl overflow-hidden shrink-0"
                  style={{
                    position: 'absolute',
                    top: 0,
                    ...(coords.subOnLeft ? { right: 'calc(100% + 8px)' } : { left: 'calc(100% + 8px)' }),
                    background: 'var(--surface)',
                    border: '1px solid var(--border-strong)',
                    boxShadow: 'var(--shadow-modal)',
                  }}
                >
                  <div
                    className="px-3.5 py-2.5 text-[12.5px] font-medium"
                    style={{
                      color: 'var(--text-muted)',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    {activeGroup.subHeading}
                  </div>
                  <div className="p-1.5 space-y-0.5">
                    {activeGroup.variants.map((v) => {
                      const active = v.id === value;
                      return (
                        <button
                          key={v.id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => {
                            onChange(v.id);
                            setOpen(false);
                          }}
                          className="w-full px-3 py-2 rounded-lg text-left flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                          style={{
                            background: active ? 'var(--nav-active-bg)' : 'transparent',
                            border: 'none',
                            color: 'var(--text-primary)',
                          }}
                        >
                          <span className={`text-[13.5px] ${active ? 'font-semibold' : 'font-normal'}`}>
                            {v.label}
                          </span>
                          {active && <CheckIcon className="w-3.5 h-3.5 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
