import React, { useState } from "react";
import { CheckIcon, CopyIcon } from "./components/Icons";
import { copyText } from "./utils";

interface MarkdownViewProps {
  source: string;
  onOpenLink?: (url: string) => void;
}

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    const ok = await copyText(code);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{lang || "text"}</span>
        <button type="button" className="icon-btn ghost xs" onClick={handleCopy} title="Copy code">
          {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
};

function renderInline(
  text: string,
  keyPrefix: string,
  onOpenLink?: (url: string) => void
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches: `code`, **bold**, *italic*, ~~strike~~, [label](url)
  const regex =
    /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*[^*\s][^*]*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={key} className="md-inline-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), key, onOpenLink)}</strong>);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(<del key={key}>{token.slice(2, -2)}</del>);
    } else if (match[2] && match[3]) {
      const label = match[2];
      const url = match[3];
      nodes.push(
        <a
          key={key}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="md-link"
          onClick={(e) => {
            if (onOpenLink) {
              e.preventDefault();
              onOpenLink(url);
            }
          }}
        >
          {label}
        </a>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/** Zero-dependency XSS-safe Markdown renderer (all text rendered via React nodes, no dangerouslySetInnerHTML). */
export const MarkdownView: React.FC<MarkdownViewProps> = ({ source, onOpenLink }) => {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block (CommonMark backtick fence + optional info string without backticks)
    const fenceMatch = /^(`{3,})([^`]*)$/.exec(trimmed);
    if (fenceMatch) {
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2]!.trim().split(/\s+/)[0] ?? "";
      const closeFenceRe = new RegExp(`^\`{${fenceLen},}$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeFenceRe.test((lines[i] ?? "").trim())) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(<CodeBlock key={`b-${blockKey++}`} lang={lang} code={codeLines.join("\n")} />);
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="md-hr" />);
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = renderInline(headingMatch[2]!, `h-${blockKey}`, onOpenLink);
      const cls = `md-h md-h${Math.min(level, 4)}`;
      if (level === 1) blocks.push(<h1 key={`b-${blockKey++}`} className={cls}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={`b-${blockKey++}`} className={cls}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={`b-${blockKey++}`} className={cls}>{content}</h3>);
      else blocks.push(<h4 key={`b-${blockKey++}`} className={cls}>{content}</h4>);
      i += 1;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        rows.push(splitTableRow(lines[i] ?? ""));
        i += 1;
      }
      const key = blockKey++;
      blocks.push(
        <div key={`b-${key}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h, `th-${key}-${ci}`, onOpenLink)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] ?? "", `td-${key}-${ri}-${ci}`, onOpenLink)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i]?.trim().startsWith(">") ?? false)) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const key = blockKey++;
      blocks.push(
        <blockquote key={`b-${key}`} className="md-quote">
          {quoteLines.map((ql, qi) => (
            <p key={qi}>{renderInline(ql, `q-${key}-${qi}`, onOpenLink)}</p>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered / task list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        const raw = (lines[i] ?? "").replace(/^\s*[-*+]\s+/, "");
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(raw);
        if (taskMatch) {
          items.push({ text: taskMatch[2]!, checked: taskMatch[1]!.toLowerCase() === "x" });
        } else {
          items.push({ text: raw });
        }
        i += 1;
      }
      const key = blockKey++;
      blocks.push(
        <ul key={`b-${key}`} className="md-list">
          {items.map((item, ii) => (
            <li key={ii} className={item.checked !== undefined ? "md-task-item" : undefined}>
              {item.checked !== undefined && (
                <input type="checkbox" checked={item.checked} readOnly />
              )}
              <span>{renderInline(item.text, `ul-${key}-${ii}`, onOpenLink)}</span>
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      const key = blockKey++;
      blocks.push(
        <ol key={`b-${key}`} className="md-list md-ol">
          {items.map((item, ii) => (
            <li key={ii}>{renderInline(item, `ol-${key}-${ii}`, onOpenLink)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      (paraLines.length === 0 ||
        !/^(#{1,6}\s+|`{3,}|>|[-*+]\s+|\d+\.\s+|(-{3,}|\*{3,}|_{3,})$)/.test((lines[i] ?? "").trim()))
    ) {
      paraLines.push(lines[i] ?? "");
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i] ?? "");
      i += 1;
    }
    const key = blockKey++;
    blocks.push(
      <p key={`b-${key}`} className="md-p">
        {renderInline(paraLines.join(" "), `p-${key}`, onOpenLink)}
      </p>
    );
  }

  return <div className="md-root">{blocks}</div>;
};
