import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type WebSocket from "ws";
import { prepareAttachmentStorageSync } from "./attachments.js";
import { GatewayPolicy } from "./policy.js";
import { ManagedProcess } from "./process.js";
import { OpenCodeBackend, OpenCodeConnection, ocrActivityText, openCodeEventSessionID, openCodeItem, openCodeItemEventMethod, openCodePermissionRules, openCodeReasoningSummary, openCodeStepSummary, openCodeThread, openCodeToolCommand, openCodeToolSummary, openCodeTurns, stringParam } from "./opencode.js";
import type { BackendConfig, JsonObject, Project, RpcEnvelope } from "./types.js";

const project: Project = { id: "repo", name: "Repo", path: "/workspaces/repo", backend: "oc", backendId: "oc" };
const cfg = (listen = "http://127.0.0.1:4096"): BackendConfig => ({ id: "oc", type: "opencode", bin: "opencode", managed: false, listen, token_file: "", username: "opencode", password_file: "/tmp/password", providerBaseURL: "", allowedModels: [], defaultModel: "", ocrModels: [], ocrCommand: "tesseract", ocrLanguages: "eng+chi_sim", ocrTimeoutMs: 30_000 });

test("OpenCode thread and history projection do not leak reasoning", () => {
  const thread = openCodeThread({ id: "ses_1", title: "Fix tests", directory: project.path, time: { updated: 1_720_000_000_000 }, model: { id: "big-pickle", providerID: "opencode" } }, undefined);
  assert.equal(thread.updatedAt, 1_720_000_000); assert.equal(thread.model, "opencode/big-pickle");
  const turns = openCodeTurns("ses_1", [
    { info: { id: "user", role: "user" }, parts: [{ id: "u", type: "text", text: "hello" }] },
    { info: { id: "agent", role: "assistant" }, parts: [{ id: "r", type: "reasoning", text: "private chain" }, { id: "a", type: "text", text: "world" }, { id: "t", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "ok" } }] },
  ]);
  const encoded = JSON.stringify(turns); for (const expected of ["userMessage", "agentMessage", "agentActivity", "正在理解任务并规划下一步", "commandExecution", "npm test", "world"]) assert.match(encoded, new RegExp(expected)); assert.doesNotMatch(encoded, /private chain/);
});

test("OpenCode activity helpers preserve public progress only", () => {
  assert.equal(openCodeItemEventMethod({ status: "running" }), "item/started"); assert.equal(openCodeItemEventMethod({ status: "error" }), "item/completed");
  assert.equal(openCodeToolCommand("task", { description: "Explore repository", subagent_type: "explore", prompt: "private prompt" }), "task [explore] Explore repository");
  assert.match(openCodeToolSummary("read", { status: "error", error: "missing.go not found" }), /missing.go not found/);
  const reasoningPart = { id: "r", type: "reasoning", text: "private chain", time: { start: 1_000, end: 3_450 } }; const reasoning = JSON.stringify(openCodeItem(reasoningPart, "assistant")); assert.match(reasoning, /理解任务并规划下一步 · 2.5 秒/); assert.doesNotMatch(reasoning, /private chain|分析完成/);
  assert.equal(openCodeReasoningSummary(reasoningPart), "理解任务并规划下一步 · 2.5 秒");
  const stepPart = { type: "step-finish", reason: "tool-calls", cost: 0.0032, tokens: { input: 3_600, output: 420, reasoning: 260, cache: { read: 12_000, write: 800 } } }; assert.equal(openCodeStepSummary(stepPart), "决定下一步：调用工具 · 本轮 Token：输入 3,600 / 缓存读取 12,000 / 缓存写入 800 / 生成 420 / 内部推理 260 · 费用 $0.0032"); assert.doesNotMatch(JSON.stringify(openCodeItem(stepPart, "assistant")), /本轮处理完成/);
  assert.equal(openCodeToolSummary("read", { status: "completed", title: "src/main.ts" }), "读取文件：src/main.ts");
  assert.match(ocrActivityText(1, "button text"), /button text/);
});

