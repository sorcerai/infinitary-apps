/**
 * Typed client and layout utilities connecting Infinitary / Antigravity 2.0 IDE
 * to the local Sub CoS Visual DAG Studio (`dagr-studio`).
 */

import type { AntigravityIdeBridge } from "./ideConversationBridge";

export type CreateConversationResponse = Awaited<
  ReturnType<AntigravityIdeBridge["createConversation"]>
>;

export type DagrTaskState = "done" | "working" | "pending" | "blocked" | "failed" | string;

export interface DagrTaskNode {
  id: string;
  title: string;
  kind: string;
  owner: string;
  state: DagrTaskState;
  deps: string[];
  layer: number;
  provenanceLabel: string;
  attemptCount: number;
}

export interface DagrEdge {
  from: string;
  to: string;
}

export interface DagrRunGraph {
  id: string;
  title: string;
  startedAt: string;
  orchestratorLabel: string;
  stateCounts: Record<string, number>;
  tasks: DagrTaskNode[];
  edges: DagrEdge[];
}

export interface DagrRepoLease {
  repo: string;
  repoName: string;
  state: string;
  agent: string;
  locationLabel: string;
  summary: string;
  dirtyFiles?: number;
}

export interface DagrStudioSnapshot {
  generatedAt: string;
  runs: DagrRunGraph[];
  repoLeases: DagrRepoLease[];
}

export interface SpawnFollowUpInput {
  title: string;
  prompt: string;
  model?: string;
  tags?: string[];
}

/** Transport reachability of the dagr-studio host; never implies a view is fresh. */
export type ConnectionState = "connected" | "degraded" | "disconnected";

/** Freshness of the replay cursor a view holds; only the events plane moves it. */
export type ViewSyncState = "fresh" | "stale" | "snapshot_required";

/** Milestones of a control command: `commit -> run -> settle`, or reconcile an unknown outcome. */
export type CommandReceiptState = "pending" | "committed" | "settled" | "unknown_reconcile";

export interface DagrRunSummary {
  id: string;
  title: string;
  startedAt: string;
  orchestratorLabel: string;
  stateCounts: Record<string, number>;
  attentionCount: number;
}

export interface DagrRunsSummaryResponse {
  generatedAt: string;
  runs: DagrRunSummary[];
  repoLeases: DagrRepoLease[];
}

export interface DagrHealthResponse {
  ok: boolean;
  service: string;
}

export interface DagrEventsReplayResponse {
  events: unknown[];
  nextCursor: number;
  highWater: number;
  synchronized: boolean;
  snapshotRequired: boolean;
}

export interface AttentionTriageItem {
  kind: "finished" | "failed" | "needs_approval";
  runId: string;
  taskId: string;
  state: DagrTaskState;
  label: string;
}

export interface CommandReceipt {
  commandId: string;
  action: string;
  state: CommandReceiptState;
  error?: string;
}

const RAW_HERDR_ID_RE = /\bw(?=[0-9A-Z])(?:[0-9A-Za-z]+:p[0-9A-Za-z]+|[0-9]+[A-Z0-9]*)\b/g;

/** Replace opaque Herdr workspace/pane IDs with human-readable location labels. */
export function scrubOpaqueHerdrIds(
  input: string,
  labelMap: Readonly<Record<string, string>> = {},
): string {
  return input.replace(RAW_HERDR_ID_RE, (token) => {
    const mapped = labelMap[token];
    if (mapped && mapped.trim()) {
      return mapped.trim();
    }
    return token.includes(":p") ? "assigned workspace / pane" : "assigned workspace";
  });
}

/** Cycle-safe topological layer depth assignment for `dagr` task graphs. */
export function computeDagLayers(
  tasks: readonly Pick<DagrTaskNode, "id" | "deps">[],
): Map<string, number> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const depthOf = (taskId: string): number => {
    const cached = memo.get(taskId);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(taskId)) {
      return 0;
    }
    visiting.add(taskId);
    const task = byId.get(taskId);
    let maxParent = -1;
    if (task) {
      for (const depId of task.deps) {
        if (byId.has(depId)) {
          maxParent = Math.max(maxParent, depthOf(depId));
        }
      }
    }
    visiting.delete(taskId);
    const layer = maxParent + 1;
    memo.set(taskId, layer);
    return layer;
  };

  for (const task of tasks) {
    depthOf(task.id);
  }
  return memo;
}

