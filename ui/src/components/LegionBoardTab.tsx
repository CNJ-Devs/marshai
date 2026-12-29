import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { parseBoardMessage, resolveMentionRecipients } from "../../../src/legion/mentions";
import { ChessPieceTile } from "../chess-pieces";
import type { DashboardClient } from "../client";
import { useRefControls } from "../context-refs";
import type {
  LegionBoardMessage,
  LegionChannelRecord,
  LegionMember,
  LegionTag,
} from "../types";
import { MarkdownView } from "../markdown";
import { formatRelativeAge } from "../utils";
import { DropdownSelect } from "./DropdownSelect";
import { ImageIcon, SearchIcon, SendIcon } from "./Icons";

interface LegionBoardTabProps {
  client: DashboardClient;
  legionId: string;
  channels: LegionChannelRecord[];
  members: LegionMember[];
  messages: LegionBoardMessage[];
  initialChannel?: string;
  composerPrefill?: string;
  onComposerPrefillConsumed?: () => void;
  canMutate: boolean;
  nowMs: number;
  onRefresh: () => Promise<void> | void;
  onJumpToTask: (taskId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

function wakePreview(text: string, members: LegionMember[], channels: LegionChannelRecord[]) {
  const parsed = parseBoardMessage(text);
  if (parsed.channelMentions.includes("main")) return "Use @all or @member instead of @#main.";
  const recipients = new Set(resolveMentionRecipients(parsed, members, channels, "coordinator"));
  const idle: string[] = [];
  const working: string[] = [];
  const held: string[] = [];
  for (const member of members) {
    if (member.role === "coordinator" || !recipients.has(member.name)) continue;
    const group = member.status === "waiting_for_human" ? held : member.status === "working" ? working : idle;
    group.push(`@${member.name}`);
  }
  if (!idle.length && !working.length && !held.length) return "Mention idle workers to wake them. Active workers keep running.";
  const names = (list: string[]) =>
    list.length > 3 ? `${list.slice(0, 3).join(", ")} +${list.length - 3}` : list.join(", ");
  return [
    idle.length ? `Will wake ${names(idle)} (idle)` : "No idle workers to wake",
    working.length ? `Already working ${names(working)}` : "",
    held.length ? `Waiting for a human ${names(held)}` : "",
  ].filter(Boolean).join(" · ");
}

export const LegionBoardTab: React.FC<LegionBoardTabProps> = ({
  client,
  legionId,
  channels,
  members,
  messages,
  initialChannel,
  composerPrefill,
  onComposerPrefillConsumed,
  canMutate,
  nowMs,
  onRefresh,
  onJumpToTask,
  onToast,
}) => {
  const refControls = useRefControls();
  const [activeChannel, setActiveChannel] = useState<string>(initialChannel || "");
  const [search, setSearch] = useState("");
  const [authorFilter, setAuthorFilter] = useState("");
  const [tagFilter, setTagFilter] = useState<"" | LegionTag>("");
  const [follow, setFollow] = useState(true);
  const [showFilters, setShowFilters] = useState(false);

  const jumpChannel = channels.find((ch) => ch.name === initialChannel && !ch.archived)?.name;
  const [draftChannel, setDraftChannel] = useState(jumpChannel ?? "main");
  const [draftText, setDraftText] = useState("");
  const [wakeOnPost, setWakeOnPost] = useState(true);
  const semanticsId = useId();
  const preview = useMemo(
    () => wakeOnPost ? wakePreview(draftText, members, channels) : "Board note only — no workers woken",
    [wakeOnPost, draftText, members, channels]
  );
  const [sending, setSending] = useState(false);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const position = useRef({ top: 0, atBottom: true });
  const previousFeed = useRef<{ channel: string; seq: number; follow: boolean } | null>(null);

  useEffect(() => {
    if (initialChannel !== undefined) setActiveChannel(initialChannel);
    if (jumpChannel) setDraftChannel(jumpChannel);
  }, [initialChannel, jumpChannel]);

  useEffect(() => {
    if (composerPrefill) {
      setDraftText((prev) => (prev ? prev : composerPrefill));
      onComposerPrefillConsumed?.();
    }
  }, [composerPrefill, onComposerPrefillConsumed]);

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

  const latestSeq = messages.at(-1)?.seq ?? 0;
  const visibleSeq = filtered.at(-1)?.seq ?? 0;
  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    const prev = previousFeed.current;
    previousFeed.current = { channel: activeChannel, seq: latestSeq, follow };
    if (!prev || prev.channel !== activeChannel || (follow && !prev.follow)) {
      const pin = () => {
        feed.scrollTop = feed.scrollHeight;
        position.current = { top: feed.scrollTop, atBottom: true };
      };
      pin();
      const frame = requestAnimationFrame(() => {
        if (position.current.atBottom) pin();
      });
      return () => cancelAnimationFrame(frame);
    }
    // Compare against the whole feed so clearing a filter can't look like an append.
    if (follow && position.current.atBottom && visibleSeq > prev.seq) {
      position.current.top = feed.scrollTop;
      feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" });
    }
  }, [activeChannel, follow, latestSeq, visibleSeq]);

