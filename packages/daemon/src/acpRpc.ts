/**
 * JSON-RPC 2.0 over a stream of lines, which is how the Agent Client Protocol
 * travels on an agent's stdio (#250). Each message is one JSON object on one
 * line. Both sides send requests: covey asks the agent for a session and a
 * turn, and the agent asks covey for a permission or a file.
 *
 * Nothing here knows ACP's methods, and nothing here touches a process, so
 * the framing is tested without an agent.
 */

/** A request the other side refused, with the code it gave. */
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

/** The codes JSON-RPC itself defines, that covey answers with. */
export const METHOD_NOT_FOUND = -32601;
export const INTERNAL_ERROR = -32603;

export interface RpcHandlers {
  /** A request from the other side. The answer, or a throw, goes back. */
  onRequest(method: string, params: unknown): Promise<unknown>;
  /** A notification from the other side. Nothing goes back. */
  onNotification(method: string, params: unknown): void;
  /** A line that is not JSON-RPC. The agent wrote something else to stdout. */
  onJunk?(line: string): void;
}

interface Waiting {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

export class RpcPeer {
  private nextId = 1;
  private waiting = new Map<number, Waiting>();
  private buffer = "";
  private closedWith: Error | null = null;

  constructor(private write: (line: string) => void, private handlers: RpcHandlers) {}

  /** Bytes the other side wrote. A line can arrive in pieces. */
  feed(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.receive(line);
    }
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closedWith) this.send({ jsonrpc: "2.0", method, params });
  }

  /** The stream ended. Every request still waiting fails with this reason. */
  close(reason: Error): void {
    if (this.closedWith) return;
    this.closedWith = reason;
    for (const w of this.waiting.values()) w.reject(reason);
    this.waiting.clear();
  }

  private send(msg: object): void {
    this.write(JSON.stringify(msg) + "\n");
  }

  private receive(line: string): void {
    let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
    try { msg = JSON.parse(line); } catch { this.handlers.onJunk?.(line); return; }
    if (!msg || typeof msg !== "object") { this.handlers.onJunk?.(line); return; }
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) this.handlers.onNotification(msg.method, msg.params);
      else void this.answer(msg.id, msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== "number") { this.handlers.onJunk?.(line); return; }
    const w = this.waiting.get(msg.id);
    if (!w) return;
    this.waiting.delete(msg.id);
    if (msg.error) w.reject(new RpcError(msg.error.code ?? INTERNAL_ERROR, msg.error.message ?? "error", msg.error.data));
    else w.resolve(msg.result ?? null);
  }

  private async answer(id: unknown, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      if (!this.closedWith) this.send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : INTERNAL_ERROR;
      const message = e instanceof Error ? e.message : String(e);
      if (!this.closedWith) this.send({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }
}
