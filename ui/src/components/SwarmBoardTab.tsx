import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChessPieceIcon, resolveMemberPiece } from "../chess-pieces";
import type { DashboardClient } from "../client";
import type {
  SwarmBoardMessage,
  SwarmChannelRecord,
  SwarmMember,
  SwarmTag,
} from "../types";
import { MarkdownView } from "../markdown";
import { formatRelativeAge } from "../utils";
import { ImageIcon, SearchIcon, SendIcon } from "./Icons";

interface SwarmBoardTabProps {
  client: DashboardClient;
  swarmId: string;
  channels: SwarmChannelRecord[];
  members: SwarmMember[];
  messages: SwarmBoardMessage[];
  initialChannel?: string;
  composerPrefill?: string;
  canMutate: boolean;
  nowMs: number;
  onRefresh: () => Promise<void> | void;
  onJumpToTask: (taskId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const AUTHOR_COLORS = [
  "#818cf8",
  "#34d399",
  "#fbbf24",
  "#60a5fa",
  "#f472b6",
  "#a78bfa",
  "#2dd4bf",
  "#fb923c",
];

function authorColor(name: string): string {
  if (name === "coordinator") return "#818cf8";
  let h = 0;
  for (let i = 0; i < name.length; i += 1) {
    h = (h * 31 + name.charCodeAt(i)) >>> 0;
  }
  return AUTHOR_COLORS[h % AUTHOR_COLORS.length]!;
}

export const SwarmBoardTab: React.FC<SwarmBoardTabProps> = ({
  client,
  swarmId,
  channels,
  members,
  messages,
  initialChannel,
  composerPrefill,
  canMutate,
  nowMs,
  onRefresh,
  onJumpToTask,
  onToast,
}) => {
  const [activeChannel, setActiveChannel] = useState<string>(initialChannel || "");
  const [search, setSearch] = useState("");
  const [authorFilter, setAuthorFilter] = useState("");
  const [tagFilter, setTagFilter] = useState<"" | SwarmTag>("");
  const [follow, setFollow] = useState(true);
  const [showFilters, setShowFilters] = useState(false);

  const [draftChannel, setDraftChannel] = useState("main");
  const [draftText, setDraftText] = useState("");
  const [wakeOnPost, setWakeOnPost] = useState(true);
  const [sending, setSending] = useState(false);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (initialChannel !== undefined) setActiveChannel(initialChannel);
  }, [initialChannel]);

  useEffect(() => {
    if (composerPrefill) {
      setDraftText((prev) => (prev ? prev : composerPrefill));
    }
  }, [composerPrefill]);

