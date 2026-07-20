import WebSocket from "ws";
import type { BackendConfig, Config, Project } from "./types.js";
import { GatewayPolicy, rpcPolicyError } from "./policy.js";
import { startManagedCodex, type ManagedProcess } from "./process.js";
import { OpenCodeBackend } from "./opencode.js";

export const maxFrameBytes = 1024 * 1024;

export interface AgentBackend {
  readonly id: string;
  readonly kind: string;
  serve(signal: AbortSignal, client: WebSocket, project: Project): Promise<void>;
  stop(): Promise<void>;
}

function waitOpen(socket: WebSocket, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.terminate(); reject(new Error("upstream connection timed out")); }, timeoutMs);
    socket.once("open", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

function send(socket: WebSocket, payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false; const timer = setTimeout(() => { if (settled) return; settled = true; socket.terminate(); reject(new Error("websocket write timed out")); }, 10_000);
    socket.send(payload, (error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(); });
  });
}

export class CodexBackend implements AgentBackend {
  readonly kind = "codex";
  constructor(readonly cfg: BackendConfig, private process: ManagedProcess, private token: string, private networkAccess: boolean, private dangerFullAccess: boolean) {}
  get id(): string { return this.cfg.id; }
  async stop(): Promise<void> { await this.process.stop(); }
  async serve(signal: AbortSignal, client: WebSocket, project: Project): Promise<void> {
    const upstream = new WebSocket(this.cfg.listen, { headers: { Authorization: `Bearer ${this.token}` }, handshakeTimeout: 5_000, maxPayload: maxFrameBytes });
    await waitOpen(upstream, 5_000);
    const policy = new GatewayPolicy(project, this.networkAccess, this.dangerFullAccess, this.cfg.allowedModels, this.cfg.defaultModel);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => { if (settled) return; settled = true; client.close(1000, "closed"); upstream.close(1000, "closed"); error ? reject(error) : resolve(); };
      client.on("message", async (data, binary) => {
        if (binary) return;
        try { await send(upstream, policy.validateClient(data.toString())); }
        catch (error) { let id; try { id = JSON.parse(data.toString()).id; } catch {} await send(client, rpcPolicyError(id, error as Error)).catch(() => finish()); }
      });
      upstream.on("message", async (data, binary) => {
        if (binary) return; const observed = policy.observeUpstream(data.toString());
        try { if (observed.reply) await send(upstream, JSON.stringify(observed.reply)); if (observed.forward) await send(client, observed.forward); } catch (error) { finish(error as Error); }
      });
      client.once("close", () => finish()); upstream.once("close", () => finish()); client.once("error", (error) => finish(error)); upstream.once("error", (error) => finish(error));
      signal.addEventListener("abort", () => finish(), { once: true });
    });
  }
}

export async function startAgentBackends(cfg: Config, signal: AbortSignal): Promise<Map<string, AgentBackend>> {
  const result = new Map<string, AgentBackend>();
  try {
    for (const backendCfg of cfg.backends) {
      let backend: AgentBackend;
      if (backendCfg.type === "codex") {
        const managed = await startManagedCodex(backendCfg, signal);
        backend = new CodexBackend(backendCfg, managed.process, managed.token, cfg.security.network_access, cfg.security.danger_full_access);
      } else backend = await OpenCodeBackend.start(backendCfg, cfg.security.network_access, cfg.security.danger_full_access, signal);
      result.set(backend.id, backend);
    }
    return result;
  } catch (error) { await Promise.allSettled([...result.values()].map((backend) => backend.stop())); throw error; }
}
