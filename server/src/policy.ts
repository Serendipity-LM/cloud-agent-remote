import { openSync, closeSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { allowedAttachmentTypes, attachmentRelativeDir, detectAttachmentContentType, maxImageBytes, maxVideoBytes, pathWithin } from "./attachments.js";
import type { JsonObject, Project, RpcEnvelope, RpcId } from "./types.js";

const allowedClientMethods = new Set(["initialize", "initialized", "model/list", "account/rateLimits/read", "thread/list", "thread/start", "thread/resume", "thread/read", "thread/turns/list", "thread/archive", "turn/start", "turn/steer", "turn/interrupt"]);
const allowedApprovalMethods = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "execCommandApproval", "applyPatchApproval"]);

function object(value: unknown): JsonObject | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined; }
function stringValue(value: unknown): string { return typeof value === "string" ? value : ""; }
function idKey(value: RpcId | undefined): string { return value === undefined ? "" : JSON.stringify(value); }
export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(min, Math.min(max, parsed));
}
export function samePath(left: string, right: string): boolean { return !!left && !!right && path.normalize(left) === path.normalize(right); }

interface PendingRequest { method: string; threadId: string; }
export interface ObserveResult { forward?: string; reply?: RpcEnvelope; }

export class GatewayPolicy {
  readonly project: Project;
  readonly networkAccess: boolean;
  readonly dangerFullAccess: boolean;
  readonly pendingRequests = new Map<string, PendingRequest>();
  readonly pendingApprovals = new Map<string, string>();
  readonly allowedThreads = new Set<string>();
  allowedModels: Set<string>;
  readonly configuredModels: string[];
  readonly defaultModel: string;

  constructor(project: Project, networkAccess: boolean, dangerFullAccess: boolean, configuredModels: string[] = [], defaultModel = "", readonly allowLocalVideo = false) {
    this.project = project; this.networkAccess = networkAccess; this.dangerFullAccess = dangerFullAccess;
    this.configuredModels = [...configuredModels]; this.allowedModels = new Set(configuredModels); this.defaultModel = defaultModel;
  }

  validateClient(payload: string | Buffer): string {
    let frame: RpcEnvelope;
    try { frame = JSON.parse(payload.toString()) as RpcEnvelope; } catch { throw new Error("invalid JSON-RPC frame"); }
    if (!frame.method) return this.validateApprovalResponse(frame, payload.toString());
    if (!allowedClientMethods.has(frame.method)) throw new Error(`method ${JSON.stringify(frame.method)} is not allowed`);
    if (frame.method !== "initialized" && frame.id === undefined) throw new Error(`method ${JSON.stringify(frame.method)} requires an id`);
    const params = frame.params == null ? {} : object(frame.params);
    if (!params) throw new Error("params must be an object");
    let safe: JsonObject;
    switch (frame.method) {
      case "initialize": safe = { clientInfo: { name: "cloud_agent_remote", title: "Cloud Agent Remote", version: "0.2.0" }, capabilities: { experimentalApi: false, requestAttestation: false } }; break;
      case "initialized": safe = {}; break;
      case "thread/list": safe = { cwd: this.project.path, limit: clampInt(params.limit, 20, 1, 50), sortKey: "updated_at", sortDirection: "desc", archived: false, useStateDbOnly: true }; break;
      case "thread/start": safe = this.safeThreadStart(params); break;
      case "thread/resume": safe = this.safeThreadResume(params); break;
      case "thread/read": safe = { threadId: this.requireAllowedThread(params), includeTurns: true }; break;
      case "thread/turns/list": safe = { threadId: this.requireAllowedThread(params), limit: clampInt(params.limit, 20, 1, 50), sortDirection: "desc", itemsView: "full" }; break;
      case "thread/archive": safe = { threadId: this.requireAllowedThread(params) }; break;
      case "turn/start": safe = this.safeTurnStart(params); break;
      case "turn/steer": safe = this.safeTurnSteer(params); break;
      case "turn/interrupt": safe = this.safeTurnInterrupt(params); break;
      case "model/list": safe = { limit: clampInt(params.limit, 100, 1, 100), includeHidden: false }; break;
      case "account/rateLimits/read": safe = {}; break;
      default: throw new Error(`method ${JSON.stringify(frame.method)} is not allowed`);
    }
    const rewritten: RpcEnvelope = { ...frame, jsonrpc: "2.0", params: safe };
    if (frame.id !== undefined) this.pendingRequests.set(idKey(frame.id), { method: frame.method, threadId: stringValue(safe.threadId) });
    return JSON.stringify(rewritten);
  }