  const handleSend = async () => {
    const trimmed = draftText.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      await client.runLegionAction({
        action: "post",
        legion_id: legionId,
        author: "coordinator",
        channel: draftChannel,
        text: trimmed,
        wake: wakeOnPost,
      });
      setDraftText("");
      onToast(`Posted to #${draftChannel} on the Legion board as @coordinator`, "success");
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
    <div className="legion-board-pane">
      {/* Compact Tactical Toolbar */}
      <div className="board-toolbar">
        <div className="legion-col board-toolbar-inner">
          <div className="board-search-row">
            <div className="search-wrap">
              <SearchIcon size={13} className="search-icon" />
              <input
                type="text"
                className="search-input"
                placeholder="Search posts, @mentions, #seq…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <button
              type="button"
              className={`btn xs ghost ${showFilters ? "active" : ""}`}
              aria-expanded={showFilters}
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
                  if (!ch.archived) setDraftChannel(ch.name);
                }}
              >
                #{ch.name} <span className="chip-count">{channelCounts.get(ch.name) ?? 0}</span>
              </button>
            ))}
          </div>

          <div className={`collapse-wrap ${showFilters ? "open" : ""}`} inert={!showFilters}>
            <div className="collapse-inner">
              <div className="board-filter-row">
                <DropdownSelect
                  className="xs"
                  value={authorFilter}
                  onChange={setAuthorFilter}
                  ariaLabel="Filter by author"
                  options={[
                    { value: "", label: "From anyone" },
                    ...members.map((m) => ({ value: m.name, label: `@${m.name}` })),
                  ]}
                />
                <DropdownSelect
                  className="xs"
                  value={tagFilter}
                  onChange={(tag) => setTagFilter(tag as "" | LegionTag)}
                  ariaLabel="Filter by tag"
                  options={[
                    { value: "", label: "Any tag" },
                    ...["done", "checkpoint", "stall", "quota"].map((tag) => ({ value: tag, label: `[${tag}]` })),
                  ]}
                />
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
            </div>
          </div>
        </div>
      </div>

      {/* Dense Tactical Messages Feed */}
      <div
        className="board-feed"
        ref={feedRef}
        onScroll={({ currentTarget: feed }) => {
          const atBottom = feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 2;
          if (!atBottom && feed.scrollTop < position.current.top) setFollow(false);
          position.current = { top: feed.scrollTop, atBottom };
        }}
      >
        <div className="legion-col board-feed-list">
          {filtered.length === 0 ? (
            <div className="empty-state">
              <div>No board messages match current filters.</div>
            </div>
          ) : (
            filtered.map((msg) => {
              const pin = refControls(msg);
              const authorMember = members.find((m) => m.name === msg.author);
              const isCoord = authorMember?.role === "coordinator" || msg.author === "coordinator";
              const recipients = [
                ...msg.mentions.map((m) => `@${m}`),
                ...msg.channelMentions.map((c) => `@#${c}`),
              ].slice(0, 3);
              return (
                <article
                  key={msg.seq}
                  className={`board-row kind-${msg.kind ?? "message"} ${isCoord ? "from-king" : ""}`}
                >
                  <ChessPieceTile
                    member={authorMember ?? { name: msg.author }}
                    size="sm"
                    showStatusDot={false}
                    animate={false}
                  />
                  <div className="board-msg-main">
                    <div className="board-msg-head" {...pin.events}>
                      <span className={`board-author mono ${isCoord ? "is-king-name" : ""}`}>
                        @{msg.author}
                      </span>
                      {recipients.length > 0 && (
                        <span className="xs muted mono truncate">→ {recipients.join(" ")}</span>
                      )}
                      {msg.channel !== "main" && (
                        <span className="xs muted mono">#{msg.channel}</span>
                      )}
                      {msg.tags.map((tag) => (
                        <span
                          key={tag}
                          className={`milestone-tag xs ${tag === "done" ? "ok" : tag === "stall" || tag === "quota" ? "err" : "warn"}`}
                        >
                          {tag}
                        </span>
                      ))}
                      <span className="meta-spacer" />
                      {msg.taskId && (
                        <button
                          type="button"
                          className="link-btn xs mono muted"
                          onClick={() => onJumpToTask(msg.taskId!)}
                        >
                          {msg.taskId.slice(-6)}
                        </button>
                      )}
                      <span className="mono muted xs">
                        #{msg.seq} · {formatRelativeAge(msg.timestamp, nowMs)}
                      </span>
                      {pin.button}
                    </div>

                    <div className="board-msg-body">
                      <MarkdownView
                        source={msg.text}
                        onOpenLink={client.capabilities?.canOpenExternalLink ? (url) => void client.openExternalLink(url) : undefined}
                      />
                    </div>

                    {(msg.citations.length > 0 || msg.screenshots.length > 0) && (
                      <div className="board-msg-foot">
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
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>

      {/* Interactive Composer */}
      {canMutate && (
        <div className="board-composer">
          <div className="legion-col board-composer-inner">
            <div id={semanticsId} className="board-composer-semantics xs">
              <span>
                Posts to <strong>#{draftChannel}</strong> as <strong>@coordinator</strong>.
                {" "}Board posts aren't sent to the host Commander chat. Click @ or right-click an item to attach it there (Shift+click to copy).
              </span>
              <span role="status">{preview}</span>
            </div>
            <div className="composer-chips">
              <DropdownSelect
                className="xs"
                value={draftChannel}
                onChange={setDraftChannel}
                ariaLabel="Target channel"
                options={channels.filter((c) => !c.archived).map((c) => ({ value: c.name, label: `#${c.name}` }))}
              />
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
                aria-label="Legion board post"
                aria-describedby={semanticsId}
                placeholder="Post to the Legion board (Cmd/Ctrl+Enter)…"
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
                  <SendIcon size={12} /> {sending ? "Posting…" : "Post"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