  const channelCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of messages) {
      map.set(m.channel, (map.get(m.channel) ?? 0) + 1);
    }
    return map;
  }, [messages]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return messages.filter((m) => {
      if (activeChannel && m.channel !== activeChannel) return false;
      if (authorFilter && m.author !== authorFilter) return false;
      if (tagFilter && !m.tags.includes(tagFilter)) return false;
      if (q) {
        const hay = `${m.seq} ${m.author} ${m.channel} ${m.text} ${m.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeChannel, authorFilter, messages, search, tagFilter]);

  useEffect(() => {
    if (follow && feedEndRef.current) {
      feedEndRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [filtered.length, follow]);

  const handleSend = async () => {
    const trimmed = draftText.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      await client.runSwarmAction({
        action: "post",
        swarm_id: swarmId,
        author: "coordinator",
        channel: draftChannel,
        text: trimmed,
        wake: wakeOnPost,
      });
      setDraftText("");
      onToast("Posted to board", "success");
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSending(false);
    }
  };

  const insertToken = (token: string) => {
    setDraftText((prev) => (prev && !prev.endsWith(" ") ? `${prev} ${token} ` : `${prev}${token} `));
  };

  return (
    <div className="swarm-board-pane">
      {/* Toolbar */}
      <div className="board-toolbar">
        <div className="board-search-row">
          <div className="search-wrap">
            <SearchIcon size={13} className="search-icon" />
            <input
              type="text"
              className="search-input"
              placeholder="Search board messages, @mentions, #seq…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <button
            type="button"
            className={`btn xs ghost ${showFilters ? "active" : ""}`}
            onClick={() => setShowFilters((s) => !s)}
          >
            Filters
          </button>
          <label className="inline-toggle xs">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
            <span>Follow</span>
          </label>
        </div>

        {/* Channel tabs */}
        <div className="channel-pills">
          <button
            type="button"
            className={`filter-chip xs ${activeChannel === "" ? "active" : ""}`}
            onClick={() => setActiveChannel("")}
          >
            All <span className="chip-count">{messages.length}</span>
          </button>
          {channels.map((ch) => (
            <button
              key={ch.name}
              type="button"
              className={`filter-chip xs ${activeChannel === ch.name ? "active" : ""}`}
              onClick={() => {
                setActiveChannel(ch.name);
                setDraftChannel(ch.name);
              }}
            >
              #{ch.name} <span className="chip-count">{channelCounts.get(ch.name) ?? 0}</span>
            </button>
          ))}
        </div>

        {showFilters && (
          <div className="board-filter-row">
            <select
              className="select xs"
              value={authorFilter}
              onChange={(e) => setAuthorFilter(e.target.value)}
              aria-label="Filter by author"
            >
              <option value="">From anyone</option>
              {members.map((m) => (
                <option key={m.name} value={m.name}>
                  @{m.name}
                </option>
              ))}
            </select>
            <select
              className="select xs"
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value as "" | SwarmTag)}
              aria-label="Filter by tag"
            >
              <option value="">Any tag</option>
              <option value="done">[done]</option>
              <option value="checkpoint">[checkpoint]</option>
              <option value="stall">[stall]</option>
              <option value="quota">[quota]</option>
            </select>
            {(authorFilter || tagFilter || search) && (
              <button
                type="button"
                className="link-btn xs"
                onClick={() => {
                  setAuthorFilter("");
                  setTagFilter("");
                  setSearch("");
                }}
              >
                Clear
              </button>
            )}
          </div>
        )}
      </div>

      {/* Messages Feed */}
      <div className="board-feed">
        {filtered.length === 0 ? (
          <div className="empty-state">
            <div>No board messages match current filters.</div>
          </div>
        ) : (
          filtered.map((msg) => {
            const authorMember = members.find((m) => m.name === msg.author);
            const authorPiece = resolveMemberPiece(authorMember ?? { name: msg.author });
            return (
            <article
              key={msg.seq}
              className={`board-msg kind-${msg.kind ?? "message"}`}
            >
              <div className="board-msg-head">
                <span className="chip xs subtle mono">#{msg.seq}</span>
                <span
                  className="board-author mono"
                  style={{ color: authorColor(msg.author) }}
                >
                  <ChessPieceIcon kind={authorPiece.kind} size={12} style={{ color: authorPiece.accent }} />
                  @{msg.author}
                </span>
                <span className="chip xs subtle">#{msg.channel}</span>
                {msg.kind && msg.kind !== "message" && (
                  <span className="chip xs accent-soft">{msg.kind.replace("_", " ")}</span>
                )}
                {msg.tags.map((tag) => (
                  <span
                    key={tag}
                    className={`chip xs ${tag === "done" ? "ok" : tag === "stall" || tag === "quota" ? "err" : "warn"}`}
                  >
                    [{tag}]
                  </span>
                ))}
                <span className="meta-spacer" />
                {msg.taskId && (
                  <button
                    type="button"
                    className="link-btn xs mono"
                    onClick={() => onJumpToTask(msg.taskId!)}
                  >
                    {msg.taskId.slice(-6)}
                  </button>
                )}
                <span className="mono muted xs">{formatRelativeAge(msg.timestamp, nowMs)}</span>
              </div>

              <div className="board-msg-body">
                <MarkdownView source={msg.text} onOpenLink={(url) => void client.openExternalLink(url)} />
              </div>

              {(msg.mentions.length > 0 ||
                msg.channelMentions.length > 0 ||
                msg.citations.length > 0 ||
                msg.screenshots.length > 0) && (
                <div className="board-msg-foot">
                  {msg.mentions.map((m) => (
                    <span key={m} className="chip xs accent-soft mono">
                      @{m}
                    </span>
                  ))}
                  {msg.channelMentions.map((c) => (
                    <span key={c} className="chip xs running mono">
                      @#{c}
                    </span>
                  ))}
                  {msg.citations.map((seq) => (
                    <span key={seq} className="chip xs subtle mono">
                      ref #{seq}
                    </span>
                  ))}
                  {msg.screenshots.map((shot, i) => (
                    <span key={`${shot.path}-${i}`} className="chip xs ok">
                      <ImageIcon size={10} /> {shot.caption || shot.path.split(/[\\/]/).pop()}
                    </span>
                  ))}
                </div>
              )}
            </article>
            );
          })
        )}
        <div ref={feedEndRef} />
      </div>

      {/* Interactive Composer */}
      {canMutate && (
        <div className="board-composer">
          <div className="composer-chips">
            <select
              className="select xs"
              value={draftChannel}
              onChange={(e) => setDraftChannel(e.target.value)}
              aria-label="Target channel"
            >
              {channels.filter((c) => !c.archived).map((c) => (
                <option key={c.name} value={c.name}>
                  #{c.name}
                </option>
              ))}
            </select>
            {members
              .filter((m) => m.role !== "coordinator" && m.status !== "killed")
              .slice(0, 6)
              .map((m) => (
                <button
                  key={m.name}
                  type="button"
                  className="chip xs clickable mono"
                  onClick={() => insertToken(`@${m.name}`)}
                >
                  @{m.name}
                </button>
              ))}
            <button
              type="button"
              className="chip xs clickable mono"
              onClick={() => insertToken("@all")}
            >
              @all
            </button>
            <button
              type="button"
              className="chip xs clickable"
              onClick={() => insertToken("[checkpoint]")}
            >
              [checkpoint]
            </button>
            <button
              type="button"
              className="chip xs clickable"
              onClick={() => insertToken("[done]")}
            >
              [done]
            </button>
          </div>
          <div className="composer-input-row">
            <textarea
              className="composer-textarea"
              rows={2}
              placeholder="Post message to swarm board (Cmd/Ctrl+Enter to send)…"
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="composer-actions">
              <label className="inline-toggle xs" title="Wake mentioned waiting/stopped workers">
                <input
                  type="checkbox"
                  checked={wakeOnPost}
                  onChange={(e) => setWakeOnPost(e.target.checked)}
                />
                <span>Wake</span>
              </label>
              <button
                type="button"
                className="btn sm primary"
                disabled={sending || !draftText.trim()}
                onClick={() => void handleSend()}
              >
                <SendIcon size={12} /> {sending ? "Sending…" : "Send"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
