import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getConfigPath, getMarshaiHome, loadConfig } from "../config.js";
import type { TaskRunner } from "../runner.js";
import { loadTask } from "../store.js";
import type { EffortLevel, SandboxMode, TaskRecord } from "../types.js";
import { stripGitLocationEnv } from "../worktree.js";
import {
  assertNoMainChannelMention,
  parseBoardMessage,
  resolveMentionRecipients,
  validateChannelName,
  validateMemberName,
} from "./mentions.js";
import { detectSwarmStall, type SwarmStallThresholds } from "./monitor.js";
import {
  appendBoardMessage,
  createSwarmId,
  listSwarms as listStoredSwarms,
  loadMembers,
  loadPlan,
  loadSwarm,
  loadView,
  readBoardMessages,
  readLatestBoardSeq,
  saveMembers,
  savePlan,
  saveSwarm,
  saveView,
} from "./store.js";
import type {
  SwarmBoardMessage,
  SwarmChannelRecord,
  SwarmMember,
  SwarmMemberRole,
  SwarmOverview,
  SwarmPlan,
  SwarmPlanStep,
  SwarmRecord,
  SwarmScreenshotRef,
  SwarmStallFinding,
  SwarmTag,
  SwarmView,
  SwarmWorkspaceMode,
} from "./types.js";

export interface SwarmEngineOptions {
  marshaiHome?: string;
  configPath?: string;
  runner: TaskRunner;
  defaultMaxAutoWakeHops?: number;
}

export interface AddWorkerParams {
  swarmId: string;
  name: string;
  role?: SwarmMemberRole;
  brief: string;
  executor?: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  cwd?: string;
  workspace?: SwarmWorkspaceMode;
  fork?: string;
  n?: number;
  tasks?: string[];
  channels?: string[];
  waitMs?: number;
  timeoutMs?: number;
}

export interface PostMessageParams {
  swarmId: string;
  author: string;
  text: string;
  channel?: string;
  wake?: boolean;
  kind?: SwarmBoardMessage["kind"];
  taskId?: string;
}

export interface ManageChannelParams {
  swarmId: string;
  action: "create" | "list" | "subscribe" | "unsubscribe" | "archive";
  name?: string;
  description?: string;
  member?: string;
}

function isQuotaErrorText(text: string | undefined): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes("429") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("resource exhausted") ||
    lower.includes("too many requests")
  );
}

