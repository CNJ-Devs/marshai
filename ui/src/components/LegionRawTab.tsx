import React, { useEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type { DashboardLegionRawResponse, LegionRawFileKind } from "../types";
import { copyText, formatBytes } from "../utils";
import { CopyIcon, RefreshIcon } from "./Icons";

interface LegionRawTabProps {
  client: DashboardClient;
  legionId: string;
  refreshTick?: number;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const RAW_FILES: Array<{ key: LegionRawFileKind; label: string }> = [
  { key: "members", label: "members.json" },
  { key: "board", label: "board.jsonl" },
  { key: "meta", label: "meta.json" },
  { key: "plan", label: "plan.json" },
  { key: "view", label: "view.json" },
];

export const LegionRawTab: React.FC<LegionRawTabProps> = ({ client, legionId, refreshTick, onToast }) => {
  const [file, setFile] = useState<LegionRawFileKind>("members");
  const [data, setData] = useState<DashboardLegionRawResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const load = async (target: LegionRawFileKind) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    setData((prev) => prev?.legion_id === legionId && prev.file === target ? prev : null);
    try {
      const res = await client.getLegionRaw(legionId, target);
      if (seq === requestSeq.current) setData(res);
    } catch (err) {
      if (seq === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    void load(file);
    return () => { requestSeq.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, legionId, file, refreshTick]);

  const handleCopy = async () => {
    if (!data?.content) return;
    const ok = await copyText(data.content);
    onToast(ok ? `Copied ${file}` : "Copy failed", ok ? "success" : "error");
  };

  const lineCount = data?.content ? data.content.split(/\r?\n/).length : 0;

  return (
    <div className="legion-raw-pane">
      <div className="raw-toolbar">
        <div className="segmented xs">
          {RAW_FILES.map((item) => (
            <button
              key={item.key}
              type="button"
              className={file === item.key ? "active" : ""}
              onClick={() => setFile(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <span className="meta-spacer" />
        <button
          type="button"
          className="icon-btn ghost xs"
          onClick={() => void load(file)}
          title="Reload file"
        >
          <RefreshIcon size={12} className={loading ? "spin" : ""} />
        </button>
        <button
          type="button"
          className="btn xs ghost"
          disabled={!data?.content}
          onClick={handleCopy}
        >
          <CopyIcon size={12} /> Copy
        </button>
      </div>

      <div className="raw-meta-bar xs muted mono">
        {data ? (
          <>
            <span>{data.exists ? formatBytes(data.bytes) : "not created"}</span>
            <span>·</span>
            <span>{lineCount} lines</span>
            {data.truncated && <span className="chip xs warn">truncated</span>}
          </>
        ) : (
          loading && <span>Loading…</span>
        )}
      </div>

      {error ? (
        <div className="callout err margin-sm">{error}</div>
      ) : (
        <pre className="legion-raw-pre mono">
          {data && (data.exists ? data.content : `(No ${file} file yet for this legion.)`)}
        </pre>
      )}
    </div>
  );
};
