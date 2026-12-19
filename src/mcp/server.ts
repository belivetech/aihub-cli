import type { Readable, Writable } from "node:stream";
import { scrubFlowOutput } from "../flow/spec.js";
import {
  executeMcpTool,
  getMcpToolDefinitions,
  MCP_TOOL_DEFINITIONS,
  type McpRuntimeContext,
} from "./tools.js";

export interface McpServerOptions {
  serverName?: string;
  serverVersion: string;
  maxConcurrent: number;
  ctx: McpRuntimeContext;
  stdin: Readable;
  stdout: Writable;
  stderr?: Writable;
  protocolVersion?: string;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

type FramingMode = "ndjson" | "content-length";

const DEFAULT_PROTOCOL_VERSION = "2025-11-25";

export class AihubMcpServer {
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly maxConcurrent: number;
  private readonly ctx: McpRuntimeContext;
  private readonly stdin: Readable;
  private readonly stdout: Writable;
  private readonly stderr?: Writable;
  private readonly protocolVersion: string;

  private readonly activeCalls = new Map<string, AbortController>();
  private framingMode: FramingMode | null = null;
  private closed = false;
  private buffer = Buffer.alloc(0);

  constructor(opts: McpServerOptions) {
    this.serverName = opts.serverName ?? "belive-aihub";
    this.serverVersion = opts.serverVersion;
    this.maxConcurrent = Math.max(1, opts.maxConcurrent);
    this.ctx = opts.ctx;
    this.stdin = opts.stdin;
    this.stdout = opts.stdout;
    this.stderr = opts.stderr;
    this.protocolVersion = opts.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (this.closed) return;
    const json = JSON.stringify(payload);
    if (this.framingMode === "content-length") {
      const byteLen = Buffer.byteLength(json, "utf8");
      this.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      this.stdout.write(`${json}\n`);
    }
  }

  private writeResult(id: string | number | null, result: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", id, result });
  }

