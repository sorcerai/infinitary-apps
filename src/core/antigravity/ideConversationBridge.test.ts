import { describe, expect, it } from "vitest";
import {
  AntigravityIdeBridge,
  IdeBridgeError,
  ideBridgeConfigFromEnv,
} from "./ideConversationBridge";

describe("Antigravity IDE ConversationService bridge", () => {
  it("reads Connect endpoint config from env without throwing when absent", () => {
    expect(ideBridgeConfigFromEnv({})).toBeUndefined();
    const cfg = ideBridgeConfigFromEnv({
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:56708",
      ANTIGRAVITY_CSRF_TOKEN: "csrf-sample",
      ANTIGRAVITY_PROJECT_ID: "proj-42",
    });
    expect(cfg).toEqual({
      lsAddress: "127.0.0.1:56708",
      csrfToken: "csrf-sample",
      projectId: "proj-42",
    });
  });

  it("sends Connect-Protocol-Version and x-antigravity-csrf-token headers", async () => {
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
      [];
    const bridge = new AntigravityIdeBridge({
      lsAddress: "127.0.0.1:56708",
      csrfToken: "csrf-sample",
      projectId: "proj-42",
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seen.push({ url: String(input), headers, body });
        return new Response(
          JSON.stringify({
            conversation: {
              id: "conv-123",
              state: { summary: "Done", runState: "RUN_STATE_IDLE" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const created = await bridge.createConversation({
      title: "Infinitary Orchestrator Check",
      model: "gemini-4-neon",
      tags: ["infinitary", "sub-cos"],
      prompt: "Summarize repo status",
    });

    expect(created.conversation.id).toBe("conv-123");
    expect(seen[0]?.url).toBe(
      "http://127.0.0.1:56708/product.v1.ConversationService/CreateConversation",
    );
    expect(seen[0]?.headers["Connect-Protocol-Version"]).toBe("1");
    expect(seen[0]?.headers["x-antigravity-csrf-token"]).toBe("csrf-sample");
    expect(seen[0]?.body.projectId).toBe("proj-42");
    expect(seen[0]?.body.model).toBe("gemini-4-neon");
  });

  it("surfaces HTTP failures as IdeBridgeError", async () => {
    const bridge = new AntigravityIdeBridge({
      lsAddress: "127.0.0.1:56708",
      csrfToken: "csrf-sample",
      fetchImpl: (async () => new Response("forbidden", { status: 403 })) as typeof fetch,
    });
    await expect(bridge.listConversations()).rejects.toThrow(IdeBridgeError);
  });
});
