import type { ReactNode } from 'react';

interface MarkdownContentProps {
  text: string;
  taskId?: string;
  taskFiles?: string[];
  /** Emphasize a leading "**结论**：..." paragraph as a clean callout card */
  highlightLeadConclusion?: boolean;
  /** Open matched deliverable file in-page instead of navigating to a new browser tab */
  onPreviewFile?: (index: number, filePath: string) => void;
}

function shortBasename(raw: string): string {
  const parts = raw.split(/[/\\]/);
  return parts[parts.length - 1] || raw;
}

function matchDeliverableFileIndex(
  rawFilePath: string,
  taskFiles?: string[],
): number {
  if (!taskFiles || taskFiles.length === 0) return -1;
  const clean = rawFilePath.replace(/^file:\/\//, '');
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // keep raw
  }
  const exact = taskFiles.findIndex((f) => f === decoded || f === clean);
  if (exact !== -1) return exact;
  const base = shortBasename(decoded);
  return taskFiles.findIndex((f) => shortBasename(f) === base);
}

/**
 * Strips Markdown formatting and long POSIX prefixes for crisp single-line previews in lists.
 */
export function stripMarkdownPreview(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/```[\s\S]*?```/g, ' [代码片段] ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/`([^`]+)`/g, (_m, inner: string) =>
      inner.startsWith('/') && inner.length > 20 ? shortBasename(inner) : inner,
    )
    .replace(/\/(?:Users|home|var|tmp|opt|Volumes)\/[A-Za-z0-9._~/-]+/g, (p) =>
      shortBasename(p),
    )
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*---+\s*$/gm, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderInline(
  text: string,
  taskId?: string,
  taskFiles?: string[],
  keyPrefix = 'in',
  onPreviewFile?: (index: number, filePath: string) => void,
): ReactNode[] {
  // Priority order: inline code | markdown link | bold | italic | bare POSIX path
  const tokenRe =
    /(`[^`\n]+`|\[[^\]]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*|\*[^*\s][^*\n]*?\*|\/(?:Users|home|var|tmp|opt|Volumes)\/[A-Za-z0-9._~/-]+)/g;

  const out: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    const tok = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      const inner = tok.slice(1, -1);
      const isLongPath = inner.startsWith('/') && inner.length > 22;
      out.push(
        <code
          key={key}
          title={isLongPath ? inner : undefined}
          className="md-inline-code"
        >
          {isLongPath ? shortBasename(inner) : inner}
        </code>,
      );
    } else if (tok.startsWith('[')) {
      const m = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (m) {
        const [, label, href] = m;
        if (/^https?:\/\//i.test(href)) {
          out.push(
            <a
              key={key}
              href={href}
              target="_blank"
              rel="noreferrer"
              className="md-link"
              title={href}
            >
              <span>{label}</span>
              <span aria-hidden="true" className="md-link-arrow">
                ↗
              </span>
            </a>,
          );
        } else if (/^file:\/\//i.test(href)) {
          const fileIdx = matchDeliverableFileIndex(href, taskFiles);
          if (taskId && fileIdx !== -1 && onPreviewFile && taskFiles) {
            out.push(
              <button
                key={key}
                type="button"
                onClick={() => onPreviewFile(fileIdx, taskFiles[fileIdx])}
                className="md-file-pill cursor-pointer"
                title={`在当前页预览：${href.replace(/^file:\/\//, '')}`}
              >
                {label}
              </button>,
            );
          } else if (taskId && fileIdx !== -1) {
            out.push(
              <a
                key={key}
                href={`/api/tasks/${encodeURIComponent(taskId)}/deliverable-file?index=${fileIdx}`}
                className="md-file-pill"
                title={href.replace(/^file:\/\//, '')}
              >
                {label}
              </a>,
            );
          } else {
            out.push(
              <code
                key={key}
                className="md-inline-code"
                title={href.replace(/^file:\/\//, '')}
              >
                {label}
              </code>,
            );
          }
        } else {
          // Reject unsafe protocols (javascript:, data:, etc.)
          out.push(<span key={key}>{label}</span>);
        }
      } else {
        out.push(tok);
      }
    } else if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      out.push(
        <strong key={key} className="font-semibold" style={{ color: 'var(--text-primary)' }}>
          {renderInline(tok.slice(2, -2), taskId, taskFiles, `${key}-b`, onPreviewFile)}
        </strong>,
      );
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
      out.push(
        <em key={key} className="italic">
          {renderInline(tok.slice(1, -1), taskId, taskFiles, `${key}-i`, onPreviewFile)}
        </em>,
      );
    } else if (/^\/(?:Users|home|var|tmp|opt|Volumes)\//.test(tok)) {
      const cleanPath = tok.replace(/[.,;:)）\]。，；：、]+$/, '');
      const trailing = tok.slice(cleanPath.length);
      const fileIdx = matchDeliverableFileIndex(cleanPath, taskFiles);
      out.push(
        <span key={key}>
          {taskId && fileIdx !== -1 && onPreviewFile && taskFiles ? (
            <button
              type="button"
              onClick={() => onPreviewFile(fileIdx, taskFiles[fileIdx])}
              className="md-file-pill cursor-pointer"
              title={`在当前页预览：${cleanPath}`}
            >
              {shortBasename(cleanPath)}
            </button>
          ) : (
            <code title={cleanPath} className="md-inline-code">
              {shortBasename(cleanPath)}
            </code>
          )}
          {trailing}
        </span>,
      );
    } else {
      out.push(tok);
    }
    lastIndex = match.index + tok.length;
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