  private writeError(id: string | number | null, code: number, message: string): void {
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message: scrubFlowOutput(message, [this.ctx.apiKey]),
      },
    });
  }

  public abortAll(): void {
    for (const controller of this.activeCalls.values()) {
      controller.abort(new Error("MCP server shutting down."));
    }
    this.activeCalls.clear();
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abortAll();
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0 && !this.closed) {
      // Detect framing mode on first non-whitespace byte if not yet known
      if (this.framingMode === null) {
        const preview = this.buffer.subarray(0, 64).toString("utf8").trimStart();
        if (!preview) {
          this.buffer = Buffer.alloc(0);
          return;
        }
        if (/^Content-Length:/i.test(preview)) {
          this.framingMode = "content-length";
        } else {
          this.framingMode = "ndjson";
        }
      }

      if (this.framingMode === "content-length") {
        const sepIdx = this.buffer.indexOf("\r\n\r\n");
        if (sepIdx < 0) return;
        const headerText = this.buffer.subarray(0, sepIdx).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          this.stderr?.write("[aihub mcp] malformed Content-Length header; dropping frame\n");
          this.buffer = this.buffer.subarray(sepIdx + 4);
          continue;
        }
        const contentLength = Number(match[1]);
        const frameEnd = sepIdx + 4 + contentLength;
        if (this.buffer.length < frameEnd) return;
        const bodyText = this.buffer.subarray(sepIdx + 4, frameEnd).toString("utf8");
        this.buffer = this.buffer.subarray(frameEnd);
        this.dispatchRawMessage(bodyText);
      } else {
        const nlIdx = this.buffer.indexOf(0x0a); // '\n'
        if (nlIdx < 0) return;
        const line = this.buffer.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "").trim();
        this.buffer = this.buffer.subarray(nlIdx + 1);
        if (!line) continue;
        this.dispatchRawMessage(line);
      }
    }
  }

  private dispatchRawMessage(raw: string): void {
    let msg: JsonRpcRequest;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.writeError(null, -32600, "Invalid Request: expected JSON object.");
        return;
      }
      msg = parsed as JsonRpcRequest;
    } catch {
      this.writeError(null, -32700, "Parse error: invalid JSON.");
      return;
    }

    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      if (msg.id !== undefined) {
        this.writeError(msg.id ?? null, -32600, "Invalid Request: missing jsonrpc 2.0 or method.");
      }
      return;
    }

    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;

    if (msg.method === "notifications/initialized") {
      return;
    }

    if (msg.method === "notifications/cancelled") {
      const params =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      const reqId = params.requestId;
      if (typeof reqId === "string" || typeof reqId === "number") {
        const key = String(reqId);
        const controller = this.activeCalls.get(key);
        if (controller) {
          controller.abort(new Error("Cancelled by client via notifications/cancelled."));
          this.activeCalls.delete(key);
        }
      }
      return;
    }

    if (isNotification) {
      // Ignore unknown notifications per JSON-RPC 2.0
      return;
    }

    switch (msg.method) {
      case "initialize": {
        const params =
          msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {};
        const clientProto = typeof params.protocolVersion === "string" ? params.protocolVersion : this.protocolVersion;
        this.writeResult(id, {
          protocolVersion: clientProto,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion,
          },
        });
        return;
      }

      case "ping": {
        this.writeResult(id, {});
        return;
      }

      case "tools/list": {
        this.writeResult(id, {
          tools: getMcpToolDefinitions(Boolean(this.ctx.allowedRoot), this.ctx.mcpDefaults),
        });
        return;
      }

      case "tools/call": {
        this.handleToolsCall(id, msg.params);
        return;
      }

      default: {
        this.writeError(id, -32601, `Method not found: ${msg.method}`);
      }
    }
  }

  private handleToolsCall(id: string | number | null, rawParams: unknown): void {
    if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
      this.writeError(id, -32602, "Invalid params: expected object with 'name' and optional 'arguments'.");
      return;
    }
    const params = rawParams as Record<string, unknown>;
    const toolName = typeof params.name === "string" ? params.name : "";
    if (!toolName) {
      this.writeError(id, -32602, "Invalid params: 'name' is required.");
      return;
    }
    if (!MCP_TOOL_DEFINITIONS.some((t) => t.name === toolName)) {
      this.writeError(id, -32602, `Unknown tool: ${toolName}`);
      return;
    }

    if (this.activeCalls.size >= this.maxConcurrent) {
      this.writeError(
        id,
        -32001,
        `Concurrency limit reached (--max-concurrent ${this.maxConcurrent}); wait for the active call to finish or cancel it first.`,
      );
      return;
    }

    const callKey = id === null ? `anon-${Date.now()}-${Math.random()}` : String(id);
    const controller = new AbortController();
    this.activeCalls.set(callKey, controller);
    const deadlineMs = Date.now() + this.ctx.timeoutMs;

    void executeMcpTool(this.ctx, toolName, params.arguments, {
      signal: controller.signal,
      deadlineMs,
    })
      .then((output) => {
        if (controller.signal.aborted || this.closed) return;
        this.writeResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify(output, null, 2),
            },
          ],
          structuredContent: output,
          isError: false,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || this.closed) return;
        const message = scrubFlowOutput(err instanceof Error ? err.message : String(err), [this.ctx.apiKey]);
        this.writeResult(id, {
          content: [{ type: "text", text: message }],
          isError: true,
        });
      })
      .finally(() => {
        this.activeCalls.delete(callKey);
      });
  }

  public start(): Promise<void> {
    return new Promise<void>((resolve) => {
      const onData = (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        this.buffer = Buffer.concat([this.buffer, buf]);
        this.drainBuffer();
      };
      const onEnd = () => {
        this.close();
        cleanup();
        resolve();
      };
      const onSignal = () => {
        this.close();
        cleanup();
        resolve();
      };
      const cleanup = () => {
        this.stdin.off("data", onData);
        this.stdin.off("end", onEnd);
        this.stdin.off("close", onEnd);
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      };

      this.stdin.on("data", onData);
      this.stdin.on("end", onEnd);
      this.stdin.on("close", onEnd);
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    });
  }
}
