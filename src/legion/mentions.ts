import type {
  LegionChannelRecord,
  LegionMember,
  LegionScreenshotRef,
  LegionTag,
} from "./types.js";

const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CHANNEL_MENTION_RE = /@#([a-z0-9][a-z0-9_-]*)/gi;
const MENTION_RE = /(^|[^a-zA-Z0-9_@])@([a-z0-9][a-z0-9_-]*)/gi;
const CITATION_RE = /(^|[^a-zA-Z0-9_@#])#(\d+)\b/g;
const TAG_RE = /\[(done|checkpoint|stall|quota)\]/gi;
const SCREENSHOT_RE = /^\s*Screenshot:\s*((?:\/|[A-Za-z]:\\)[^\r\n|]+?)(?:\s*\|\s*([^\r\n]+))?\s*$/gim;

export interface ParsedBoardText {
  mentions: string[];
  channelMentions: string[];
  citations: number[];
  tags: LegionTag[];
  screenshots: LegionScreenshotRef[];
}

export function validateMemberName(raw: string): string {
  const name = raw.trim();
  if (!MEMBER_NAME_RE.test(name)) {
    throw new Error(
      `Invalid legion member name "${raw}". Expected lowercase [a-z0-9][a-z0-9_-]{0,23}.`
    );
  }
  if (name === "all") {
    throw new Error(`Reserved legion member name "${name}" cannot be used.`);
  }
  return name;
}

export function validateChannelName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!CHANNEL_NAME_RE.test(name)) {
    throw new Error(
      `Invalid legion channel name "${raw}". Expected lowercase [a-z0-9][a-z0-9_-]{0,31}.`
    );
  }
  return name;
}

/** Rejects `@#main` broadcast mentions so traffic stays explicitly targeted. */
export function assertNoMainChannelMention(channelMentions: readonly string[]): void {
  if (channelMentions.includes("main")) {
    throw new Error(
      'Channel mention "@#main" is not allowed. Use explicit @member mentions or @all instead.'
    );
  }
}

export function parseBoardMessage(text: string): ParsedBoardText {
  const channelSet = new Set<string>();
  for (const match of text.matchAll(CHANNEL_MENTION_RE)) {
    if (match[1]) {
      channelSet.add(match[1].toLowerCase());
    }
  }

  const mentionSet = new Set<string>();
  for (const match of text.matchAll(MENTION_RE)) {
    const token = match[2]?.toLowerCase();
    if (token) {
      mentionSet.add(token);
    }
  }

  const citationSet = new Set<number>();
  for (const match of text.matchAll(CITATION_RE)) {
    const num = Number.parseInt(match[2] ?? "", 10);
    if (Number.isSafeInteger(num) && num > 0) {
      citationSet.add(num);
    }
  }

  const tagSet = new Set<LegionTag>();
  for (const match of text.matchAll(TAG_RE)) {
    const tag = match[1]?.toLowerCase() as LegionTag | undefined;
    if (tag) {
      tagSet.add(tag);
    }
  }

  const screenshots: LegionScreenshotRef[] = [];
  for (const match of text.matchAll(SCREENSHOT_RE)) {
    const rawPath = match[1]?.trim();
    if (!rawPath) continue;
    const caption = match[2]?.trim();
    screenshots.push({
      path: rawPath,
      ...(caption ? { caption } : {}),
    });
  }

  return {
    mentions: [...mentionSet],
    channelMentions: [...channelSet],
    citations: [...citationSet],
    tags: [...tagSet],
    screenshots,
  };
}

/** Expands direct mentions, `@all`, and `@#channel` into unique non-killed recipient names. */
export function resolveMentionRecipients(
  parsed: ParsedBoardText,
  members: readonly LegionMember[],
  channels: readonly LegionChannelRecord[],
  author: string
): string[] {
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const channelByName = new Map(channels.map((c) => [c.name, c]));
  const recipients = new Set<string>();

  const addIfEligible = (name: string) => {
    if (name === author) return;
    const member = memberByName.get(name);
    if (member && member.status !== "killed") {
      recipients.add(member.name);
    }
  };

  for (const token of parsed.mentions) {
    if (token === "all") {
      for (const m of members) {
        addIfEligible(m.name);
      }
    } else if (memberByName.has(token)) {
      addIfEligible(token);
    } else {
      // Support mentioning a numbered shard group prefix (e.g. @worker -> worker-1, worker-2).
      const prefix = `${token}-`;
      for (const m of members) {
        if (m.name.startsWith(prefix)) {
          addIfEligible(m.name);
        }
      }
    }
  }

  for (const chName of parsed.channelMentions) {
    if (chName === "main") continue;
    const ch = channelByName.get(chName);
    if (!ch || ch.archived) continue;
    for (const memberName of ch.members) {
      addIfEligible(memberName);
    }
  }

  return [...recipients];
}
