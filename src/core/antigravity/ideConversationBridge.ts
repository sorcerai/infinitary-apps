/**
 * Connect HTTP+JSON bridge to Antigravity 2.0 IDE's `ConversationService`
 * (`product.v1.ConversationService`), allowing Infinitary / Sub CoS to
 * create, list, inspect, tag, or poll visible Antigravity IDE conversations
 * when `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are present.
 */

export type IdeConversationState = {
  summary?: string;
  runState?: "RUN_STATE_IDLE" | "RUN_STATE_RUNNING" | "RUN_STATE_CANCELLING" | string;
  updateTime?: string;
};

export type IdeConversationAnnotations = {
  title?: string;
  tags?: string[];
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  conversationGroupId?: string;
};

export type IdeConversation = {
  id: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    environmentId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: IdeConversationAnnotations;
  state?: IdeConversationState;
};

export type IdeBridgeConfig = {
  lsAddress: string;
  csrfToken: string;
  projectId?: string;
  fetchImpl?: typeof fetch;
};

export class IdeBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdeBridgeError";
  }
}

export function ideBridgeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): IdeBridgeConfig | undefined {
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) return undefined;
  const projectId = env.ANTIGRAVITY_PROJECT_ID?.trim();
  return {
    lsAddress,
    csrfToken,
    ...(projectId ? { projectId } : {}),
  };
}

export class AntigravityIdeBridge {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: IdeBridgeConfig) {
    if (!config.lsAddress.trim() || !config.csrfToken.trim()) {
      throw new IdeBridgeError("lsAddress and csrfToken are required.");
    }
    this.fetchFn = config.fetchImpl ?? fetch;
  }

  private async rpc<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    const url = `http://${this.config.lsAddress}/product.v1.ConversationService/${method}`;
    const response = await this.fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": this.config.csrfToken,
      },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new IdeBridgeError(`${method} failed (${response.status}): ${text.slice(0, 300)}`);
    }
    return (text.trim() ? JSON.parse(text) : {}) as T;
  }

  async createConversation(options: {
    title?: string;
    prompt?: string;
    model?: string;
    tags?: string[];
    projectId?: string;
  }): Promise<{ conversation: IdeConversation }> {
    const projectId = options.projectId ?? this.config.projectId;
    return this.rpc("CreateConversation", {
      ...(projectId ? { projectId } : {}),
      ...(options.title ? { title: options.title } : {}),
      ...(options.tags?.length ? { tags: options.tags } : {}),
      model: options.model ?? "gemini-4-neon",
      ...(options.prompt ? { prompt: [{ text: options.prompt }] } : {}),
    });
  }

  async listConversations(
    options: {
      pageSize?: number;
      projectId?: string;
      tags?: string[];
      includeArchived?: boolean;
    } = {},
  ): Promise<{ conversations: IdeConversation[]; nextPageToken?: string }> {
    return this.rpc("ListConversations", {
      pageSize: options.pageSize ?? 20,
      includeArchived: options.includeArchived ?? false,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.tags?.length ? { tags: options.tags } : {}),
    });
  }

  async getConversation(conversationId: string): Promise<IdeConversation> {
    return this.rpc("GetConversation", { conversationId });
  }

  async updateConversation(
    conversationId: string,
    annotations: IdeConversationAnnotations,
  ): Promise<IdeConversation> {
    return this.rpc("UpdateConversation", { conversationId, annotations });
  }

  async deleteConversation(conversationId: string): Promise<Record<string, never>> {
    return this.rpc("DeleteConversation", { conversationId });
  }
}