const TRIAGE_KIND_BY_STATE: Partial<Record<string, AttentionTriageItem["kind"]>> = {
  needs_approval: "needs_approval",
  needs_answer: "needs_approval",
  blocked: "needs_approval",
  settled_unverified: "needs_approval",
  failed: "failed",
  rejected: "failed",
  done: "finished",
};

const TRIAGE_URGENCY: Record<AttentionTriageItem["kind"], number> = {
  needs_approval: 0,
  failed: 1,
  finished: 2,
};

/** Compact attention items across runs, most urgent first, with provenance free of opaque Herdr IDs. */
export function extractAttentionTriage(runs: readonly DagrRunGraph[]): AttentionTriageItem[] {
  const items: AttentionTriageItem[] = [];
  for (const run of runs) {
    for (const task of run.tasks) {
      const kind = TRIAGE_KIND_BY_STATE[task.state];
      if (!kind) {
        continue;
      }
      items.push({
        kind,
        runId: run.id,
        taskId: task.id,
        state: task.state,
        label: scrubOpaqueHerdrIds(`${run.title} · ${task.title} · ${task.provenanceLabel}`),
      });
    }
  }
  return items.sort((a, b) => TRIAGE_URGENCY[a.kind] - TRIAGE_URGENCY[b.kind]);
}

export class DagrStudioClientError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "DagrStudioClientError";
  }
}

export interface DagrStudioClientOptions {
  baseUrl?: string;
  csrfToken?: string;
  fetchImpl?: typeof fetch;
}

export class DagrStudioClient {
  private readonly baseUrl: string;
  private readonly csrfToken?: string;
  private readonly fetchImpl: typeof fetch;

  connectionState: ConnectionState = "disconnected";
  syncState: ViewSyncState = "stale";