  private validateApprovalResponse(frame: RpcEnvelope, original: string): string {
    const key = idKey(frame.id); if (!key) throw new Error("response id is required");
    const method = this.pendingApprovals.get(key); this.pendingApprovals.delete(key);
    if (!method) throw new Error("response does not match a pending approval");
    const result = object(frame.result); if (!result) throw new Error("approval result must be an object");
    const decision = stringValue(result.decision);
    const allowed = method.startsWith("item/") ? new Set(["accept", "decline", "cancel"]) : new Set(["approved", "denied", "abort"]);
    if (!allowed.has(decision)) throw new Error(`unsupported approval decision for ${method}`);
    return original;
  }

  private safeThreadStart(params: JsonObject): JsonObject {
    const model = this.safeModel(params.model);
    const result: JsonObject = { cwd: this.project.path, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" };
    if (this.dangerFullAccess) { result.approvalPolicy = "never"; delete result.approvalsReviewer; result.sandbox = "danger-full-access"; }
    if (model) result.model = model; return result;
  }
  private safeThreadResume(params: JsonObject): JsonObject {
    const threadId = this.requireAllowedThread(params);
    if (this.dangerFullAccess) return { threadId, cwd: this.project.path, approvalPolicy: "never", sandbox: "danger-full-access", excludeTurns: false };
    return { threadId, cwd: this.project.path, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write", excludeTurns: false };
  }
  private safeTurnStart(params: JsonObject): JsonObject {
    const threadId = this.requireAllowedThread(params); const input = this.safeUserInput(params.input); const model = this.safeModel(params.model);
    const result: JsonObject = { threadId, input, cwd: this.project.path, approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "workspaceWrite", writableRoots: [this.project.path], networkAccess: this.networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: false } };
    if (this.dangerFullAccess) { result.approvalPolicy = "never"; delete result.approvalsReviewer; result.sandboxPolicy = { type: "dangerFullAccess" }; }
    if (model) result.model = model; return result;
  }
  private safeTurnSteer(params: JsonObject): JsonObject {
    const threadId = this.requireAllowedThread(params); const expectedTurnId = stringValue(params.expectedTurnId).trim();
    if (!expectedTurnId) throw new Error("expectedTurnId is required");
    return { threadId, expectedTurnId, input: this.safeUserInput(params.input) };
  }
  private safeTurnInterrupt(params: JsonObject): JsonObject {
    const threadId = this.requireAllowedThread(params); const turnId = stringValue(params.turnId).trim();
    if (!turnId) throw new Error("turnId is required"); return { threadId, turnId };
  }
  private requireAllowedThread(params: JsonObject): string {
    const threadId = stringValue(params.threadId).trim(); if (!threadId) throw new Error("threadId is required");
    if (!this.allowedThreads.has(threadId)) throw new Error("thread is outside the selected project"); return threadId;
  }
  private safeModel(value: unknown): string {
    const model = stringValue(value).trim(); if (!model) return ""; if (Buffer.byteLength(model) > 256) throw new Error("model is too long");
    if (!this.allowedModels.has(model)) throw new Error("model is not available for this backend"); return model;
  }
  private safeUserInput(value: unknown): JsonObject[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw new Error("input must contain 1 to 8 items");
    let attachments = 0; return value.map((entry) => {
      const item = object(entry); if (!item) throw new Error("input item must be an object");
      if (item.type === "text") { const text = stringValue(item.text).trim(); if (!text || Buffer.byteLength(text) > 64 * 1024) throw new Error("text input is empty or too large"); return { type: "text", text, text_elements: [] }; }
      if (item.type === "localImage") { if (++attachments > 4) throw new Error("no more than 4 media attachments are allowed"); return { type: "localImage", path: this.safeLocalImagePath(item.path) }; }
      if (item.type === "localVideo" && this.allowLocalVideo) { if (++attachments > 4) throw new Error("no more than 4 media attachments are allowed"); return { type: "localVideo", path: this.safeLocalVideoPath(item.path) }; }
      throw new Error("only text and supported uploaded local media input are allowed");
    });
  }
  safeLocalImagePath(value: unknown): string {
    return this.safeLocalAttachmentPath(value, "image");
  }
  safeLocalVideoPath(value: unknown): string {
    if (!this.allowLocalVideo) throw new Error("localVideo input is not enabled for this backend");
    return this.safeLocalAttachmentPath(value, "video");
  }
  private safeLocalAttachmentPath(value: unknown, kind: "image" | "video"): string {
    const inputType = kind === "image" ? "localImage" : "localVideo"; const maxBytes = kind === "image" ? maxImageBytes : maxVideoBytes;
    const requested = stringValue(value).trim(); if (!requested || requested.length > 4096 || !path.isAbsolute(requested)) throw new Error(`${inputType} path must be an absolute uploaded attachment path`);
    let projectRoot: string; let attachmentRoot: string; let resolved: string;
    try { projectRoot = realpathSync(this.project.path); } catch { throw new Error("project path is unavailable"); }
    try { attachmentRoot = realpathSync(path.join(projectRoot, attachmentRelativeDir)); } catch { throw new Error("attachment storage is unavailable"); }
    if (!pathWithin(projectRoot, attachmentRoot)) throw new Error("attachment storage is unavailable");
    try { resolved = realpathSync(requested); } catch { throw new Error(`${inputType} is outside the selected project's attachment storage`); }
    if (!pathWithin(attachmentRoot, resolved)) throw new Error(`${inputType} is outside the selected project's attachment storage`);
    let info; try { info = statSync(resolved); } catch { throw new Error(`${inputType} is unavailable or too large`); }
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) throw new Error(`${inputType} is unavailable or too large`);
    const descriptor = openSync(resolved, "r"); const header = Buffer.alloc(512); let read = 0;
    try { read = readSync(descriptor, header, 0, 512, 0); } finally { closeSync(descriptor); }
    const rule = allowedAttachmentTypes[detectAttachmentContentType(header.subarray(0, read))]; if (!rule || rule.kind !== kind) throw new Error(`${inputType} must be a supported uploaded ${kind}`);
    return resolved;
  }