interface ListItemNode {
  indent: number;
  ordered: boolean;
  text: string;
  children: ListItemNode[];
}

function parseListBlock(lines: string[], start: number): { items: ListItemNode[]; nextIndex: number; ordered: boolean } {
  const flat: { indent: number; ordered: boolean; text: string }[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(/^(\s*)(?:([-*+])|(\d+)\.)\s+(.*)$/);
    if (!m) break;
    flat.push({
      indent: m[1].replace(/\t/g, '  ').length,
      ordered: Boolean(m[3]),
      text: m[4].trim(),
    });
    i += 1;
  }

  const root: ListItemNode[] = [];
  const stack: ListItemNode[] = [];
  for (const row of flat) {
    const node: ListItemNode = { ...row, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].indent >= node.indent) {
      stack.pop();
    }
    if (stack.length === 0) {
      root.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }
  return { items: root, nextIndex: i, ordered: flat[0]?.ordered ?? false };
}

function renderListNodes(
  items: ListItemNode[],
  ordered: boolean,
  depth: number,
  taskId?: string,
  taskFiles?: string[],
  keyPrefix = 'list',
  onPreviewFile?: (index: number, filePath: string) => void,
): ReactNode {
  const Tag = ordered ? 'ol' : 'ul';
  const listClass = ordered
    ? depth === 0
      ? 'md-ol'
      : 'md-ol md-list-nested'
    : depth === 0
      ? 'md-ul'
      : 'md-ul md-list-nested';

  return (
    <Tag key={keyPrefix} className={listClass}>
      {items.map((item, idx) => (
        <li key={`${keyPrefix}-${idx}`} className="md-li">
          <span>{renderInline(item.text, taskId, taskFiles, `${keyPrefix}-${idx}`, onPreviewFile)}</span>
          {item.children.length > 0 &&
            renderListNodes(
              item.children,
              item.children[0].ordered,
              depth + 1,
              taskId,
              taskFiles,
              `${keyPrefix}-${idx}-sub`,
              onPreviewFile,
            )}
        </li>
      ))}
    </Tag>
  );
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

export function MarkdownContent({
  text,
  taskId,
  taskFiles,
  highlightLeadConclusion = false,
  onPreviewFile,
}: MarkdownContentProps) {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const lines = normalized.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip blank lines
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(/^```(\w*)\s*$/);
    if (fence) {
      const lang = fence[1];
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <div key={`b-${blockIdx++}`} className="md-code-wrap">
          {lang && <div className="md-code-lang">{lang}</div>}
          <pre className="md-pre">
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push(<hr key={`b-${blockIdx++}`} className="md-hr" />);
      i += 1;
      continue;
    }

    // Headings
    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2].trim(), taskId, taskFiles, `h-${blockIdx}`, onPreviewFile);
      const cls = level <= 2 ? 'md-h2' : 'md-h3';
      blocks.push(
        <h3 key={`b-${blockIdx++}`} className={cls}>
          {content}
        </h3>,
      );
      i += 1;
      continue;
    }

    // Markdown Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((cell, ci) => (
                  <th key={ci}>{renderInline(cell, taskId, taskFiles, `${key}-th-${ci}`, onPreviewFile)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_h, ci) => (
                    <td key={ci}>
                      {renderInline(row[ci] ?? '', taskId, taskFiles, `${key}-td-${ri}-${ci}`, onPreviewFile)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={`b-${blockIdx++}`} className="md-blockquote">
          {renderInline(quoteLines.join(' '), taskId, taskFiles, `q-${blockIdx}`, onPreviewFile)}
        </blockquote>,
      );
      continue;
    }

    // Unordered or Ordered List (with nested sub-lists)
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const { items, nextIndex, ordered } = parseListBlock(lines, i);
      blocks.push(
        renderListNodes(items, ordered, 0, taskId, taskFiles, `b-${blockIdx++}`, onPreviewFile),
      );
      i = nextIndex;
      continue;
    }

    // Regular Paragraph (collect contiguous prose lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const ct = cur.trim();
      if (
        !ct ||
        /^```/.test(ct) ||
        /^#{1,4}\s+/.test(ct) ||
        /^(?:---+|\*\*\*+|___+)$/.test(ct) ||
        ct.startsWith('>') ||
        /^\s*(?:[-*+]|\d+\.)\s+/.test(cur) ||
        (ct.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(ct);
      i += 1;
    }

    const paraText = paraLines.join('\n');
    const isLeadConclusion =
      highlightLeadConclusion &&
      blocks.length === 0 &&
      /^(?:\*\*结论\*\*|结论)\s*[：:]/.test(paraText);

    if (isLeadConclusion) {
      const bodyText = paraText.replace(/^(?:\*\*结论\*\*|结论)\s*[：:]\s*/, '');
      blocks.push(
        <div key={`b-${blockIdx++}`} className="md-lead-callout">
          <div className="md-lead-label">结论</div>
          <p className="md-lead-body">
            {renderInline(bodyText, taskId, taskFiles, `lead-${blockIdx}`, onPreviewFile)}
          </p>
        </div>,
      );
    } else {
      blocks.push(
        <p key={`b-${blockIdx++}`} className="md-p">
          {renderInline(paraText, taskId, taskFiles, `p-${blockIdx}`, onPreviewFile)}
        </p>,
      );
    }
  }

  return <div className="md-prose">{blocks}</div>;
}