test("OpenCode subagent links and text deltas fail closed", () => {
  const backend = new OpenCodeBackend(cfg(), new ManagedProcess(), "secret", false, false); const connection = new OpenCodeConnection(backend, project, {} as WebSocket, new GatewayPolicy(project, false, false));
  connection.rememberSessionLink({ id: "child", parentID: "parent", directory: project.path, title: "Explore" }); assert.deepEqual(connection.visibleSession("child"), { id: "parent", label: "Explore", child: true });
  connection.rememberMessageRole("message", "assistant"); const properties = { messageID: "message", partID: "reasoning", field: "text", delta: "private" }; assert.equal(connection.openCodeAgentTextDelta(properties), undefined); connection.rememberPartType("reasoning", "reasoning"); assert.equal(connection.openCodeAgentTextDelta(properties), undefined); connection.rememberPartType("answer", "text"); assert.deepEqual(connection.openCodeAgentTextDelta({ ...properties, partID: "answer", delta: "final" }), { partId: "answer", delta: "final" });
  assert.equal(openCodeEventSessionID({ part: { sessionID: "nested" } }), "nested");
});

test("OpenCode endpoints force project directory and permissions fail closed", () => {
  const backend = new OpenCodeBackend(cfg("http://127.0.0.1:4096/api"), new ManagedProcess(), "secret", false, false); const endpoint = new URL(backend.endpoint("/session?directory=%2Fetc&limit=20", project.path)); assert.equal(endpoint.searchParams.get("directory"), project.path); assert.equal(endpoint.searchParams.get("limit"), "20");
  const actions = Object.fromEntries(openCodePermissionRules(false, false).map((rule) => [rule.permission, rule.action])); assert.equal(actions.bash, "ask"); assert.equal(actions.external_directory, "deny"); assert.equal(actions.webfetch, "deny"); assert.equal(openCodePermissionRules(true, false)[5].action, "ask"); assert.ok(openCodePermissionRules(false, true).every((rule) => rule.action === "allow"));
});

