import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { Application } from "./app.js";
import type { Config } from "./types.js";

async function startApp(t: test.TestContext): Promise<{ base: string; cfg: Config }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ccr-app-")); const repo = path.join(root, "repo"); await mkdir(repo); const cfg: Config = { listen: "127.0.0.1:0", access_token: "12345678901234567890123456789012", web_dir: "", allowed_origins: ["http://localhost"], backends: [{ id: "codex", type: "codex", bin: "codex", managed: false, listen: "ws://127.0.0.1:4222", token_file: path.join(root, "token"), username: "", password_file: "", providerBaseURL: "", allowedModels: [], defaultModel: "", ocrModels: [], ocrCommand: "tesseract", ocrLanguages: "eng+chi_sim", ocrTimeoutMs: 30_000 }], security: { ticket_ttl_seconds: 60, max_connections: 2, network_access: false, danger_full_access: false }, ui: { show_tool_messages: true }, projects: [{ id: "repo", name: "Repo", path: repo, backend: "codex", backendId: "codex" }, { id: "repo-copy", name: "Repo", path: repo, backend: "codex", backendId: "codex" }] };
  const controller = new AbortController(); const app = new Application(cfg, new Map(), controller.signal); await app.listen(); t.after(async () => { controller.abort(); await app.close(); }); const address = app.server.address(); assert.ok(address && typeof address === "object"); return { base: `http://127.0.0.1:${address.port}`, cfg };
}

test("projects, auth and one-time ticket API preserve the client contract", async (t) => {
  const { base, cfg } = await startApp(t); const unauthorized = await fetch(`${base}/api/projects`); assert.equal(unauthorized.status, 401);
  const headers = { Authorization: `Bearer ${cfg.access_token}` }; const response = await fetch(`${base}/api/projects`, { headers }); const body = await response.json(); assert.equal(body.ui.show_tool_messages, true); assert.equal(body.projects[0].ID, "repo"); assert.equal(body.projects[0].WorkspaceID, body.projects[1].WorkspaceID);
  const ticket = await fetch(`${base}/api/ws-ticket`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ project_id: "repo" }) }); assert.equal(ticket.status, 201); const issued = await ticket.json(); assert.equal(issued.ws_path, "/api/agent/ws"); assert.ok(issued.ticket); assert.equal(Number.isNaN(Date.parse(issued.expires_at)), false);
  const unknown = await fetch(`${base}/api/ws-ticket`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ project_id: "missing" }) }); assert.equal(unknown.status, 404);
  assert.equal((await fetch(`${base}/api/agent/ws`)).status, 400);
});

test("websocket tickets are scoped and single-use", async (t) => {
  const { base, cfg } = await startApp(t); const response = await fetch(`${base}/api/ws-ticket`, { method: "POST", headers: { Authorization: `Bearer ${cfg.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ project_id: "repo" }) }); const issued = await response.json(); const wsURL = `${base.replace(/^http/, "ws")}${issued.ws_path}?ticket=${encodeURIComponent(issued.ticket)}`;
  const first = new WebSocket(wsURL); const message = await new Promise<string>((resolve, reject) => { first.once("message", (data) => resolve(data.toString())); first.once("error", reject); }); assert.match(message, /project backend is unavailable/); first.close();
  const status = await new Promise<number>((resolve) => { const second = new WebSocket(wsURL); second.once("unexpected-response", (_request, retry) => { resolve(retry.statusCode ?? 0); retry.resume(); }); second.once("error", () => {}); }); assert.equal(status, 401);
});

test("attachment upload stores supported files and preserves UTF-8 names", async (t) => {
  const { base, cfg } = await startApp(t); const form = new FormData(); form.set("project_id", "repo"); const content = Buffer.from("89504e470d0a1a0a00000000", "hex"); form.set("file", new Blob([content], { type: "image/png" }), "截屏 2026-07-22.png"); const response = await fetch(`${base}/api/attachments`, { method: "POST", headers: { Authorization: `Bearer ${cfg.access_token}` }, body: form }); assert.equal(response.status, 201); const body = await response.json(); assert.equal(body.attachment.kind, "image"); assert.equal(body.attachment.content_type, "image/png"); assert.equal(body.attachment.name, "截屏 2026-07-22.png"); assert.deepEqual(await readFile(body.attachment.path), content); assert.equal((await readFile(path.join(cfg.projects[0].path, ".cloud-agent-remote", ".gitignore"), "utf8")), "*\n");
  const video = new FormData(); const videoContent = Buffer.from("000000186674797069736f6d00000000", "hex"); video.set("project_id", "repo"); video.set("file", new Blob([videoContent], { type: "video/mp4" }), "演示视频.mp4"); const videoResponse = await fetch(`${base}/api/attachments`, { method: "POST", headers: { Authorization: `Bearer ${cfg.access_token}` }, body: video }); assert.equal(videoResponse.status, 201); const videoBody = await videoResponse.json(); assert.equal(videoBody.attachment.kind, "video"); assert.equal(videoBody.attachment.content_type, "video/mp4"); assert.equal(videoBody.attachment.name, "演示视频.mp4"); assert.deepEqual(await readFile(videoBody.attachment.path), videoContent);
});

test("attachment upload rejects unsupported content and symlinked storage", async (t) => {
  const { base, cfg } = await startApp(t); const headers = { Authorization: `Bearer ${cfg.access_token}` }; const bad = new FormData(); bad.set("project_id", "repo"); bad.set("file", new Blob(["#!/bin/sh\n"]), "fake.png"); assert.equal((await fetch(`${base}/api/attachments`, { method: "POST", headers, body: bad })).status, 415);
  const outside = await mkdtemp(path.join(os.tmpdir(), "ccr-outside-")); await symlink(outside, path.join(cfg.projects[0].path, ".cloud-agent-remote")); const image = new FormData(); image.set("project_id", "repo"); image.set("file", new Blob([Buffer.from("89504e470d0a1a0a00", "hex")]), "screen.png"); assert.equal((await fetch(`${base}/api/attachments`, { method: "POST", headers, body: image })).status, 500);
});
