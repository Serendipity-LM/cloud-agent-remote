import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { handleAttachmentUpload } from "./attachments.js";
import type { AgentBackend } from "./backends.js";
import { findBackend, findProject } from "./config.js";
import { rpcPolicyError } from "./policy.js";
import { TicketStore } from "./tickets.js";
import type { Config } from "./types.js";

const contentTypes: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon" };

export function writeJSON(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status; res.setHeader("Content-Type", "application/json; charset=utf-8"); res.end(`${JSON.stringify(value)}\n`);
}
function writeError(res: ServerResponse, status: number, message: string): void { writeJSON(res, status, { error: message }); }
function publicWorkspaceID(projectPath: string): string { return `workspace-${createHash("sha256").update(projectPath).digest("hex").slice(0, 16)}`; }
function backendDisplayName(kind: string): string { return kind === "opencode" ? "OpenCode" : kind === "codex" ? "Codex" : kind; }

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => { const chunks: Buffer[] = []; let size = 0; let tooLarge = false; req.on("data", (chunk: Buffer) => { size += chunk.length; if (size > limit) { tooLarge = true; chunks.length = 0; } else if (!tooLarge) chunks.push(chunk); }); req.on("end", () => tooLarge ? reject(new Error("too large")) : resolve(Buffer.concat(chunks))); req.on("error", reject); });
}

export class Application {
  readonly tickets: TicketStore;
  readonly server: http.Server;
  readonly websocketServer = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  readonly stopped: Promise<Error | undefined>;
  private active = 0;
  constructor(readonly cfg: Config, readonly backends: Map<string, AgentBackend>, readonly signal: AbortSignal) {
    this.tickets = new TicketStore(cfg.security.ticket_ttl_seconds * 1000);
    this.server = http.createServer((req, res) => void this.handle(req, res).catch((error) => { console.error(error); if (!res.headersSent) writeError(res, 500, "internal server error"); else res.destroy(); }));
    this.stopped = new Promise((resolve) => { this.server.once("close", () => resolve(undefined)); this.server.once("error", (error) => resolve(error)); });
    this.server.on("upgrade", (req, socket, head) => void this.handleUpgrade(req, socket, head));
    this.websocketServer.on("headers", (headers, req) => {
      headers.push("X-Content-Type-Options: nosniff", "Referrer-Policy: no-referrer", "Permissions-Policy: camera=(), microphone=(), geolocation=()", "Content-Security-Policy: default-src 'self'; connect-src 'self' https: wss: http: ws:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'");
      const origin = (req.headers.origin ?? "").trim(); if (origin && this.originAllowed(req)) headers.push(`Access-Control-Allow-Origin: ${origin}`, "Vary: Origin");
    });
  }