test("OpenCode adapter uses the policy-scoped protocol end to end", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ccr-opencode-")); const imageDirectory = prepareAttachmentStorageSync(root); const imagePath = path.join(imageDirectory, "screen.png"); const videoPath = path.join(imageDirectory, "clip.mp4"); const image = Buffer.from("89504e470d0a1a0a00000000", "hex"); const video = Buffer.from("000000186674797069736f6d00000000", "hex"); await writeFile(imagePath, image); await writeFile(videoPath, video);
  const fakeOCR = path.join(root, "fake-ocr"); await writeFile(fakeOCR, "#!/bin/sh\nprintf 'button text\\n'\n", { mode: 0o700 }); await chmod(fakeOCR, 0o700);
  const fakeProbe = path.join(root, "fake-probe"); await writeFile(fakeProbe, "#!/usr/bin/env node\nprocess.stdout.write('30\\n');\n", { mode: 0o700 }); await chmod(fakeProbe, 0o700);
  const fakeFFmpeg = path.join(root, "fake-ffmpeg"); await writeFile(fakeFFmpeg, "#!/usr/bin/env node\nconst fs=require('node:fs'); const args=process.argv.slice(2); if(args.some((arg)=>arg.includes('showinfo'))) process.stderr.write('[Parsed_showinfo_3] n:0 pts:10 pts_time:10\\n'); else fs.writeFileSync(args.at(-1), Buffer.from('89504e470d0a1a0a00000000','hex'));\n", { mode: 0o700 }); await chmod(fakeFFmpeg, 0o700);
  let prompt: JsonObject | undefined; let deleted = false;
  const api = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost"); assert.equal(req.headers.authorization, `Basic ${Buffer.from("opencode:secret").toString("base64")}`); assert.equal(url.searchParams.get("directory"), root);
    const body = await new Promise<string>((resolve) => { let value = ""; req.setEncoding("utf8"); req.on("data", (chunk) => value += chunk); req.on("end", () => resolve(value)); });
    const json = (status: number, value: unknown) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && url.pathname === "/provider") json(200, { connected: ["opencode"], default: { opencode: "big-pickle" }, all: [{ id: "opencode", name: "OpenCode Zen", options: { apiKey: "must-not-leak" }, models: { "big-pickle": { id: "big-pickle", name: "Big Pickle", status: "active" }, "text-only": { id: "text-only", name: "Text Only", status: "active" } } }] });
    else if (req.method === "GET" && url.pathname === "/session") json(200, [{ id: "ses_1", title: "Repo", directory: root, time: { updated: 1_720_000_000_000 } }]);
    else if (req.method === "GET" && url.pathname === "/session/ses_1") json(200, { id: "ses_1", title: "Repo", directory: root });
    else if (req.method === "PATCH" && url.pathname === "/session/ses_1") { assert.ok(JSON.parse(body).permission); json(200, { id: "ses_1", directory: root }); }
    else if (req.method === "POST" && url.pathname === "/session/ses_1/prompt_async") { prompt = JSON.parse(body); res.statusCode = 204; res.end(); }
    else if (req.method === "DELETE" && url.pathname === "/session/ses_1") { deleted = true; json(200, true); }
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve)); t.after(() => api.close()); const address = api.address(); assert.ok(address && typeof address === "object");
  const backendConfig = cfg(`http://127.0.0.1:${address.port}`); backendConfig.ocrModels = ["opencode/text-only"]; backendConfig.ocrCommand = fakeOCR; backendConfig.videoFrameCommand = fakeFFmpeg; backendConfig.videoProbeCommand = fakeProbe;
  const backend = new OpenCodeBackend(backendConfig, new ManagedProcess(), "secret", false, false); const messages: RpcEnvelope[] = []; const socket = { send(value: string, callback: (error?: Error) => void) { messages.push(JSON.parse(value)); callback(); } } as unknown as WebSocket; const localProject = { ...project, path: root }; const connection = new OpenCodeConnection(backend, localProject, socket, new GatewayPolicy(localProject, false, false, [], "", true)); const signal = new AbortController().signal;
  const invoke = async (id: number, method: string, params: unknown) => { await connection.handleClientFrame(JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal); const index = messages.findIndex((message) => message.id === id && !message.method); assert.notEqual(index, -1); return messages.splice(index, 1)[0]; };
  const models = await invoke(1, "model/list", {}); assert.match(JSON.stringify(models.result), /opencode\/big-pickle/); assert.match(JSON.stringify(models.result), /imageInputMode.*ocr/); assert.match(JSON.stringify(models.result), /videoInputMode.*ocr/); assert.doesNotMatch(JSON.stringify(models.result), /apiKey/);
  const sessions = await invoke(2, "thread/list", { cwd: "/etc", limit: 10 }); assert.match(JSON.stringify(sessions.result), /ses_1/); assert.doesNotMatch(JSON.stringify(sessions.result), /\/etc/);
  const turn = await invoke(3, "turn/start", { threadId: "ses_1", model: "opencode/big-pickle", input: [{ type: "text", text: "hello" }, { type: "localImage", path: imagePath }] }); assert.equal(turn.error, undefined); assert.equal(stringParam((prompt?.model), "providerID"), "opencode"); const parts = prompt?.parts as JsonObject[]; assert.equal(parts[1].mime, "image/png"); assert.equal(Buffer.from((parts[1].url as string).split(",")[1], "base64").toString("hex"), image.toString("hex"));
  const videoTurn = await invoke(4, "turn/start", { threadId: "ses_1", model: "opencode/big-pickle", input: [{ type: "text", text: "watch video" }, { type: "localVideo", path: videoPath }] }); assert.equal(videoTurn.error, undefined); const videoParts = prompt?.parts as JsonObject[]; assert.equal(videoParts[1].mime, "video/mp4"); assert.equal(Buffer.from((videoParts[1].url as string).split(",")[1], "base64").toString("hex"), video.toString("hex"));
  const ocrTurn = await invoke(5, "turn/start", { threadId: "ses_1", model: "opencode/text-only", input: [{ type: "text", text: "read screenshot" }, { type: "localImage", path: imagePath }] }); assert.equal(ocrTurn.error, undefined); const ocrParts = prompt?.parts as JsonObject[]; assert.equal(ocrParts[1].type, "text"); assert.match(stringParam(ocrParts[1], "text"), /button text/); assert.equal(messages.filter((message) => message.method === "item\/started").length, 1); assert.equal(messages.filter((message) => message.method === "item\/completed").length, 1); messages.length = 0;
  const videoOCRTurn = await invoke(6, "turn/start", { threadId: "ses_1", model: "opencode/text-only", input: [{ type: "text", text: "read video" }, { type: "localVideo", path: videoPath }] }); assert.equal(videoOCRTurn.error, undefined); const videoOCRParts = prompt?.parts as JsonObject[]; assert.equal(videoOCRParts[1].type, "text"); assert.match(stringParam(videoOCRParts[1], "text"), /kind="video".*button text/s); assert.equal(messages.filter((message) => message.method === "item\/started").length, 1); assert.equal(messages.filter((message) => message.method === "item\/completed").length, 1); messages.length = 0;
  const archived = await invoke(7, "thread/archive", { threadId: "ses_1" }); assert.deepEqual(archived.result, {}); assert.equal(deleted, true);
  const rejected = await invoke(8, "shell/run", { command: "id" }); assert.match(JSON.stringify(rejected.error), /not allowed/);
});

