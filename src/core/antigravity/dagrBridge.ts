/**
 * Typed client and layout utilities connecting Infinitary / Antigravity 2.0 IDE
 * to the local Sub CoS Visual DAG Studio (`dagr-studio`).
 */

import { AntigravityIdeBridge, type CreateConversationResponse } from "./ideConversationBridge";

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
export function computeDagLayers(tasks: readonly Pick<DagrTaskNode, "id" | "deps">[]): Map<string, number> {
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
