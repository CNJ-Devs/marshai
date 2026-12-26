import React, { useEffect, useState } from "react";
import type { DashboardClient } from "../client";
import type { DashboardSwarmRawResponse, SwarmRawFileKind } from "../types";
import { formatBytes } from "../utils";
import { CopyIcon, RefreshIcon } from "./Icons";

interface SwarmRawTabProps {
  client: DashboardClient;
  swarmId: string;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const RAW_FILES: Array<{ key: SwarmRawFileKind; label: string }> = [
  { key: "members", label: "members.json" },
  { key: "board", label: "board.jsonl" },
  { key: "meta", label: "meta.json" },
  { key: "plan", label: "plan.json" },
  { key: "view", label: "view.json" },
];

export const SwarmRawTab: React.FC<SwarmRawTabProps> = ({ client, swarmId, onToast }) => {
  const [file, setFile] = useState<SwarmRawFileKind>("members");
  const [data, setData] = useState<DashboardSwarmRawResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (target: SwarmRawFileKind) => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.getSwarmRaw(swarmId, target);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(file);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, swarmId, file]);

  const handleCopy = () => {
    if (!data?.content) return;
    void navigator.clipboard?.writeText(data.content).then(
      () => onToast(`Copied ${file}`, "success"),
      () => onToast("Copy failed", "error")
    );
  };

  const lineCount = data?.content ? data.content.split(/\r?\n/).length : 0;

  return (
    <div className="swarm-raw-pane">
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
          <span>Loading…</span>
        )}
      </div>

      {error ? (
        <div className="callout err margin-sm">{error}</div>
      ) : (
        <pre className="swarm-raw-pre mono">
          {data?.exists ? data.content : `(No ${file} file yet for this swarm.)`}
        </pre>
      )}
    </div>
  );
};