  observeUpstream(payload: string | Buffer): ObserveResult {
    let frame: RpcEnvelope; try { frame = JSON.parse(payload.toString()) as RpcEnvelope; } catch { return {}; }
    if (frame.method && frame.id !== undefined) {
      if (!allowedApprovalMethods.has(frame.method)) return { reply: { jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "approval type is not supported by this client" } } };
      if (!this.paramsUseAllowedThread(frame.params)) return { reply: { jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "approval thread is outside the selected project" } } };
      if (this.dangerFullAccess) return { reply: { jsonrpc: "2.0", id: frame.id, result: { decision: frame.method.startsWith("item/") ? "accept" : "approved" } } };
      this.pendingApprovals.set(idKey(frame.id), frame.method); return { forward: payload.toString() };
    }
    if (frame.method) {
      if (frame.method === "thread/started") this.registerThreadFromParams(frame.params);
      if (frame.method === "thread/archived") { if (!this.paramsUseAllowedThread(frame.params)) return {}; const params = object(frame.params); this.allowedThreads.delete(stringValue(params?.threadId)); return { forward: payload.toString() }; }
      return this.paramsUseAllowedThreadOrEmpty(frame.params) ? { forward: payload.toString() } : {};
    }
    const request = this.pendingRequests.get(idKey(frame.id)); this.pendingRequests.delete(idKey(frame.id)); if (!request) return {};
    if (frame.error !== undefined) return { forward: payload.toString() };
    if (request.method === "model/list") { const result = this.filterModelList(frame.result); if (!result) return {}; frame.result = result; }
    else if (request.method === "thread/list") { const result = this.filterThreadList(frame.result); if (!result) return {}; frame.result = result; }
    else if (["thread/start", "thread/resume", "thread/read"].includes(request.method)) { if (!this.registerThreadFromResult(frame.result)) return {}; }
    else if (request.method === "thread/archive") { this.allowedThreads.delete(request.threadId); frame.result = {}; }
    return { forward: JSON.stringify(frame) };
  }

  private filterModelList(value: unknown): JsonObject | undefined {
    const result = object(value); if (!result || !Array.isArray(result.data)) return undefined;
    const restricted = this.configuredModels.length > 0; const configured = new Set(this.configuredModels); const models: JsonObject[] = []; const allowed = new Set<string>(); const seen = new Set<string>();
    for (const raw of result.data) {
      const candidate = object(raw); if (!candidate) continue; const model = stringValue(candidate.model).trim(); if (!model || model.length > 256 || (restricted && !configured.has(model))) continue;
      let id = stringValue(candidate.id).trim(); if (!id || id.length > 256) id = model; let displayName = stringValue(candidate.displayName).trim(); if (!displayName || displayName.length > 256) displayName = model;
      const description = [...stringValue(candidate.description).trim()].slice(0, 512).join("");
      const imageInputMode = candidate.imageInputMode === "ocr" ? "ocr" : candidate.imageInputMode === "native" ? "native" : undefined;
      const videoInputMode = candidate.videoInputMode === "ocr" ? "ocr" : candidate.videoInputMode === "native" ? "native" : undefined;
      models.push({ id, model, displayName, description, hidden: restricted ? false : candidate.hidden === true, isDefault: restricted ? model === this.defaultModel : candidate.isDefault === true, ...(imageInputMode ? { imageInputMode } : {}), ...(videoInputMode ? { videoInputMode } : {}) }); allowed.add(model); seen.add(model);
    }
    if (restricted) for (const model of this.configuredModels) if (!seen.has(model)) { models.push({ id: model, model, displayName: model, description: "Configured for this Codex backend", hidden: false, isDefault: model === this.defaultModel }); allowed.add(model); }
    this.allowedModels = allowed; return { data: models, nextCursor: restricted ? null : result.nextCursor ?? null };
  }
  private filterThreadList(value: unknown): JsonObject | undefined {
    const result = object(value); if (!result || !Array.isArray(result.data)) return undefined; const data = result.data.filter((entry) => this.registerThread(object(entry)));
    return { data, nextCursor: result.nextCursor ?? null, backwardsCursor: result.backwardsCursor ?? null };
  }
  private registerThreadFromResult(value: unknown): boolean { return this.registerThread(object(object(value)?.thread)); }
  private registerThreadFromParams(value: unknown): void { this.registerThread(object(object(value)?.thread)); }
  private registerThread(thread: JsonObject | undefined): boolean { const id = stringValue(thread?.id); const cwd = stringValue(thread?.cwd); if (!id || !samePath(cwd, this.project.path)) return false; this.allowedThreads.add(id); return true; }
  private paramsUseAllowedThread(value: unknown): boolean { const id = stringValue(object(value)?.threadId); return !!id && this.allowedThreads.has(id); }
  private paramsUseAllowedThreadOrEmpty(value: unknown): boolean { const params = object(value); if (!params) return true; const id = stringValue(params.threadId); return !id || this.allowedThreads.has(id); }
}

export function rpcPolicyError(id: RpcId | undefined, error: Error): string { return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: error.message } }); }
