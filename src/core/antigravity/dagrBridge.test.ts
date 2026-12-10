import { describe, expect, it } from "vitest";
import { AntigravityIdeBridge } from "./ideConversationBridge";
import {
  DagrStudioClient,
  DagrStudioClientError,
  computeDagLayers,
  openInIdeBridge,
  scrubOpaqueHerdrIds,
  type DagrStudioSnapshot,
  type DagrTaskNode,
} from "./dagrBridge";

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
        return new Response(
          JSON.stringify({ conversation: { id: "conv-99" } }),
          { status: 200 },
        );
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
        return new Response(JSON.stringify({ conversation: { id: "conv-ide-1" } }), { status: 200 });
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
});