function hasDirtyWorktree(worktreePath: string | null | undefined): boolean {
  if (!worktreePath) return false;
  try {
    const stat = fs.lstatSync(worktreePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const out = execFileSync("git", ["--no-optional-locks", "status", "--porcelain", "-uall"], {
      cwd: worktreePath,
      env: stripGitLocationEnv(process.env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function formatTaskOutcomeSnippet(task: TaskRecord): string {
  const tags: string[] = [];
  if (task.status === "completed") tags.push("[done]");
  else if (task.status === "timed_out") tags.push("[stall]");
  else if (task.status === "failed" && isQuotaErrorText(task.error)) tags.push("[quota]");
  else tags.push("[checkpoint]");

  const summary =
    task.result?.summary?.trim() ||
    task.error?.trim() ||
    task.rawLastMessage?.trim().slice(0, 600) ||
    `Task finished with status=${task.status}.`;
  return `${tags.join(" ")} Task \`${task.taskId}\` (${task.status}): ${summary}`;
}

export class SwarmEngine {
  private readonly marshaiHomeOverride?: string;
  private readonly configPathOverride?: string;
  private readonly runner: TaskRunner;
  private readonly defaultMaxAutoWakeHops: number;
  private readonly watchers = new Set<Promise<void>>();

  constructor(options: SwarmEngineOptions) {
    this.marshaiHomeOverride = options.marshaiHome;
    this.configPathOverride = options.configPath;
    this.runner = options.runner;
    this.defaultMaxAutoWakeHops = options.defaultMaxAutoWakeHops ?? 4;
  }

  private getHome(): string {
    return (
      this.marshaiHomeOverride ??
      (this.configPathOverride ? path.dirname(this.configPathOverride) : getMarshaiHome())
    );
  }

  private getConfigPath(): string {
    return (
      this.configPathOverride ??
      (this.marshaiHomeOverride
        ? path.join(this.marshaiHomeOverride, "config.json")
        : getConfigPath())
    );
  }

  private requireSwarm(swarmId: string): SwarmRecord {
    const swarm = loadSwarm(swarmId, this.getHome());
    if (!swarm) {
      throw new Error(`Swarm "${swarmId}" not found.`);
    }
    return swarm;
  }

  private touchSwarm(swarm: SwarmRecord): SwarmRecord {
    const next: SwarmRecord = {
      ...swarm,
      updatedAt: new Date().toISOString(),
    };
    saveSwarm(next, this.getHome());
    return next;
  }

  createSwarm(params: {
    title: string;
    goal?: string;
    cwd: string;
    maxAutoWakeHops?: number;
  }): { swarm: SwarmRecord; members: SwarmMember[] } {
    const home = this.getHome();
    const resolvedCwd = path.resolve(params.cwd);
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw new Error(`Swarm cwd is not an existing directory: ${resolvedCwd}`);
    }
    const now = new Date().toISOString();
    const swarmId = createSwarmId();
    const swarm: SwarmRecord = {
      swarmId,
      title: params.title.trim() || "Untitled Swarm",
      ...(params.goal?.trim() ? { goal: params.goal.trim() } : {}),
      cwd: resolvedCwd,
      status: "active",
      maxAutoWakeHops: Math.max(0, params.maxAutoWakeHops ?? this.defaultMaxAutoWakeHops),
      createdAt: now,
      updatedAt: now,
      channels: [
        {
          name: "main",
          description: "Default swarm coordination board",
          createdAt: now,
          members: ["coordinator"],
        },
      ],
    };
    const coordinator: SwarmMember = {
      name: "coordinator",
      role: "coordinator",
      status: "waiting",
      cwd: resolvedCwd,
      workspaceMode: "inherit",
      taskIds: [],
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      autoWakeHops: 0,
    };
    saveSwarm(swarm, home);
    saveMembers(swarmId, [coordinator], home);
    if (swarm.goal) {
      savePlan(
        swarmId,
        { goal: swarm.goal, updatedAt: now, steps: [] },
        home
      );
    }
    return { swarm, members: [coordinator] };
  }

  listSwarms(limit = 50): SwarmRecord[] {
    return listStoredSwarms(limit, this.getHome());
  }

  getStatus(swarmId: string, thresholds?: SwarmStallThresholds): {
    swarm: SwarmRecord;
    members: SwarmMember[];
    plan: SwarmPlan | null;
    view: SwarmView | null;
    counts: SwarmOverview["counts"];
    stalls: SwarmStallFinding[];
  } {
    const home = this.getHome();
    const swarm = this.requireSwarm(swarmId);
    const members = loadMembers(swarmId, home);
    const plan = loadPlan(swarmId, home);
    const view = loadView(swarmId, home);
    const messages = readBoardMessages(swarmId, undefined, home);
    const stalls = detectSwarmStall({
      members,
      messages,
      channels: swarm.channels,
      thresholds,
    });
    const counts = this.computeCounts(members, messages);
    return { swarm, members, plan, view, counts, stalls };
  }

  setTitle(swarmId: string, title: string, goal?: string): SwarmRecord {
    const swarm = this.requireSwarm(swarmId);
    const next: SwarmRecord = {
      ...swarm,
      title: title.trim() || swarm.title,
      ...(goal !== undefined ? { goal: goal.trim() || undefined } : {}),
      updatedAt: new Date().toISOString(),
    };
    saveSwarm(next, this.getHome());
    return next;
  }

  listModels() {
    const cfg = loadConfig(this.getConfigPath());
    return {
      default_executor: cfg.defaultExecutor,
      default_timeout_ms: cfg.defaultTimeoutMs,
      executors: Object.entries(cfg.executors).map(([name, profile]) => ({
        name,
        adapter: profile.adapter,
        enabled: profile.enabled,
        command: profile.command,
        model: profile.model,
        effort: profile.effort,
        sandbox: profile.sandbox,
        role: profile.role,
        tags: profile.tags,
        description: profile.description,
      })),
    };
  }

  private buildForkContext(swarmId: string, forkFrom: string): string {
    const home = this.getHome();
    const members = loadMembers(swarmId, home);
    const source = members.find((m) => m.name === forkFrom);
    if (!source) {
      throw new Error(`Cannot fork from unknown member "${forkFrom}".`);
    }
    const recentMsgs = readBoardMessages(swarmId, { limit: 12 }, home);
    const parts: string[] = [
      `[Forked context from @${source.name}${source.role ? ` (${source.role})` : ""}]`,
    ];
    if (source.lastTaskId) {
      try {
        const parentTask = loadTask(source.lastTaskId, home);
        if (parentTask?.result?.summary) {
          parts.push(`Parent summary: ${parentTask.result.summary}`);
        } else if (parentTask?.rawLastMessage) {
          parts.push(
            `Parent output excerpt: ${parentTask.rawLastMessage.slice(0, 1200)}`
          );
        }
      } catch {
        // Ignore missing/corrupt parent task metadata when building fork seed.
      }
    }
    if (recentMsgs.length > 0) {
      parts.push(
        "Recent board messages:\n" +
          recentMsgs
            .map((m) => `#${m.seq} [${m.channel}] @${m.author}: ${m.text.slice(0, 400)}`)
            .join("\n")
      );
    }
    return parts.join("\n\n");
  }

  private buildWorkerPrompt(params: {
    swarm: SwarmRecord;
    member: SwarmMember;
    brief: string;
    forkContext?: string;
  }): string {
    const lines = [
      `[MarshAI Swarm Context: swarm_id=${params.swarm.swarmId}, title="${params.swarm.title}", member=@${params.member.name}, role=${params.member.role}, workspace=${params.member.workspaceMode}]`,
      `You are @${params.member.name} in a coordinated MarshAI swarm. Complete your assigned brief and end with a concise summary.`,
    ];
    if (params.forkContext) {
      lines.push(params.forkContext);
    }
    lines.push("Assigned brief:\n" + params.brief);
    return lines.join("\n\n");
  }

  private attachCompletionWatcher(
    swarmId: string,
    memberName: string,
    taskId: string
  ): void {
    const promise = (async () => {
      try {
        const waited = await this.runner.waitForTask(taskId, 3_600_000 * 24);
        const task = waited.task;
        const home = this.getHome();
        const members = loadMembers(swarmId, home);
        const idx = members.findIndex((m) => m.name === memberName);
        if (idx === -1) return;
        const current = members[idx]!;
        const now = new Date().toISOString();
        if (current.status === "killed") {
          return;
        }
        const nextStatus: SwarmMember["status"] =
          task.status === "completed" && task.sessionId ? "waiting" : "stopped";
        const updated: SwarmMember = {
          ...current,
          status: nextStatus,
          currentTaskId: undefined,
          lastTaskId: task.taskId,
          sessionId: task.sessionId ?? current.sessionId,
          worktreePath: task.worktreePath ?? current.worktreePath,
          updatedAt: now,
          lastSeenAt: now,
        };
        members[idx] = updated;
        saveMembers(swarmId, members, home);

        const text = formatTaskOutcomeSnippet(task);
        const kind: SwarmBoardMessage["kind"] =
          task.status === "timed_out" ? "stall" : "completion";
        const msg = this.postMessageInternal({
          swarmId,
          author: memberName,
          text,
          channel: "main",
          kind,
          taskId: task.taskId,
          wake: true,
          hopIncrement: true,
        });
        await msg.wakePromise;
      } catch (err) {
        console.error(
          `[marshai-swarm] completion watcher error (${swarmId}/${memberName}/${taskId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    })();

    this.watchers.add(promise);
    void promise.finally(() => {
      this.watchers.delete(promise);
    });
  }

  /** Awaits all active in-process background task completion watchers (useful for tests/shutdown). */
  async flushBackgroundWatchers(): Promise<void> {
    while (this.watchers.size > 0) {
      await Promise.all([...this.watchers]);
    }
  }

  async addWorker(params: AddWorkerParams): Promise<{
    swarm: SwarmRecord;
    added: SwarmMember[];
    briefMessages: SwarmBoardMessage[];
    tasks: TaskRecord[];
  }> {
    const home = this.getHome();
    const swarm = this.requireSwarm(params.swarmId);
    const baseName = validateMemberName(params.name);
    const role: SwarmMemberRole = params.role ?? "worker";
    const workspaceMode: SwarmWorkspaceMode = params.workspace ?? "inherit";
    const targetCwd = params.cwd ? path.resolve(params.cwd) : swarm.cwd;
    const members = loadMembers(params.swarmId, home);
    const cfg = loadConfig(this.getConfigPath());

    if (params.fork) {
      this.buildForkContext(params.swarmId, params.fork); // validate eagerly
    }
    const forkContext = params.fork
      ? this.buildForkContext(params.swarmId, params.fork)
      : undefined;

    const specs: Array<{ name: string; slice?: string; brief: string }> = [];
    if (params.tasks && params.tasks.length > 0) {
      params.tasks.forEach((slice, i) => {
        const name = validateMemberName(`${baseName}-${i + 1}`);
        specs.push({
          name,
          slice,
          brief: `${params.brief}\n\nAssigned slice: ${slice}`,
        });
      });
    } else if (params.n && params.n > 1) {
      for (let i = 1; i <= params.n; i += 1) {
        const name = validateMemberName(`${baseName}-${i}`);
        specs.push({ name, brief: params.brief });
      }
    } else {
      specs.push({ name: baseName, brief: params.brief });
    }

    for (const s of specs) {
      if (members.some((m) => m.name === s.name && m.status !== "killed")) {
        throw new Error(`Swarm member "${s.name}" already exists in "${params.swarmId}".`);
      }
    }

    const executorName = params.executor ?? cfg.defaultExecutor;
    const profile = cfg.executors[executorName];
    const now = new Date().toISOString();
    const added: SwarmMember[] = [];
    const briefMessages: SwarmBoardMessage[] = [];
    const tasks: TaskRecord[] = [];
    const nextChannels = [...swarm.channels];

    for (const chName of params.channels ?? []) {
      const normalized = validateChannelName(chName);
      let ch = nextChannels.find((c) => c.name === normalized);
      if (!ch) {
        ch = { name: normalized, createdAt: now, members: [] };
        nextChannels.push(ch);
      }
      for (const s of specs) {
        if (!ch.members.includes(s.name)) ch.members.push(s.name);
      }
    }
    const mainCh = nextChannels.find((c) => c.name === "main");
    if (mainCh) {
      for (const s of specs) {
        if (!mainCh.members.includes(s.name)) mainCh.members.push(s.name);
      }
    }

    for (const spec of specs) {
      const member: SwarmMember = {
        name: spec.name,
        role,
        status: "working",
        executor: executorName,
        adapter: profile?.adapter,
        model: params.model ?? profile?.model,
        effort: params.effort ?? profile?.effort,
        sandbox: params.sandbox ?? profile?.sandbox,
        cwd: targetCwd,
        workspaceMode,
        forkedFrom: params.fork,
        taskIds: [],
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
        autoWakeHops: 0,
        brief: spec.brief,
        ...(spec.slice ? { slice: spec.slice } : {}),
      };

      const briefMsg = appendBoardMessage(
        params.swarmId,
        {
          author: "coordinator",
          channel: "main",
          text: `@${spec.name} ${spec.brief}`,
          mentions: [spec.name],
          channelMentions: [],
          citations: [],
          tags: [],
          screenshots: [],
          timestamp: now,
          kind: "brief",
        },
        home
      );
      briefMessages.push(briefMsg);

      const task = await this.runner.run({
        cwd: targetCwd,
        prompt: this.buildWorkerPrompt({
          swarm,
          member,
          brief: spec.brief,
          forkContext,
        }),
        executor: executorName,
        model: params.model,
        effort: params.effort,
        sandbox: params.sandbox,
        worktree: workspaceMode === "share" || workspaceMode === "branch",
        waitMs: params.waitMs ?? 0,
        timeoutMs: params.timeoutMs,
      });

      member.currentTaskId = task.status === "running" ? task.taskId : undefined;
      member.lastTaskId = task.taskId;
      member.sessionId = task.sessionId;
      member.worktreePath = task.worktreePath;
      member.taskIds.push(task.taskId);
      if (task.status !== "running") {
        member.status = task.status === "completed" && task.sessionId ? "waiting" : "stopped";
      }

      const freshMembers = loadMembers(params.swarmId, home);
      const freshIdx = freshMembers.findIndex((m) => m.name === spec.name);
      if (freshIdx >= 0) {
        freshMembers[freshIdx] = member;
      } else {
        freshMembers.push(member);
      }
      saveMembers(params.swarmId, freshMembers, home);
      added.push(member);
      tasks.push(task);

      if (task.status === "running") {
        this.attachCompletionWatcher(params.swarmId, member.name, task.taskId);
      } else {
        appendBoardMessage(
          params.swarmId,
          {
            author: member.name,
            channel: "main",
            text: formatTaskOutcomeSnippet(task),
            mentions: [],
            channelMentions: [],
            citations: [],
            tags:
              task.status === "completed"
                ? ["done"]
                : task.status === "timed_out"
                  ? ["stall"]
                  : isQuotaErrorText(task.error)
                    ? ["quota"]
                    : ["checkpoint"],
            screenshots: [],
            taskId: task.taskId,
            timestamp: new Date().toISOString(),
            kind: task.status === "timed_out" ? "stall" : "completion",
          },
          home
        );
      }
    }

    const updatedSwarm = this.touchSwarm({ ...swarm, channels: nextChannels });
    return { swarm: updatedSwarm, added, briefMessages, tasks };
  }

  switchModel(params: {
    swarmId: string;
    name: string;
    executor?: string;
    model?: string;
    effort?: EffortLevel;
  }): { member: SwarmMember; message: SwarmBoardMessage } {
    const home = this.getHome();
    const swarm = this.requireSwarm(params.swarmId);
    const members = loadMembers(params.swarmId, home);
    const idx = members.findIndex((m) => m.name === params.name);
    if (idx === -1) {
      throw new Error(`Swarm member "${params.name}" not found in "${params.swarmId}".`);
    }
    const current = members[idx]!;
    if (current.status === "killed") {
      throw new Error(`Cannot switch model for killed member "${params.name}".`);
    }
    const cfg = loadConfig(this.getConfigPath());
    const nextExecutor = params.executor ?? current.executor;
    const nextProfile = nextExecutor ? cfg.executors[nextExecutor] : undefined;
    const now = new Date().toISOString();
    const updated: SwarmMember = {
      ...current,
      executor: nextExecutor,
      adapter: nextProfile?.adapter ?? current.adapter,
      model: params.model !== undefined ? params.model : current.model,
      effort: params.effort !== undefined ? params.effort : current.effort,
      // Strictly preserve session identity for warm resume!
      sessionId: current.sessionId,
      lastTaskId: current.lastTaskId,
      updatedAt: now,
    };
    members[idx] = updated;
    saveMembers(params.swarmId, members, home);
    const desc = [
      updated.executor ? `executor=${updated.executor}` : null,
      updated.model ? `model=${updated.model}` : null,
      updated.effort ? `effort=${updated.effort}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    const message = appendBoardMessage(
      params.swarmId,
      {
        author: "coordinator",
        channel: "main",
        text: `@${updated.name} switched configuration (${desc}).`,
        mentions: [updated.name],
        channelMentions: [],
        citations: [],
        tags: [],
        screenshots: [],
        timestamp: now,
        kind: "model_switch",
      },
      home
    );
    this.touchSwarm(swarm);
    return { member: updated, message };
  }

  async killMember(params: {
    swarmId: string;
    name: string;
    force?: boolean;
  }): Promise<{ member: SwarmMember; cancelled: boolean; message: SwarmBoardMessage }> {
    const home = this.getHome();
    const swarm = this.requireSwarm(params.swarmId);
    const members = loadMembers(params.swarmId, home);
    const idx = members.findIndex((m) => m.name === params.name);
    if (idx === -1) {
      throw new Error(`Swarm member "${params.name}" not found in "${params.swarmId}".`);
    }
    const current = members[idx]!;
    if (current.worktreePath && !params.force && hasDirtyWorktree(current.worktreePath)) {
      throw new Error(
        `Refusing to kill "${params.name}": managed worktree "${current.worktreePath}" has uncommitted changes. Commit/stash them or pass force=true.`
      );
    }

    let cancelled = false;
    if (current.currentTaskId && this.runner.isActive(current.currentTaskId)) {
      const res = await this.runner.cancel(current.currentTaskId);
      cancelled = res.signalSent;
    }

    const now = new Date().toISOString();
    const updated: SwarmMember = {
      ...current,
      status: "killed",
      currentTaskId: undefined,
      updatedAt: now,
      lastSeenAt: now,
    };
    members[idx] = updated;
    saveMembers(params.swarmId, members, home);
    const message = appendBoardMessage(
      params.swarmId,
      {
        author: "coordinator",
        channel: "main",
        text: `Member @${updated.name} killed${cancelled ? " (active task cancelled)" : ""}.`,
        mentions: [updated.name],
        channelMentions: [],
        citations: [],
        tags: [],
        screenshots: [],
        timestamp: now,
        kind: "system",
      },
      home
    );
    this.touchSwarm(swarm);
    return { member: updated, cancelled, message };
  }

  manageChannel(params: ManageChannelParams): {
    channels: SwarmChannelRecord[];
    channel?: SwarmChannelRecord;
  } {
    const home = this.getHome();
    const swarm = this.requireSwarm(params.swarmId);
    const channels = swarm.channels.map((c) => ({ ...c, members: [...c.members] }));
    const now = new Date().toISOString();

    if (params.action === "list") {
      return { channels };
    }
    if (!params.name) {
      throw new Error(`Channel action "${params.action}" requires "name".`);
    }
    const name = validateChannelName(params.name);

    if (params.action === "create") {
      if (channels.some((c) => c.name === name)) {
        throw new Error(`Channel "${name}" already exists.`);
      }
      const created: SwarmChannelRecord = {
        name,
        ...(params.description ? { description: params.description } : {}),
        createdAt: now,
        members: params.member ? [params.member] : [],
      };
      channels.push(created);
      saveSwarm({ ...swarm, channels, updatedAt: now }, home);
      return { channels, channel: created };
    }

    const ch = channels.find((c) => c.name === name);
    if (!ch) {
      throw new Error(`Channel "${name}" not found.`);
    }

    if (params.action === "archive") {
      if (name === "main") {
        throw new Error('Cannot archive default channel "main".');
      }
      ch.archived = true;
    } else if (params.action === "subscribe") {
      if (!params.member) throw new Error('Channel "subscribe" requires "member".');
      if (!ch.members.includes(params.member)) ch.members.push(params.member);
    } else if (params.action === "unsubscribe") {
      if (!params.member) throw new Error('Channel "unsubscribe" requires "member".');
      ch.members = ch.members.filter((m) => m !== params.member);
    }

    saveSwarm({ ...swarm, channels, updatedAt: now }, home);
    return { channels, channel: ch };
  }

  updatePlan(params: {
    swarmId: string;
    goal?: string;
    steps?: SwarmPlanStep[];
    view?: Omit<SwarmView, "updatedAt">;
  }): { plan: SwarmPlan; view: SwarmView | null; message: SwarmBoardMessage } {
    const home = this.getHome();
    const swarm = this.requireSwarm(params.swarmId);
    const now = new Date().toISOString();
    const existingPlan = loadPlan(params.swarmId, home);
    const plan: SwarmPlan = {
      goal: params.goal ?? existingPlan?.goal ?? swarm.goal ?? swarm.title,
      steps: params.steps ?? existingPlan?.steps ?? [],
      updatedAt: now,
    };
    savePlan(params.swarmId, plan, home);

    let view: SwarmView | null = loadView(params.swarmId, home);
    if (params.view) {
      view = { ...params.view, updatedAt: now };
      saveView(params.swarmId, view, home);
    }

    if (params.goal && params.goal !== swarm.goal) {
      saveSwarm({ ...swarm, goal: params.goal, updatedAt: now }, home);
    } else {
      this.touchSwarm(swarm);
    }

    const done = plan.steps.filter((s) => s.status === "done").length;
    const message = appendBoardMessage(
      params.swarmId,
      {
        author: "coordinator",
        channel: "main",
        text: `Plan updated: ${done}/${plan.steps.length} steps done — ${plan.goal}`,
        mentions: [],
        channelMentions: [],
        citations: [],
        tags: [],
        screenshots: [],
        timestamp: now,
        kind: "plan",
      },
      home
    );
    return { plan, view, message };
  }

  private postMessageInternal(
    params: PostMessageParams & { hopIncrement?: boolean }
  ): {
    message: SwarmBoardMessage;
    recipients: string[];
    wakePromise: Promise<string[]>;
  } {
    const home = this.getHome();
    const swarm = this.requireSwarm(params.swarmId);
    const channel = params.channel ? validateChannelName(params.channel) : "main";
    if (!swarm.channels.some((c) => c.name === channel)) {
      throw new Error(`Unknown channel "${channel}" in swarm "${params.swarmId}".`);
    }
    const parsed = parseBoardMessage(params.text);
    assertNoMainChannelMention(parsed.channelMentions);

    const now = new Date().toISOString();
    const message = appendBoardMessage(
      params.swarmId,
      {
        author: params.author,
        channel,
        text: params.text,
        mentions: parsed.mentions,
        channelMentions: parsed.channelMentions,
        citations: parsed.citations,
        tags: parsed.tags,
        screenshots: parsed.screenshots,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        timestamp: now,
        kind: params.kind ?? "message",
      },
      home
    );

    const members = loadMembers(params.swarmId, home);
    const authorIdx = members.findIndex((m) => m.name === params.author);
    if (authorIdx >= 0) {
      members[authorIdx] = {
        ...members[authorIdx]!,
        lastPostedSeq: message.seq,
        lastSeenAt: now,
        updatedAt: now,
      };
      saveMembers(params.swarmId, members, home);
    }

    const recipients = resolveMentionRecipients(
      parsed,
      members,
      swarm.channels,
      params.author
    );
    this.touchSwarm(swarm);

    const wakePromise =
      params.wake === false || recipients.length === 0
        ? Promise.resolve([])
        : this.wakeRecipients(
            swarm,
            recipients,
            message,
            Boolean(params.hopIncrement)
          );

    return { message, recipients, wakePromise };
  }

  private async wakeRecipients(
    swarm: SwarmRecord,
    recipients: string[],
    trigger: SwarmBoardMessage,
    hopIncrement: boolean
  ): Promise<string[]> {
    const home = this.getHome();
    const woken: string[] = [];

    for (const targetName of recipients) {
      const members = loadMembers(swarm.swarmId, home);
      const idx = members.findIndex((m) => m.name === targetName);
      if (idx === -1) continue;
      const member = members[idx]!;
      if (
        member.role === "coordinator" ||
        member.status === "killed" ||
        member.status === "working"
      ) {
        continue;
      }
      const nextHops = hopIncrement ? (member.autoWakeHops ?? 0) + 1 : 0;
      if (hopIncrement && nextHops > swarm.maxAutoWakeHops) {
        continue;
      }

      const wakePrompt = `[Board message #${trigger.seq} in #${trigger.channel} from @${trigger.author}]\n${trigger.text}`;
      let task: TaskRecord | null = null;

      try {
        if (member.sessionId && member.lastTaskId) {
          const parentTask = loadTask(member.lastTaskId, home);
          const sameExecutor =
            !parentTask || !member.executor || parentTask.executor === member.executor;
          if (sameExecutor) {
            task = await this.runner.resume({
              prompt: wakePrompt,
              taskId: member.lastTaskId,
              sessionId: member.sessionId,
              cwd: member.worktreePath ?? member.cwd,
              executor: member.executor,
              model: member.model,
              effort: member.effort,
              waitMs: 0,
            });
          }
        }
        if (!task) {
          task = await this.runner.run({
            cwd: member.worktreePath ?? member.cwd,
            prompt: this.buildWorkerPrompt({
              swarm,
              member,
              brief: wakePrompt,
            }),
            executor: member.executor,
            model: member.model,
            effort: member.effort,
            sandbox: member.sandbox,
            waitMs: 0,
          });
        }
      } catch (err) {
        console.error(
          `[marshai-swarm] failed to wake @${targetName}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        continue;
      }

      const now = new Date().toISOString();
      const freshMembers = loadMembers(swarm.swarmId, home);
      const freshIdx = freshMembers.findIndex((m) => m.name === targetName);
      if (freshIdx >= 0) {
        freshMembers[freshIdx] = {
          ...freshMembers[freshIdx]!,
          status: task.status === "running" ? "working" : "waiting",
          currentTaskId: task.status === "running" ? task.taskId : undefined,
          lastTaskId: task.taskId,
          sessionId: task.sessionId ?? freshMembers[freshIdx]!.sessionId,
          taskIds: [...freshMembers[freshIdx]!.taskIds, task.taskId],
          autoWakeHops: nextHops,
          updatedAt: now,
          lastSeenAt: now,
        };
        saveMembers(swarm.swarmId, freshMembers, home);
      }
      woken.push(targetName);
      if (task.status === "running") {
        this.attachCompletionWatcher(swarm.swarmId, targetName, task.taskId);
      }
    }

    return woken;
  }

  async postMessage(params: PostMessageParams): Promise<{
    message: SwarmBoardMessage;
    recipients: string[];
    woken: string[];
  }> {
    const res = this.postMessageInternal(params);
    const woken = await res.wakePromise;
    return { message: res.message, recipients: res.recipients, woken };
  }

  readBoard(params: {
    swarmId: string;
    channel?: string;
    sinceSeq?: number;
    author?: string;
    limit?: number;
  }): { messages: SwarmBoardMessage[]; latestSeq: number } {
    this.requireSwarm(params.swarmId);
    const home = this.getHome();
    const messages = readBoardMessages(
      params.swarmId,
      {
        channel: params.channel,
        sinceSeq: params.sinceSeq,
        author: params.author,
        limit: params.limit ?? 50,
      },
      home
    );
    const latestSeq = readLatestBoardSeq(params.swarmId, home);
    return { messages, latestSeq };
  }

  async waitBoard(params: {
    swarmId: string;
    sinceSeq?: number;
    channel?: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }): Promise<{
    messages: SwarmBoardMessage[];
    latestSeq: number;
    timedOut: boolean;
  }> {
    this.requireSwarm(params.swarmId);
    const home = this.getHome();
    const baseline = params.sinceSeq ?? readLatestBoardSeq(params.swarmId, home);
    const timeoutMs = Math.max(0, Math.min(params.timeoutMs ?? 60_000, 3_600_000));
    const pollMs = Math.max(25, Math.min(params.pollIntervalMs ?? 200, 5_000));
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      const messages = readBoardMessages(
        params.swarmId,
        { sinceSeq: baseline, channel: params.channel },
        home
      );
      if (messages.length > 0) {
        return {
          messages,
          latestSeq: messages[messages.length - 1]!.seq,
          timedOut: false,
        };
      }
      if (Date.now() >= deadline) {
        return {
          messages: [],
          latestSeq: readLatestBoardSeq(params.swarmId, home),
          timedOut: true,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  checkStall(
    swarmId: string,
    thresholds?: SwarmStallThresholds
  ): { stalls: SwarmStallFinding[] } {
    const home = this.getHome();
    const swarm = this.requireSwarm(swarmId);
    const members = loadMembers(swarmId, home);
    const messages = readBoardMessages(swarmId, undefined, home);
    return {
      stalls: detectSwarmStall({
        members,
        messages,
        channels: swarm.channels,
        thresholds,
      }),
    };
  }

  finishSwarm(swarmId: string, summary?: string): SwarmRecord {
    const home = this.getHome();
    const swarm = this.requireSwarm(swarmId);
    const now = new Date().toISOString();
    const next: SwarmRecord = {
      ...swarm,
      status: "finished",
      finishedAt: now,
      updatedAt: now,
    };
    saveSwarm(next, home);
    appendBoardMessage(
      swarmId,
      {
        author: "coordinator",
        channel: "main",
        text: `[done] Swarm finished${summary ? `: ${summary}` : "."}`,
        mentions: [],
        channelMentions: [],
        citations: [],
        tags: ["done"] as SwarmTag[],
        screenshots: [],
        timestamp: now,
        kind: "system",
      },
      home
    );
    return next;
  }

  private computeCounts(
    members: readonly SwarmMember[],
    messages: readonly SwarmBoardMessage[]
  ): SwarmOverview["counts"] {
    const workers = members.filter((m) => m.role !== "coordinator");
    return {
      total: workers.length,
      working: workers.filter((m) => m.status === "working").length,
      waiting: workers.filter((m) => m.status === "waiting").length,
      stopped: workers.filter((m) => m.status === "stopped").length,
      killed: workers.filter((m) => m.status === "killed").length,
      messages: messages.length,
      doneCount: messages.filter((m) => m.tags.includes("done")).length,
    };
  }

  buildOverview(swarmId: string): SwarmOverview {
    const home = this.getHome();
    const swarm = this.requireSwarm(swarmId);
    const members = loadMembers(swarmId, home);
    const plan = loadPlan(swarmId, home);
    const view = loadView(swarmId, home);
    const messages = readBoardMessages(swarmId, undefined, home);
    const counts = this.computeCounts(members, messages);
    const stalls = detectSwarmStall({
      members,
      messages,
      channels: swarm.channels,
    });

    let progressPct = 0;
    if (plan && plan.steps.length > 0) {
      const completed = plan.steps.filter(
        (s) => s.status === "done" || s.status === "skipped"
      ).length;
      progressPct = Math.round((completed / plan.steps.length) * 100);
    } else if (swarm.status === "finished") {
      progressPct = 100;
    } else if (counts.total > 0) {
      const inactive = counts.waiting + counts.stopped + counts.killed;
      progressPct = Math.min(99, Math.round((inactive / counts.total) * 100));
    }

    const recentScreenshots: SwarmScreenshotRef[] = [];
    for (let i = messages.length - 1; i >= 0 && recentScreenshots.length < 12; i -= 1) {
      for (const shot of messages[i]!.screenshots) {
        recentScreenshots.push(shot);
        if (recentScreenshots.length >= 12) break;
      }
    }

    return {
      swarm,
      plan,
      view,
      members,
      counts,
      progressPct,
      recentScreenshots,
      stalls,
      latestMessages: messages.slice(-20),
    };
  }
}
