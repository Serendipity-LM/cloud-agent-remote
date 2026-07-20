import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { attachmentRelativeDir } from "./attachments.js";
import { GatewayPolicy } from "./policy.js";
import type { Project } from "./types.js";

const project: Project = { id: "repo", name: "Repo", path: "/workspaces/repo", backend: "codex", backendId: "codex" };
function request(policy: GatewayPolicy, id: number, method: string, params: unknown = {}): Record<string, unknown> { return JSON.parse(policy.validateClient(JSON.stringify({ jsonrpc: "2.0", id, method, params }))).params as Record<string, unknown>; }
function register(policy: GatewayPolicy, id = "allowed"): void { request(policy, 90, "thread/list"); const observed = policy.observeUpstream(JSON.stringify({ jsonrpc: "2.0", id: 90, result: { data: [{ id, cwd: policy.project.path }], nextCursor: null, backwardsCursor: null } })); assert.ok(observed.forward); }

test("thread and turn requests are rewritten to selected project", () => {
  const policy = new GatewayPolicy(project, false, false); const list = request(policy, 1, "thread/list", { cwd: "/etc", limit: 999 }); assert.equal(list.cwd, project.path); assert.equal(list.limit, 50);
  const start = request(policy, 2, "thread/start", { cwd: "/etc", approvalPolicy: "never", sandbox: "danger-full-access" }); assert.equal(start.approvalPolicy, "on-request"); assert.equal(start.sandbox, "workspace-write");
  assert.throws(() => request(policy, 3, "turn/start", { threadId: "foreign", input: [{ type: "text", text: "hi" }] }), /outside/);
  register(policy); const turn = request(policy, 4, "turn/start", { threadId: "allowed", approvalPolicy: "never", input: [{ type: "text", text: " hello " }] }); assert.deepEqual(turn.sandboxPolicy, { type: "workspaceWrite", writableRoots: [project.path], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
});

test("model list is filtered and model selection requires allowlist", () => {
  const policy = new GatewayPolicy(project, false, false); request(policy, 12, "model/list", { limit: 999, includeHidden: true }); const observed = policy.observeUpstream(JSON.stringify({ jsonrpc: "2.0", id: 12, result: { data: [{ id: "safe", model: "opencode/big-pickle", displayName: "Big Pickle", apiKey: "secret" }], nextCursor: null } })); assert.ok(observed.forward); assert.doesNotMatch(observed.forward!, /apiKey/); assert.equal(request(policy, 13, "thread/start", { model: "opencode/big-pickle" }).model, "opencode/big-pickle"); assert.throws(() => request(policy, 14, "thread/start", { model: "attacker/model" }), /not available/);
});

test("configured Codex models replace upstream catalog", () => {
  const policy = new GatewayPolicy(project, false, false, ["corp/model-a", "corp/model-b"], "corp/model-b"); request(policy, 1, "model/list"); const observed = policy.observeUpstream(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { data: [{ model: "upstream" }, { model: "corp/model-a", hidden: true }], nextCursor: "unsafe" } })); const result = JSON.parse(observed.forward!).result; assert.deepEqual(result.data.map((model: Record<string, unknown>) => model.model), ["corp/model-a", "corp/model-b"]); assert.equal(result.data[0].hidden, false); assert.equal(result.data[1].isDefault, true); assert.equal(result.nextCursor, null);
});

test("unknown methods and foreign archive fail closed", () => {
  const policy = new GatewayPolicy(project, false, false); assert.throws(() => request(policy, 1, "shell/run"), /not allowed/); register(policy); assert.throws(() => request(policy, 2, "thread/archive", { threadId: "foreign" }), /outside/); request(policy, 3, "thread/archive", { threadId: "allowed" }); const observed = policy.observeUpstream(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { deleted: true, secret: "x" } })); assert.deepEqual(JSON.parse(observed.forward!).result, {}); assert.throws(() => request(policy, 4, "thread/read", { threadId: "allowed" }), /outside/);
});

test("only supported uploaded project media is accepted for explicitly enabled backends", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ccr-policy-")); const attachments = path.join(root, attachmentRelativeDir); await mkdir(attachments, { recursive: true }); const image = path.join(attachments, "screen.png"); const video = path.join(attachments, "clip.mp4"); await writeFile(image, Buffer.from("89504e470d0a1a0a00", "hex")); await writeFile(video, Buffer.from("000000186674797069736f6d", "hex")); const localProject = { ...project, path: root }; const policy = new GatewayPolicy(localProject, false, false, [], "", true); policy.allowedThreads.add("allowed"); const turn = request(policy, 1, "turn/start", { threadId: "allowed", input: [{ type: "localImage", path: image }, { type: "localVideo", path: video }] }); const input = turn.input as Record<string, unknown>[]; assert.equal(input[0].path, await realpath(image)); assert.equal(input[1].path, await realpath(video));
  const codexPolicy = new GatewayPolicy(localProject, false, false); codexPolicy.allowedThreads.add("allowed"); assert.throws(() => request(codexPolicy, 2, "turn/start", { threadId: "allowed", input: [{ type: "localVideo", path: video }] }), /not enabled|supported uploaded/);
  const outside = path.join(await mkdtemp(path.join(os.tmpdir(), "ccr-outside-")), "outside.png"); await writeFile(outside, Buffer.from("89504e470d0a1a0a00", "hex")); assert.throws(() => request(policy, 3, "turn/start", { threadId: "allowed", input: [{ type: "localImage", path: outside }] }), /outside/); assert.throws(() => request(policy, 4, "turn/start", { threadId: "allowed", input: [{ type: "image", url: "https://example.com/a.png" }] }), /supported uploaded/);
});

test("approval responses are bound to pending scoped requests", () => {
  const policy = new GatewayPolicy(project, false, false); register(policy); const requestFrame = { jsonrpc: "2.0", id: "approval-1", method: "item/commandExecution/requestApproval", params: { threadId: "allowed" } }; assert.ok(policy.observeUpstream(JSON.stringify(requestFrame)).forward); assert.equal(policy.validateClient(JSON.stringify({ jsonrpc: "2.0", id: "approval-1", result: { decision: "accept" } })), JSON.stringify({ jsonrpc: "2.0", id: "approval-1", result: { decision: "accept" } })); assert.throws(() => policy.validateClient(JSON.stringify({ jsonrpc: "2.0", id: "approval-1", result: { decision: "accept" } })), /pending/);
});

test("danger mode is server-forced and automatically approves", () => {
  const policy = new GatewayPolicy(project, false, true); assert.equal(request(policy, 1, "thread/start").approvalPolicy, "never"); register(policy); const turn = request(policy, 2, "turn/start", { threadId: "allowed", input: [{ type: "text", text: "hello" }] }); assert.deepEqual(turn.sandboxPolicy, { type: "dangerFullAccess" }); const observed = policy.observeUpstream(JSON.stringify({ jsonrpc: "2.0", id: "approval", method: "item/commandExecution/requestApproval", params: { threadId: "allowed" } })); assert.deepEqual(observed.reply?.result, { decision: "accept" });
});
