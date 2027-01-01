import { useMemo, useState } from 'react';
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from './Icons.js';

export type TimePreset = 'all' | 'today' | '3d' | '7d' | '30d' | 'custom';

interface DateRangePickerProps {
  preset: TimePreset;
  startDate: string; // YYYY-MM-DD or ''
  endDate: string; // YYYY-MM-DD or ''
  onChange: (next: { preset: TimePreset; startDate: string; endDate: string }) => void;
  onClose: () => void;
}

const PRESETS: { key: Exclude<TimePreset, 'custom'>; label: string }[] = [
  { key: 'all', label: '全部时间' },
  { key: 'today', label: '今天' },
  { key: '3d', label: '近 3 天' },
  { key: '7d', label: '近 7 天' },
  { key: '30d', label: '近 30 天' },
];

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

function toYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseYmd(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Custom Vercel / Linear / shadcn-inspired monochrome date-range calendar popover.
 * Replaces ugly native browser <input type="date"> completely.
 */
export function DateRangePicker({
  preset,
  startDate,
  endDate,
  onChange,
  onClose,
}: DateRangePickerProps) {
  const today = useMemo(() => new Date(), []);
  const todayStr = useMemo(() => toYmd(today), [today]);

  const initialMonth = useMemo(() => {
    const parsed = parseYmd(startDate) ?? parseYmd(endDate) ?? today;
    return new Date(parsed.getFullYear(), parsed.getMonth(), 1);
  }, [startDate, endDate, today]);

  const [viewMonth, setViewMonth] = useState<Date>(initialMonth);
  const [draftStart, setDraftStart] = useState(startDate);
  const [draftEnd, setDraftEnd] = useState(endDate);
  const [hoverDay, setHoverDay] = useState<string | null>(null);

  const calendarCells = useMemo(() => {
    const year = viewMonth.getFullYear();
    const month = viewMonth.getMonth();
    const first = new Date(year, month, 1);
    // Monday = 0 ... Sunday = 6
    const offset = (first.getDay() + 6) % 7;
    const gridStart = new Date(year, month, 1 - offset);
    const cells: { ymd: string; day: number; inMonth: boolean }[] = [];
    for (let i = 0; i < 42; i++) {
      const cur = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      cells.push({
        ymd: toYmd(cur),
        day: cur.getDate(),
        inMonth: cur.getMonth() === month,
      });
    }
    return cells;
  }, [viewMonth]);

  function handleDayClick(ymd: string) {
    if (!draftStart || (draftStart && draftEnd)) {
      setDraftStart(ymd);
      setDraftEnd('');
      return;
    }
    if (ymd < draftStart) {
      setDraftEnd(draftStart);
      setDraftStart(ymd);
    } else {
      setDraftEnd(ymd);
    }
  }

  function handleApplyCustom() {
    if (!draftStart) return;
    onChange({
      preset: 'custom',
      startDate: draftStart,
      endDate: draftEnd || draftStart,
    });
    onClose();
  }

  // Range preview bounds while selecting end date
  const rangeMin =
    draftStart && !draftEnd && hoverDay
      ? draftStart < hoverDay
        ? draftStart
        : hoverDay
      : draftStart;
  const rangeMax =
    draftStart && !draftEnd && hoverDay
      ? draftStart < hoverDay
        ? hoverDay
        : draftStart
      : draftEnd || draftStart;

  const monthTitle = `${viewMonth.getFullYear()} 年 ${viewMonth.getMonth() + 1} 月`;

  return (
    <div
      className="filter-popover flex flex-col sm:flex-row overflow-hidden ui-chrome"
      style={{ width: 'max-content', maxWidth: 'calc(100vw - 32px)' }}
    >
      {/* Left Quick Presets Rail */}
      <div
        className="w-full sm:w-36 p-2.5 flex sm:flex-col gap-1 overflow-x-auto shrink-0"
        style={{
          background: 'var(--surface-subtle)',
          borderBottom: '1px solid var(--border)',
          borderRight: '1px solid var(--border)',
        }}
      >
        {PRESETS.map((p) => {
          const active = preset === p.key;
          return (
            <button
              key={p.key}
              type="button"
              onClick={() => {
                onChange({ preset: p.key, startDate: '', endDate: '' });
                onClose();
              }}
              className="px-2.5 py-1.5 rounded-lg text-left text-[13px] flex items-center justify-between gap-2 whitespace-nowrap cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
              style={{
                background: active ? 'var(--surface)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: active ? 600 : 400,
                boxShadow: active ? 'var(--shadow-card)' : 'none',
                border: 'none',
              }}
            >
              <span>{p.label}</span>
              {active && <CheckIcon className="w-3.5 h-3.5 shrink-0" />}
            </button>
          );
        })}
      </div>

      {/* Right Clean Monochrome Calendar */}
      <div className="p-3.5 w-[276px] space-y-3">
        {/* Month Navigation */}
        <div className="flex items-center justify-between">
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            style={{ width: 28, height: 28 }}
            aria-label="上个月"
            onClick={() =>
              setViewMonth((m) => new Date(m.getFullYear(), m.getMonth() - 1, 1))
            }
          >
            <ChevronLeftIcon className="w-4 h-4" />
          </button>
          <span className="text-[13.5px] font-semibold tabular-nums">{monthTitle}</span>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            style={{ width: 28, height: 28 }}
            aria-label="下个月"
            onClick={() =>
              setViewMonth((m) => new Date(m.getFullYear(), m.getMonth() + 1, 1))
            }
          >
            <ChevronRightIcon className="w-4 h-4" />
          </button>
        </div>

        {/* Weekday Headers */}
        <div className="grid grid-cols-7 text-center">
          {WEEKDAYS.map((w) => (
            <span
              key={w}
              className="text-[11.5px] font-medium py-1"
              style={{ color: 'var(--text-muted)' }}
            >
              {w}
            </span>
          ))}
        </div>

        {/* 6x7 Day Cells */}
        <div
          className="grid grid-cols-7 gap-y-0.5"
          onMouseLeave={() => setHoverDay(null)}
        >
          {calendarCells.map((cell) => {
            const isStart = Boolean(rangeMin && cell.ymd === rangeMin);
            const isEnd = Boolean(rangeMax && cell.ymd === rangeMax);
            const isEndpoint = isStart || isEnd;
            const isInRange = Boolean(
              rangeMin && rangeMax && cell.ymd > rangeMin && cell.ymd < rangeMax,
            );
            const isToday = cell.ymd === todayStr;

            return (
              <button
                key={cell.ymd}
                type="button"
                onClick={() => handleDayClick(cell.ymd)}
                onMouseEnter={() => {
                  if (draftStart && !draftEnd) setHoverDay(cell.ymd);
                }}
                className="h-8 w-full flex items-center justify-center text-[13px] tabular-nums cursor-pointer transition-colors relative"
                style={{
                  border: 'none',
                  borderRadius: isEndpoint
                    ? 8
                    : isInRange
                      ? 0
                      : 8,
                  background: isEndpoint
                    ? 'var(--btn-primary-bg)'
                    : isInRange
                      ? 'var(--nav-active-bg)'
                      : 'transparent',
                  color: isEndpoint
                    ? 'var(--btn-primary-fg)'
                    : cell.inMonth
                      ? 'var(--text-primary)'
                      : 'var(--text-muted)',
                  opacity: cell.inMonth || isEndpoint ? 1 : 0.45,
                  fontWeight: isEndpoint || isToday ? 600 : 400,
                }}
              >
                <span>{cell.day}</span>
                {isToday && !isEndpoint && (
                  <span
                    className="w-1 h-1 rounded-full absolute bottom-1"
                    style={{ background: 'var(--text-primary)' }}
                  />
                )}
              </button>
            );
          })}
        </div>

        {/* Selected Range Display & Apply Footer */}
        <div
          className="pt-2.5 flex items-center justify-between gap-2"
          style={{ borderTop: '1px solid var(--border)' }}
        >
          <span className="text-xs font-mono truncate" style={{ color: 'var(--text-secondary)' }}>
            {draftStart
              ? draftEnd && draftEnd !== draftStart
                ? `${draftStart.slice(5)} ~ ${draftEnd.slice(5)}`
                : draftStart.slice(5)
              : '点选起止日期'}
          </span>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ minHeight: 26, padding: '0 8px' }}
              onClick={() => {
                setDraftStart('');
                setDraftEnd('');
                onChange({ preset: 'all', startDate: '', endDate: '' });
                onClose();
              }}
            >
              重置
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ minHeight: 26, padding: '0 10px' }}
              disabled={!draftStart}
              onClick={handleApplyCustom}
            >
              应用
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
