import { describe, expect, it } from "vitest";
import {
  computeDagLayers,
  type DagrEventsReplayResponse,
  type DagrRunGraph,
  DagrStudioClient,
  DagrStudioClientError,
  type DagrStudioSnapshot,
  type DagrTaskNode,
  extractAttentionTriage,
  openInIdeBridge,
  ResumeProbeCoordinator,
  scrubOpaqueHerdrIds,
} from "./dagrBridge";
import { AntigravityIdeBridge } from "./ideConversationBridge";

describe("dagrBridge", () => {
  it("scrubs opaque Herdr workspace/pane IDs while keeping human prose intact", () => {
    const out = scrubOpaqueHerdrIds(
      "Active in w1Z:p3 and coordinator w9A (working with window logs)",
      { "w1Z:p3": "MacBook-Pro-M5-3 · ostrom-gov / Unit 2 / Claude" },
    );
    expect(out).toBe(
      "Active in MacBook-Pro-M5-3 · ostrom-gov / Unit 2 / Claude and coordinator assigned workspace (working with window logs)",
    );
    expect(out).not.toMatch(/\bw1Z(?::p3)?\b/);
    expect(out).not.toMatch(/\bw9A\b/);
  });

  it("computes cycle-safe topological layers for diamond DAGs", () => {
    const layers = computeDagLayers([
      { id: "u1", deps: [] },
      { id: "u2", deps: ["u1"] },
      { id: "u3", deps: ["u1"] },
      { id: "u4", deps: ["u2", "u3"] },
      { id: "cycA", deps: ["cycB"] },
      { id: "cycB", deps: ["cycA"] },
    ]);
    expect(layers.get("u1")).toBe(0);
    expect(layers.get("u2")).toBe(1);
    expect(layers.get("u3")).toBe(1);
    expect(layers.get("u4")).toBe(2);
    expect(layers.get("cycA")).toBeTypeOf("number");
  });

  it("enforces x-dagr-csrf-token on POST and decodes snapshots", async () => {
    const sample: DagrStudioSnapshot = {
      generatedAt: "2026-12-10T08:00:00Z",
      runs: [],
      repoLeases: [],
    };
    const seenHeaders: Record<string, string>[] = [];
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      csrfToken: "csrf-local-123",
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith("/api/v1/snapshot")) {
          return new Response(JSON.stringify(sample), { status: 200 });
        }
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(JSON.stringify({ conversation: { id: "conv-99" } }), { status: 200 });
      }) as typeof fetch,
    });

    expect(await client.fetchSnapshot()).toEqual(sample);
    const created = await client.spawnFollowUpConversation({
      title: "Review DAG gate",
      prompt: "Summarize pending units",
    });
    expect(created.conversation.id).toBe("conv-99");
    expect(seenHeaders[0]?.["x-dagr-csrf-token"]).toBe("csrf-local-123");

    const noCsrfClient = new DagrStudioClient({ baseUrl: "http://127.0.0.1:8785" });
    await expect(
      noCsrfClient.spawnFollowUpConversation({ title: "Blocked", prompt: "Should fail" }),
    ).rejects.toThrow(DagrStudioClientError);
  });

  it("opens DAG node follow-ups cleanly via AntigravityIdeBridge without raw IDs", async () => {
    let sentBody: Record<string, unknown> = {};
    const ideBridge = new AntigravityIdeBridge({
      lsAddress: "127.0.0.1:56708",
      csrfToken: "ide-csrf",
      fetchImpl: (async (_url, init) => {
        sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ conversation: { id: "conv-ide-1" } }), {
          status: 200,
        });
      }) as typeof fetch,
    });

    const node: DagrTaskNode = {
      id: "u2",
      title: "Runner quorum failover",
      kind: "impl",
      owner: "bw-u2",
      state: "working",
      deps: ["u1"],
      layer: 1,
      provenanceLabel: "M5 · ostrom-gov / u2 (w1Z:p3)",
      attemptCount: 6,
    };

    const res = await openInIdeBridge(ideBridge, node, "Ostrom Governance", "Check load gate");
    expect(res.conversation.id).toBe("conv-ide-1");
    expect(String(sentBody.title)).toBe("DAG u2: Runner quorum failover");
    const promptText = (sentBody.prompt as { text: string }[])[0]?.text ?? "";
    expect(promptText).not.toContain("w1Z:p3");
    expect(promptText).toContain("Check load gate");
  });

  const replay = (overrides: Partial<DagrEventsReplayResponse> = {}): DagrEventsReplayResponse => ({
    events: [],
    nextCursor: 12,
    highWater: 12,
    synchronized: true,
    snapshotRequired: false,
    ...overrides,
  });

  it("probes /health without marking an unsynced view fresh", async () => {
    const urls: string[] = [];
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async (url) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ ok: true, service: "dagr-studio" }), { status: 200 });
      }) as typeof fetch,
    });
    expect(client.connectionState).toBe("disconnected");
    expect(client.syncState).toBe("stale");

    const health = await client.checkHealth();
    expect(health.ok).toBe(true);
    expect(urls).toEqual(["http://127.0.0.1:8785/health"]);
    expect(client.connectionState).toBe("connected");
    expect(client.syncState).toBe("stale");

    await client.fetchRunDetail("run 1");
    expect(urls[1]).toBe("http://127.0.0.1:8785/api/v1/runs/run%201");
  });

  it("marks host disconnected and view stale when a GET fetch rejects", async () => {
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async () => {
        throw new TypeError("socket hang up");
      }) as typeof fetch,
    });
    await expect(client.fetchRunSummary()).rejects.toThrow(DagrStudioClientError);
    expect(client.connectionState).toBe("disconnected");
    expect(client.syncState).toBe("stale");
  });

  it("keeps the host connected but requires a snapshot when the replay cursor was pruned", async () => {
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async () =>
        new Response(JSON.stringify(replay({ snapshotRequired: true, synchronized: false })), {
          status: 200,
        })) as typeof fetch,
    });
    const res = await client.fetchRunEvents("run-1", { cursor: 3 });
    expect(res.snapshotRequired).toBe(true);
    expect(client.connectionState).toBe("connected");
    expect(client.syncState).toBe("snapshot_required");
  });

  it("derives view sync state from the replay body, not from reachability", async () => {
    let body = replay({ synchronized: false });
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch,
    });
    await client.fetchRunEvents("run-1", { cursor: 3, limit: 50 });
    expect(client.syncState).toBe("stale");

    body = replay();
    await client.fetchRunEvents("run-1", { cursor: 9 });
    expect(client.syncState).toBe("fresh");
    expect(client.connectionState).toBe("connected");
  });

  it("marks the host disconnected and the view stale when the events plane returns 5xx", async () => {
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async () => new Response("unavailable", { status: 503 })) as typeof fetch,
    });
    const err = await client.fetchRunEvents("run-1", { cursor: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DagrStudioClientError);
    expect((err as DagrStudioClientError).status).toBe(503);
    expect(client.connectionState).toBe("disconnected");
    expect(client.syncState).toBe("stale");
  });

  it("marks the host degraded, not disconnected, when it refuses a read", async () => {
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async () => new Response("forbidden", { status: 403 })) as typeof fetch,
    });
    await expect(client.fetchRunSummary()).rejects.toThrow(DagrStudioClientError);
    expect(client.connectionState).toBe("degraded");
    expect(client.syncState).toBe("stale");
  });

  it("coalesces concurrent resume probes into one underlying fetch that resolves identically", async () => {
    let calls = 0;
    const urls: string[] = [];
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async (url) => {
        calls += 1;
        urls.push(String(url));
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new Response(JSON.stringify(replay()), { status: 200 });
      }) as typeof fetch,
    });
    const coordinator = new ResumeProbeCoordinator(client);

    const [first, second, third] = await Promise.all([
      coordinator.probe("run-1", 10),
      coordinator.probe("run-1", 10),
      coordinator.probe("run-1", 10),
    ]);
    expect(calls).toBe(1);
    expect(urls).toEqual(["http://127.0.0.1:8785/api/v1/runs/run-1/events?cursor=10"]);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(first).toEqual(replay());
    expect(client.connectionState).toBe("connected");
    expect(client.syncState).toBe("fresh");

    await coordinator.probe("run-1", 12);
    expect(calls).toBe(2);
  });

  it("does not coalesce concurrent probes for different runs or cursors", async () => {
    const urls: string[] = [];
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async (url) => {
        const s = String(url);
        urls.push(s);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const cursor = Number(new URL(s).searchParams.get("cursor") ?? "0");
        return new Response(
          JSON.stringify(replay({ nextCursor: cursor + 1, highWater: cursor + 1 })),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    const coordinator = new ResumeProbeCoordinator(client);
    const [a, b, c] = await Promise.all([
      coordinator.probe("run-A", 10),
      coordinator.probe("run-B", 3),
      coordinator.probe("run-A", 2),
    ]);
    expect(urls).toHaveLength(3);
    expect(a.nextCursor).toBe(11);
    expect(b.nextCursor).toBe(4);
    expect(c.nextCursor).toBe(3);
  });

  it("flags a pruned cursor from a coalesced probe as snapshot_required", async () => {
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async () =>
        new Response(JSON.stringify(replay({ snapshotRequired: true, synchronized: false })), {
          status: 200,
        })) as typeof fetch,
    });
    const coordinator = new ResumeProbeCoordinator(client);
    const [a, b] = await Promise.all([
      coordinator.probe("run-1", 2),
      coordinator.probe("run-1", 2),
    ]);
    expect(a.snapshotRequired).toBe(true);
    expect(b).toBe(a);
    expect(client.syncState).toBe("snapshot_required");
  });

  it("keeps the caller's commandId and reports unknown_reconcile when the reply is lost", async () => {
    const commandIds: unknown[] = [];
    let dropReply = true;
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      csrfToken: "csrf-local-123",
      fetchImpl: (async (_url, init) => {
        commandIds.push((JSON.parse(String(init?.body)) as { command_id: unknown }).command_id);
        if (dropReply) {
          throw new TypeError("fetch timeout");
        }
        return new Response(JSON.stringify({ state: "settled" }), { status: 200 });
      }) as typeof fetch,
    });

    const lost = await client.submitIdempotentCommand("cmd-7", "go");
    expect(lost).toMatchObject({ commandId: "cmd-7", action: "go", state: "unknown_reconcile" });
    expect(client.connectionState).toBe("disconnected");

    dropReply = false;
    const replayed = await client.submitIdempotentCommand("cmd-7", "go");
    expect(replayed).toMatchObject({ commandId: "cmd-7", state: "settled" });
    expect(client.connectionState).toBe("connected");
    expect(commandIds).toEqual(["cmd-7", "cmd-7"]);
  });

  it("returns unknown_reconcile on 5xx command failure rather than discarding the receipt", async () => {
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      csrfToken: "csrf-local-123",
      fetchImpl: (async () => new Response("bad gateway", { status: 502 })) as typeof fetch,
    });
    const receipt = await client.submitIdempotentCommand("cmd-9", "go");
    expect(receipt).toMatchObject({ commandId: "cmd-9", action: "go", state: "unknown_reconcile" });
    expect(client.connectionState).toBe("disconnected");
  });

  it("requires the CSRF token before sending an idempotent command", async () => {
    const client = new DagrStudioClient({
      baseUrl: "http://127.0.0.1:8785",
      fetchImpl: (async () => {
        throw new Error("must not be called");
      }) as typeof fetch,
    });
    await expect(client.submitIdempotentCommand("cmd-1", "skip")).rejects.toThrow(
      DagrStudioClientError,
    );
  });

  it("extracts attention triage items by urgency with scrubbed provenance labels", () => {
    const task = (id: string, state: string, provenanceLabel: string): DagrTaskNode => ({
      id,
      title: `Unit ${id}`,
      kind: "impl",
      owner: `bw-${id}`,
      state,
      deps: [],
      layer: 0,
      provenanceLabel,
      attemptCount: 1,
    });
    const runs: DagrRunGraph[] = [
      {
        id: "run-1",
        title: "Ostrom Governance",
        startedAt: "2026-12-10T08:00:00Z",
        orchestratorLabel: "bw",
        stateCounts: {},
        tasks: [
          task("u1", "done", "M5 · ostrom-gov / u1 (w1Z:p3)"),
          task("u2", "failed", "Studio · w9A"),
          task("u3", "working", "Studio · w9A"),
          task("u4", "blocked", "Hermes VM 303 · w12"),
          task("u5", "pending", "Studio · w9A"),
        ],
        edges: [],
      },
    ];

    const items = extractAttentionTriage(runs);
    expect(items.map((item) => [item.taskId, item.kind])).toEqual([
      ["u4", "needs_approval"],
      ["u2", "failed"],
      ["u1", "finished"],
    ]);
    expect(items.every((item) => item.runId === "run-1")).toBe(true);
    const labels = items.map((item) => item.label).join("\n");
    expect(labels).not.toMatch(/\bw(?=[0-9A-Z])[0-9A-Za-z]+(:p[0-9A-Za-z]+)?\b/);
    expect(labels).toContain("assigned workspace / pane");
    expect(labels).toContain("Ostrom Governance");
  });
});