  constructor(options: DagrStudioClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "http://127.0.0.1:8785").replace(/\/+$/, "");
    this.csrfToken = options.csrfToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async fetchSnapshot(): Promise<DagrStudioSnapshot> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/snapshot`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new DagrStudioClientError(`GET /api/v1/snapshot failed with ${res.status}`, res.status);
    }
    return (await res.json()) as DagrStudioSnapshot;
  }

  async spawnFollowUpConversation(input: SpawnFollowUpInput): Promise<CreateConversationResponse> {
    if (!this.csrfToken) {
      throw new DagrStudioClientError("csrfToken is required for mutating dagr-studio endpoints");
    }
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/ide/conversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-dagr-csrf-token": this.csrfToken,
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new DagrStudioClientError(
        `POST /api/v1/ide/conversations failed (${res.status}): ${detail}`.trim(),
        res.status,
      );
    }
    return (await res.json()) as CreateConversationResponse;
  }

  fetchRunSummary(): Promise<DagrRunsSummaryResponse> {
    return this.getJson<DagrRunsSummaryResponse>("/api/v1/runs/summary");
  }

  /** Lightweight host reachability probe on `/health`; success only says the host is reachable. */
  checkHealth(): Promise<DagrHealthResponse> {
    return this.getJson<DagrHealthResponse>("/health");
  }

  fetchRunDetail(runId: string): Promise<DagrRunGraph> {
    return this.getJson<DagrRunGraph>(`/api/v1/runs/${encodeURIComponent(runId)}`);
  }

  async fetchRunEvents(
    runId: string,
    options: { cursor: number; limit?: number },
  ): Promise<DagrEventsReplayResponse> {
    const query = `cursor=${options.cursor}${options.limit === undefined ? "" : `&limit=${options.limit}`}`;
    const replay = await this.getJson<DagrEventsReplayResponse>(
      `/api/v1/runs/${encodeURIComponent(runId)}/events?${query}`,
    );
    this.syncState = replay.snapshotRequired
      ? "snapshot_required"
      : replay.synchronized
        ? "fresh"
        : "stale";
    return replay;
  }

  /**
   * Send a control command under the caller's `commandId`. A lost reply says nothing about whether the
   * command ran, so it surfaces as `unknown_reconcile` and the same id is replayed to reconcile.
   */
  async submitIdempotentCommand(commandId: string, action: string): Promise<CommandReceipt> {
    if (!this.csrfToken) {
      throw new DagrStudioClientError("csrfToken is required for mutating dagr-studio endpoints");
    }
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/v1/commands`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-dagr-csrf-token": this.csrfToken,
        },
        body: JSON.stringify({ command_id: commandId, action }),
      });
      if (!res.ok) {
        if (res.status >= 500) {
          this.connectionState = "disconnected";
          this.syncState = "stale";
          return {
            commandId,
            action,
            state: "unknown_reconcile",
            error: `POST /api/v1/commands failed with ${res.status}`,
          };
        }
        throw new DagrStudioClientError(
          `POST /api/v1/commands failed with ${res.status}`,
          res.status,
        );
      }
      this.connectionState = "connected";
      const body = (await res.json()) as Partial<CommandReceipt>;
      return { ...body, commandId, action, state: body.state ?? "committed" };
    } catch (err) {
      if (err instanceof DagrStudioClientError) {
        throw err;
      }
      this.connectionState = "disconnected";
      this.syncState = "stale";
      return {
        commandId,
        action,
        state: "unknown_reconcile",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** GET a typed JSON plane, recording transport health apart from view sync. */
  private async getJson<T>(path: string): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { Accept: "application/json" },
      });
    } catch (err) {
      this.connectionState = "disconnected";
      this.syncState = "stale";
      throw new DagrStudioClientError(
        `GET ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      this.connectionState = res.status >= 500 ? "disconnected" : "degraded";
      this.syncState = "stale";
      throw new DagrStudioClientError(`GET ${path} failed with ${res.status}`, res.status);
    }
    this.connectionState = "connected";
    return (await res.json()) as T;
  }
}

/**
 * Single owner of foreground/resume probes. Views that resume while a probe is in flight share its
 * promise, so mounted desktop and iOS views never stampede reconnects. One replay request is both the
 * health check (its transport outcome) and the cursor check (its body, including `snapshotRequired`).
 */
export class ResumeProbeCoordinator {
  private readonly client: DagrStudioClient;
  private readonly inFlight = new Map<string, Promise<DagrEventsReplayResponse>>();

  constructor(client: DagrStudioClient) {
    this.client = client;
  }

  probe(runId: string, cursor: number): Promise<DagrEventsReplayResponse> {
    const key = `${runId}\0${cursor}`;
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const pending = this.client.fetchRunEvents(runId, { cursor }).finally(() => {
      if (this.inFlight.get(key) === pending) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, pending);
    return pending;
  }
}

/** Open an Antigravity 2.0 IDE follow-up session seeded with sanitized DAG node context. */
export async function openInIdeBridge(
  ideBridge: AntigravityIdeBridge,
  node: DagrTaskNode,
  runTitle: string,
  extraInstruction?: string,
): Promise<CreateConversationResponse> {
  const safeLocation = scrubOpaqueHerdrIds(node.provenanceLabel);
  const promptLines = [
    `Inspect DAG unit ${node.id} (${node.title}) in run "${runTitle}".`,
    `Current state: ${node.state} | Owner: ${node.owner} | Location: ${safeLocation}`,
  ];
  if (extraInstruction?.trim()) {
    promptLines.push(`Directive: ${extraInstruction.trim()}`);
  }
  return ideBridge.createConversation({
    title: `DAG ${node.id}: ${node.title}`,
    tags: ["dagr-studio", node.kind, node.state],
    prompt: promptLines.join("\n"),
  });
}
