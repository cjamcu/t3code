import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resource selection and receipt keys need the same synchronous SHA-256 in the wire decoder and store.
import * as NodeCrypto from "node:crypto";
import { mcpServerVariableRecord, type McpHttpTransport } from "@t3tools/contracts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";

export const digest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 40);
type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const modern = "2026-07-28";
const clientInfo = { name: "t3-code", version: "1.0.0" };
const maxBytes = 1024 * 1024;
export class FeedFailure extends Schema.TaggedError<FeedFailure>()("FeedFailure", {
  message: Schema.String,
}) {
  static ofMessage(message: string) {
    return new FeedFailure({ message });
  }
}
export const isFeedFailure = Schema.is(FeedFailure);
function parse(text: string): Fields {
  const obj = fields(JSON.parse(text));
  if (obj.jsonrpc !== "2.0") throw FeedFailure.ofMessage("protocol");
  return obj;
}

// Buffer a single event, not the entire response of a long-lived subscription.
async function* messages(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw FeedFailure.ofMessage("disconnected");
  const sse = response.headers.get("content-type")?.includes("text/event-stream");
  let buffer = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (buffer.length > maxBytes) throw FeedFailure.ofMessage("too-large");
      if (sse) {
        for (;;) {
          const boundary = /\r?\n\r?\n/.exec(buffer);
          if (!boundary) break;
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5))
            .join("\n");
          if (data) yield parse(data);
        }
      }
      if (done) {
        if (!sse) yield parse(buffer);
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class McpEvents {
  version = modern;
  capabilities: Fields = {};
  dirty = true;
  failure: string | undefined;
  private session: string | undefined;
  private nextId = 1;
  private readonly abort = new AbortController();
  private readonly headers: Headers;
  private readonly url: URL;
  private subscribed: string | undefined;
  private readonly request: typeof fetch;

  constructor(transport: McpHttpTransport, token?: string, request: typeof fetch = fetch) {
    const url = parseCredentialDestination(transport.url);
    if (!url || transport.headers.some((h) => h.valueRedacted))
      throw FeedFailure.ofMessage("permission");
    this.url = url;
    this.request = request;
    this.headers = new Headers(mcpServerVariableRecord(transport.headers));
    for (const key of Array.from(this.headers.keys()))
      if (key.startsWith("mcp-") || ["host", "content-length"].includes(key))
        this.headers.delete(key);
    if (token) this.headers.set("authorization", "Bearer " + token);
  }

  private async send(method: string, params: Fields, id: number | undefined, signal: AbortSignal) {
    const headers = new Headers(this.headers);
    headers.set(
      "accept",
      method === "GET" ? "text/event-stream" : "application/json, text/event-stream",
    );
    headers.set("mcp-protocol-version", this.version);
    if (this.session) headers.set("mcp-session-id", this.session);
    const post = method !== "GET" && method !== "DELETE";
    if (post) headers.set("content-type", "application/json");
    if (this.version === modern) {
      headers.set("mcp-method", method);
      const name = method === "resources/read" ? params.uri : params.name;
      if (typeof name === "string") headers.set("mcp-name", name);
      params = {
        ...params,
        _meta: {
          ...fields(params._meta),
          "io.modelcontextprotocol/protocolVersion": modern,
          "io.modelcontextprotocol/clientInfo": clientInfo,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      };
    }
    const response = await this.request(this.url, {
      method: post ? "POST" : method,
      headers,
      redirect: "error",
      signal,
      ...(post ? { body: JSON.stringify({ jsonrpc: "2.0", method, id, params }) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw FeedFailure.ofMessage(
        [401, 403].includes(response.status)
          ? "permission"
          : [400, 405, 406].includes(response.status)
            ? "unsupported"
            : "disconnected",
      );
    }
    if (method === "initialize") this.session = response.headers.get("mcp-session-id") ?? undefined;
    return response;
  }

  async call(method: string, params: Fields = {}) {
    const id = this.nextId++;
    const response = await this.send(
      method,
      params,
      id,
      AbortSignal.any([this.abort.signal, AbortSignal.timeout(12000)]),
    );
    for await (const msg of messages(response)) {
      if (msg.id !== id) continue;
      if (msg.error)
        throw FeedFailure.ofMessage(
          [-32601, -32600, -32602, -32001, -32022].includes(Number(fields(msg.error).code))
            ? "unsupported"
            : "rejected",
        );
      if (!msg.result || fields(msg.result).resultType === "input_required")
        throw FeedFailure.ofMessage("permission");
      return fields(msg.result);
    }
    throw FeedFailure.ofMessage("disconnected");
  }

  async connect() {
    try {
      const result = await this.call("server/discover");
      if (!Array.isArray(result.supportedVersions) || !result.supportedVersions.includes(modern))
        throw FeedFailure.ofMessage("unsupported");
      this.capabilities = fields(result.capabilities);
    } catch (error) {
      if (!isFeedFailure(error) || !["unsupported", "rejected"].includes(error.message))
        throw error;
      this.version = "2025-11-25";
      const result = await this.call("initialize", {
        protocolVersion: this.version,
        capabilities: {},
        clientInfo,
      });
      if (!["2025-11-25", "2025-06-18", "2025-03-26"].includes(String(result.protocolVersion)))
        throw FeedFailure.ofMessage("unsupported");
      this.version = String(result.protocolVersion);
      this.capabilities = fields(result.capabilities);
      const ready = await this.send(
        "notifications/initialized",
        {},
        undefined,
        AbortSignal.any([this.abort.signal, AbortSignal.timeout(12000)]),
      );
      await ready.body?.cancel();
    }
  }

  async list(kind: "resources" | "tools") {
    const all: Fields[] = [];
    let cursor: unknown;
    for (let page = 0; page < 20; page++) {
      const result = await this.call(kind + "/list", cursor ? { cursor } : {});
      const entries = result[kind];
      if (!Array.isArray(entries) || entries.length + all.length > 2000)
        throw FeedFailure.ofMessage("protocol");
      all.push(...entries.map(fields));
      cursor = result.nextCursor;
      if (!cursor) return all;
    }
    throw FeedFailure.ofMessage("too-large");
  }

  async subscribe(uri: string, relay?: { tool: string; account: string; key: string }) {
    const current = this.version === modern;
    const id = this.nextId++;
    if (!current && !relay) {
      await this.call("resources/subscribe", { uri });
      this.subscribed = uri;
    }
    const deadline = AbortSignal.timeout(12000);
    const cancel = () => this.abort.abort();
    deadline.addEventListener("abort", cancel, { once: true });
    try {
      const response = await this.send(
        relay ? "tools/call" : current ? "subscriptions/listen" : "GET",
        relay
          ? {
              name: relay.tool,
              arguments: { account: relay.account, key: relay.key },
              _meta: { progressToken: id },
            }
          : {
              notifications: {
                resourceSubscriptions: [uri],
                ...(fields(this.capabilities.resources).listChanged === true
                  ? { resourcesListChanged: true }
                  : {}),
              },
            },
        id,
        this.abort.signal,
      );
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        await response.body?.cancel();
        throw FeedFailure.ofMessage("rejected");
      }
      const stream = messages(response);
      const matches = (msg: Fields) =>
        !current ||
        fields(fields(msg.params)._meta)["io.modelcontextprotocol/subscriptionId"] === id;
      // A trusted provider relay can hold a read-only MCP call open, signaling a
      // delta through progress. Only an exact ready frame establishes its channel.
      const progress = (msg: Fields) =>
        msg.method === "notifications/progress" && fields(msg.params).progressToken === id;
      if (current || relay) {
        const first = await stream.next();
        const ack = first.value;
        const accepted = fields(fields(ack?.params).notifications).resourceSubscriptions;
        if (
          !ack ||
          (relay
            ? !progress(ack) || fields(ack.params).message !== "ready:" + relay.key
            : ack.method !== "notifications/subscriptions/acknowledged" ||
              !matches(ack) ||
              !Array.isArray(accepted) ||
              !accepted.includes(uri))
        ) {
          await stream.return(undefined);
          throw FeedFailure.ofMessage("rejected");
        }
      }
      const consume = async () => {
        for await (const msg of stream) {
          if (msg.id === id || msg.method === "notifications/cancelled") break;
          if (relay) {
            if (progress(msg) && fields(msg.params).message === "changed:" + relay.key)
              this.dirty = true;
            continue;
          }
          if (!matches(msg)) continue;
          if (msg.method === "notifications/resources/list_changed") break;
          if (msg.method === "notifications/resources/updated" && fields(msg.params).uri === uri)
            this.dirty = true;
        }
        this.failure = "disconnected";
      };
      void consume().catch(() => {
        this.failure = "disconnected";
      });
    } finally {
      deadline.removeEventListener("abort", cancel);
    }
  }

  async close() {
    this.abort.abort();
    const signal = AbortSignal.timeout(3000);
    if (this.subscribed) {
      const response = await this.send(
        "resources/unsubscribe",
        { uri: this.subscribed },
        this.nextId++,
        signal,
      ).catch(() => undefined);
      await response?.body?.cancel().catch(() => undefined);
    }
    if (this.session) {
      const response = await this.send("DELETE", {}, undefined, signal).catch(() => undefined);
      await response?.body?.cancel().catch(() => undefined);
    }
  }
}