test("OpenCode OCR timeout ends the turn request without poisoning the connection", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ccr-opencode-timeout-")); const imageDirectory = prepareAttachmentStorageSync(root); const imagePath = path.join(imageDirectory, "screen.png"); await writeFile(imagePath, Buffer.from("89504e470d0a1a0a00000000", "hex"));
  const fakeOCR = path.join(root, "fake-ocr"); await writeFile(fakeOCR, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o700 }); await chmod(fakeOCR, 0o700);
  const api = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost"); const json = (value: unknown) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && url.pathname === "/provider") json({ connected: ["opencode"], default: { opencode: "text-only" }, all: [{ id: "opencode", models: { "text-only": { id: "text-only", status: "active" } } }] });
    else if (req.method === "PATCH" && url.pathname === "/session/ses_1") json({ id: "ses_1", directory: root });
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve)); t.after(() => api.close()); const address = api.address(); assert.ok(address && typeof address === "object");
  const backendConfig = cfg(`http://127.0.0.1:${address.port}`); backendConfig.ocrModels = ["opencode/text-only"]; backendConfig.ocrCommand = fakeOCR; backendConfig.ocrTimeoutMs = 40;
  const backend = new OpenCodeBackend(backendConfig, new ManagedProcess(), "secret", false, false); const messages: RpcEnvelope[] = []; const socket = { send(value: string, callback: (error?: Error) => void) { messages.push(JSON.parse(value)); callback(); } } as unknown as WebSocket; const localProject = { ...project, path: root }; const policy = new GatewayPolicy(localProject, false, false); policy.allowedThreads.add("ses_1"); const connection = new OpenCodeConnection(backend, localProject, socket, policy); const signal = new AbortController().signal;
  const invoke = async (id: number, method: string, params: unknown) => { await connection.handleClientFrame(JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal); const message = messages.find((candidate) => candidate.id === id && !candidate.method); assert.ok(message); return message; };
  const initialModels = await invoke(1, "model/list", {}); assert.equal(initialModels.error, undefined);
  const timedOut = await invoke(2, "turn/start", { threadId: "ses_1", model: "opencode/text-only", input: [{ type: "localImage", path: imagePath }] }); assert.match(JSON.stringify(timedOut.error), /timed out after 40 ms/);
  const modelsAfterTimeout = await invoke(3, "model/list", {}); assert.equal(modelsAfterTimeout.error, undefined); assert.match(JSON.stringify(modelsAfterTimeout.result), /text-only/);
});
