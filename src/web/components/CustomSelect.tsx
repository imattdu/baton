import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, ChevronDownIcon, SearchIcon } from './Icons.js';

export interface CustomSelectOption {
  value: string;
  label: string;
  description?: string;
  badge?: string;
  mono?: boolean;
  keywords?: string;
  disabled?: boolean;
}

interface CustomSelectProps {
  id?: string;
  ariaLabel?: string;
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  icon?: ReactNode;
  variant?: 'field' | 'pill';
  size?: 'sm' | 'md';
  searchable?: boolean;
  searchPlaceholder?: string;
  align?: 'left' | 'right';
  menuWidth?: number;
  footerHint?: string;
  disabled?: boolean;
  className?: string;
}

export function CustomSelect({
  id,
  ariaLabel,
  value,
  options,
  onChange,
  placeholder = '请选择…',
  icon,
  variant = 'field',
  size = 'md',
  searchable = false,
  searchPlaceholder = '搜索选项…',
  align = 'left',
  menuWidth,
  footerHint,
  disabled = false,
  className = '',
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
    openUp: boolean;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value],
  );

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.description ?? '').toLowerCase().includes(q) ||
        (opt.badge ?? '').toLowerCase().includes(q) ||
        (opt.keywords ?? '').toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q),
    );
  }, [options, query]);

  const computePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const padding = 10;
    const targetW = Math.min(vw - padding * 2, Math.max(menuWidth ?? rect.width, rect.width, 200));

    let left = align === 'right' ? rect.right - targetW : rect.left;
    if (left + targetW > vw - padding) left = vw - padding - targetW;
    if (left < padding) left = padding;

    const spaceBelow = vh - rect.bottom - padding;
    const spaceAbove = rect.top - padding;
    const openUp = spaceBelow < 240 && spaceAbove > spaceBelow;
    const availableHeight = Math.max(160, Math.min(340, (openUp ? spaceAbove : spaceBelow) - 8));
    const top = openUp ? rect.top - 6 : rect.bottom + 6;

    setCoords({ top, left, width: targetW, maxHeight: availableHeight, openUp });
  };

  useLayoutEffect(() => {
    if (!open) return;
    computePosition();
    const onResize = () => computePosition();
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      computePosition();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, menuWidth, align]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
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
  }, [open]);

  const isPill = variant === 'pill';

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => !disabled && setOpen((v) => !v)}
        className={
          isPill
            ? `inline-flex items-center gap-1.5 px-2.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-colors max-w-full ${className}`
            : `field-input flex items-center justify-between gap-2 text-left cursor-pointer ${className}`
        }
        style={
          isPill
            ? {
                minHeight: 30,
                background: open ? 'var(--surface-hover)' : 'var(--surface-subtle)',
                border: `1px solid ${open ? 'var(--border-strong)' : 'var(--border)'}`,
                color: selectedOption && selectedOption.value ? 'var(--text-primary)' : 'var(--text-secondary)',
              }
            : {
                minHeight: size === 'sm' ? 30 : 36,
                padding: size === 'sm' ? '3px 9px' : '7px 11px',
                fontSize: size === 'sm' ? 12.5 : 13.5,
                borderColor: open ? 'var(--text-primary)' : undefined,
              }
        }
      >
        <span className="flex items-center gap-1.5 min-w-0 flex-1">
          {icon && <span className="shrink-0 opacity-75 flex items-center">{icon}</span>}
          <span
            className={`truncate ${selectedOption?.mono ? 'font-mono' : ''}`}
            style={{
              color: selectedOption ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            {selectedOption ? selectedOption.label : placeholder}
          </span>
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
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel || placeholder}
            className="fixed z-[90] rounded-xl overflow-hidden flex flex-col ui-chrome"
            style={{
              top: coords.top,
              left: coords.left,
              width: coords.width,
              maxHeight: coords.maxHeight,
              transform: coords.openUp ? 'translateY(-100%)' : undefined,
              background: 'var(--surface)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            {searchable && (
              <div className="p-2 shrink-0" style={{ borderBottom: '1px solid var(--border)' }}>
                <div className="relative">
                  <SearchIcon
                    className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    style={{ color: 'var(--text-muted)' }}
                  />
                  <input
                    type="search"
                    autoFocus
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={searchPlaceholder}
                    className="field-input popover-search-input pl-8"
                    style={{ minHeight: 30, padding: '4px 10px 4px 28px', fontSize: 12.5 }}
                  />
                </div>
              </div>
            )}

            <div className="flex-1 overflow-y-auto drawer-scroll p-1.5 space-y-0.5">
              {filteredOptions.length === 0 ? (
                <div
                  className="px-3 py-5 text-center text-xs"
                  style={{ color: 'var(--text-muted)' }}
                >
                  没有匹配的选项
                </div>
              ) : (
                filteredOptions.map((opt) => {
                  const active = opt.value === value;
                  return (
                    <button
                      key={opt.value || '__empty__'}
                      type="button"
                      role="option"
                      aria-selected={active}
                      disabled={opt.disabled}
                      onClick={() => {
                        if (opt.disabled) return;
                        onChange(opt.value);
                        setOpen(false);
                      }}
                      className="w-full px-2.5 py-2 rounded-lg text-left flex items-start justify-between gap-2.5 cursor-pointer transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
                      style={{
                        background: active ? 'var(--nav-active-bg)' : 'transparent',
                        border: 'none',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`text-[13px] leading-snug truncate ${
                              active ? 'font-semibold' : 'font-medium'
                            } ${opt.mono ? 'font-mono' : ''}`}
                          >
                            {opt.label}
                          </span>
                          {opt.badge && (
                            <span
                              className="text-[11px] tabular-nums shrink-0 px-1.5 py-0.5 rounded"
                              style={{
                                background: 'var(--chip-bg)',
                                color: 'var(--text-muted)',
                              }}
                            >
                              {opt.badge}
                            </span>
                          )}
                        </div>
                        {opt.description && (
                          <div
                            className="text-[11.5px] leading-snug truncate"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {opt.description}
                          </div>
                        )}
                      </div>
                      <span className="w-4 h-4 shrink-0 flex items-center justify-center mt-0.5">
                        {active && <CheckIcon className="w-3.5 h-3.5" />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            {footerHint && (
              <div
                className="px-3 py-2 text-[11px] leading-snug shrink-0"
                style={{
                  background: 'var(--surface-subtle)',
                  borderTop: '1px solid var(--border)',
                  color: 'var(--text-muted)',
                }}
              >
                {footerHint}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