  private setHeaders(req: IncomingMessage, res: ServerResponse): boolean {
    res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()"); res.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self' https: wss: http: ws:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'");
    const origin = (req.headers.origin ?? "").trim(); if (origin && this.originAllowed(req)) { res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin"); res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type"); res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS"); }
    if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return true; } return false;
  }
  originAllowed(req: IncomingMessage): boolean {
    const origin = (req.headers.origin ?? "").trim(); if (!origin) return true;
    try { if (new URL(origin).host.toLowerCase() === (req.headers.host ?? "").toLowerCase()) return true; } catch {}
    return this.cfg.allowed_origins.includes(origin);
  }
  private authorized(req: IncomingMessage): boolean {
    const header = (req.headers.authorization ?? "").trim(); const provided = (header.startsWith("Bearer ") ? header.slice(7) : header).trim(); const expected = this.cfg.access_token;
    return Buffer.byteLength(provided) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  }
  private requireAuth(req: IncomingMessage, res: ServerResponse): boolean { if (this.authorized(req)) return true; res.setHeader("WWW-Authenticate", "Bearer"); writeError(res, 401, "invalid access token"); return false; }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.setHeaders(req, res)) return; const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/healthz") { writeJSON(res, 200, { ok: true }); return; }
    if (req.method === "GET" && url.pathname === "/api/projects") { if (!this.requireAuth(req, res)) return; const projects = this.cfg.projects.map((project) => { const backend = findBackend(this.cfg, project.backendId)!; return { ID: project.id, Name: project.name, WorkspaceID: publicWorkspaceID(project.path), Backend: backend.id, BackendName: backendDisplayName(backend.type) }; }); writeJSON(res, 200, { projects, ui: this.cfg.ui }); return; }
    if (req.method === "POST" && url.pathname === "/api/attachments") { if (!this.requireAuth(req, res)) return; await handleAttachmentUpload(req, res, (id) => findProject(this.cfg, id), writeJSON); return; }
    if (req.method === "POST" && url.pathname === "/api/ws-ticket") { if (!this.requireAuth(req, res)) return; await this.ticketHandler(req, res); return; }
    if (req.method === "GET" && ["/api/agent/ws", "/api/codex/ws"].includes(url.pathname)) { writeError(res, 400, "websocket upgrade required"); return; }
    if (url.pathname.startsWith("/api/")) { writeError(res, 404, "not found"); return; }
    if (this.cfg.web_dir) { if (!["GET", "HEAD"].includes(req.method ?? "")) { writeError(res, 405, "method not allowed"); return; } await this.serveSPA(url.pathname, res, req.method === "HEAD"); return; }
    writeError(res, 404, "not found");
  }

  private async ticketHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try { body = JSON.parse((await readBody(req, 16 * 1024)).toString()) as Record<string, unknown>; if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "project_id")) throw new Error("invalid"); }
    catch { writeError(res, 400, "invalid request body"); return; }
    const projectId = typeof body.project_id === "string" ? body.project_id : ""; if (!findProject(this.cfg, projectId)) { writeError(res, 404, "project not found"); return; }
    const issued = this.tickets.issue(projectId); writeJSON(res, 201, { ticket: issued.ticket, expires_at: issued.expiresAt.toISOString().replace(/\.\d{3}Z$/, "Z"), ws_path: "/api/agent/ws" });
  }

  private async serveSPA(requestPath: string, res: ServerResponse, headOnly: boolean): Promise<void> {
    const clean = path.normalize(`/${requestPath}`).replace(/^\/+/, "") || "index.html"; let file = path.join(this.cfg.web_dir, clean);
    if (!file.startsWith(path.resolve(this.cfg.web_dir) + path.sep)) file = path.join(this.cfg.web_dir, "index.html");
    try { const info = await stat(file); if (!info.isFile()) throw new Error(); } catch { file = path.join(this.cfg.web_dir, "index.html"); }
    res.statusCode = 200; res.setHeader("Content-Type", contentTypes[path.extname(file)] ?? "application/octet-stream"); if (headOnly) { res.end(); return; } createReadStream(file).on("error", () => { if (!res.headersSent) writeError(res, 404, "not found"); else res.destroy(); }).pipe(res);
  }

  private rejectUpgrade(socket: Duplex, status: number, message: string): void { const body = `${JSON.stringify({ error: message })}\n`; socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`); socket.end(); }
  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost"); if (!["/api/agent/ws", "/api/codex/ws"].includes(url.pathname)) { this.rejectUpgrade(socket, 404, "not found"); return; }
    const record = this.tickets.consume(url.searchParams.get("ticket") ?? ""); if (!record) { this.rejectUpgrade(socket, 401, "ticket is invalid, expired, or already used"); return; }
    const project = findProject(this.cfg, record.projectId); if (!project) { this.rejectUpgrade(socket, 401, "ticket project no longer exists"); return; }
    if (++this.active > this.cfg.security.max_connections) { this.active--; this.rejectUpgrade(socket, 429, "connection limit reached"); return; }
    if (!this.originAllowed(req)) { this.active--; this.rejectUpgrade(socket, 403, "origin is not allowed"); return; }
    try { this.websocketServer.handleUpgrade(req, socket, head, (client) => {
      let released = false; const release = () => { if (!released) { released = true; this.active--; } }; client.once("close", release); client.once("error", release);
      const backend = this.backends.get(project.backendId); if (!backend) { void sendWebSocket(client, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32080, message: "project backend is unavailable" } })).finally(() => client.close()); return; }
      console.log(`websocket connected remote=${displayAddress(req)} project=${project.id} backend=${backend.kind}`);
      backend.serve(this.signal, client, project).catch(async (error) => { if (client.readyState === WebSocket.OPEN) await sendWebSocket(client, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32080, message: "agent backend is unavailable" } })).catch(() => {}); console.error(`backend connection closed project=${project.id} backend=${backend.kind} error=${(error as Error).message}`); client.close(); });
    }); } catch { this.active--; if (!socket.destroyed) this.rejectUpgrade(socket, 400, "websocket upgrade failed"); }
  }
  listen(): Promise<void> {
    const match = this.cfg.listen.match(/^\[([^\]]+)\]:(\d+)$/) ?? this.cfg.listen.match(/^([^:]*):(\d+)$/); if (!match) throw new Error("listen must use host:port"); const host = match[1] || undefined; const port = Number(match[2]);
    return new Promise((resolve, reject) => { this.server.once("error", reject); this.server.listen(port, host, () => { console.log(`Cloud Agent gateway listening on ${this.cfg.listen}`); resolve(); }); });
  }
  async close(): Promise<void> { this.websocketServer.clients.forEach((client) => client.close(1001, "server shutting down")); await new Promise<void>((resolve) => this.server.close(() => resolve())); }
}

function sendWebSocket(socket: WebSocket, payload: string): Promise<void> { return new Promise((resolve, reject) => { let settled = false; const timer = setTimeout(() => { if (settled) return; settled = true; socket.terminate(); reject(new Error("websocket write timed out")); }, 10_000); socket.send(payload, (error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(); }); }); }
function displayAddress(req: IncomingMessage): string { const forwarded = (req.headers["x-forwarded-for"] ?? "").toString().trim(); return forwarded ? forwarded.split(",")[0] : req.socket.remoteAddress ?? ""; }
