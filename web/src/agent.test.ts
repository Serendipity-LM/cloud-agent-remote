import { describe, expect, it } from "vitest";
import { normalizeEndpoint } from "./api";
import { agentRequestTimeoutMs, applyNotificationToRuntimes, emptyThreadRuntime, groupMessagesForDisplay, isCompletedActivityGroup, messageFromItem, messagesForDisplay, messagesFromThread, projectUserAttachmentContext, shouldShowWaitingIndicator, upsertMessage, type ThreadRuntimes } from "./agent";

describe("agent message projection", () => {
  it("projects user and agent history", () => {
    const messages = messagesFromThread({
      id: "thread-1",
      cwd: "/repo",
      preview: "hello",
      updatedAt: 1,
      turns: [{
        id: "turn-1",
        status: "completed",
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "hello" }] },
          { id: "a1", type: "agentMessage", text: "world" },
        ],
      }],
    });
    expect(messages.map((message) => message.text)).toEqual(["hello", "world"]);
  });

  it("restores gateway attachment context as compact attachment cards", () => {
    const projected = projectUserAttachmentContext("这个报错是啥原因\n\n以下附件已由网关上传到当前工作区，请结合用户任务使用。图片和视频同时作为模型原生多模态输入提供：\n- 图片 截屏 2026-07-22.png（已作为模型输入）\n- 视频 demo.mov（将使用 OCR 文字回退）");
    expect(projected.text).toBe("这个报错是啥原因");
    expect(projected.attachments).toEqual([{ name: "截屏 2026-07-22.png", kind: "image" }, { name: "demo.mov", kind: "video" }]);
  });

  it("coalesces historical progress updates with the same item id", () => {
    const messages = messagesFromThread({
      id: "thread-1",
      cwd: "/repo",
      preview: "hello",
      updatedAt: 1,
      turns: [{
        id: "turn-1",
        status: "completed",
        items: [
          { id: "step-1", type: "agentActivity", text: "开始处理下一步", status: "running" },
          { id: "step-1", type: "agentActivity", text: "本轮处理完成", status: "completed" },
        ],
      }],
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ text: "本轮处理完成", pending: false });
    expect(messagesForDisplay(messages, true)).toEqual([]);
  });

  it("renders command output as a tool message", () => {
    const message = messageFromItem({ id: "cmd", type: "commandExecution", command: "go test ./...", aggregatedOutput: "ok", status: "completed" });
    expect(message?.role).toBe("tool");
    expect(message?.text).toContain("go test ./...");
    expect(message?.status).toBe("completed");
  });

  it("labels subagent tool output with its origin", () => {
    const message = messageFromItem({
      id: "child-read",
      type: "commandExecution",
      origin: "子 Agent · Explore repository",
      command: "read {\"filePath\":\"/repo/main.go\"}",
      status: "running",
    });
    expect(message?.text).toContain("子 Agent · Explore repository");
    expect(message?.status).toBe("running");
  });

  it("keeps a compact tool step when tool details are disabled", () => {
    const messages = [
      { id: "a1", role: "assistant" as const, text: "working" },
      { id: "t1", role: "tool" as const, text: "$ go test ./...", summary: "运行测试", status: "running" },
    ];
    const compact = messagesForDisplay(messages, false);
    expect(compact.map((message) => message.id)).toEqual(["a1", "t1"]);
    expect(compact[1]).toMatchObject({ role: "system", kind: "activity", text: "运行测试", pending: true });
    expect(messagesForDisplay(messages, true)).toEqual(messages);
  });

  it("hides low-value completed lifecycle markers but keeps active progress", () => {
    const messages = [
      { id: "thinking-running", role: "system" as const, kind: "activity" as const, activityKind: "thinking", text: "正在分析任务", status: "running", pending: true },
      { id: "thinking-completed", role: "system" as const, kind: "activity" as const, activityKind: "thinking", text: "分析完成", status: "completed", pending: false },
      { id: "step-completed", role: "system" as const, kind: "activity" as const, activityKind: "step", text: "本轮处理完成", status: "completed", pending: false },
      { id: "thinking-summary", role: "system" as const, kind: "activity" as const, activityKind: "thinking", text: "模型分析 · 2.5 秒", status: "completed", pending: false },
      { id: "step-summary", role: "system" as const, kind: "activity" as const, activityKind: "step", text: "模型步骤 · 准备调用工具 · Token 输入 3,600 / 输出 420 / 推理 260 · 费用 $0.0032", status: "completed", pending: false },
      { id: "tool-completed", role: "system" as const, kind: "activity" as const, activityKind: "tool", text: "读取了配置文件", status: "completed", pending: false },
    ];

    expect(messagesForDisplay(messages, true).map((message) => message.id)).toEqual(["thinking-running", "thinking-summary", "step-summary", "tool-completed"]);
    expect(messagesForDisplay(messages, false).map((message) => message.id)).toEqual(["thinking-running", "thinking-summary", "step-summary", "tool-completed"]);
  });

  it("projects public agent activity without exposing reasoning text", () => {
    const message = messageFromItem({
      id: "thinking-1",
      type: "agentActivity",
      activityKind: "thinking",
      origin: "OpenCode",
      text: "正在分析任务",
      status: "running",
    });
    expect(message).toMatchObject({ role: "system", kind: "activity", activityKind: "thinking", pending: true });
    expect(message?.text).toBe("正在分析任务");
  });

  it("groups adjacent progress from the same subagent stage", () => {
    const groups = groupMessagesForDisplay([
      { id: "child", role: "system", kind: "activity", activityKind: "subagent", origin: "子 Agent · 探索项目结构", text: "正在执行委派任务", pending: true },
      { id: "read-api", role: "system", kind: "activity", activityKind: "tool", origin: "子 Agent · 探索项目结构", text: "workspaces/dialogos/api" },
      { id: "read-components", role: "system", kind: "activity", activityKind: "tool", origin: "子 Agent · 探索项目结构", text: "workspaces/dialogos/components" },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].messages.map((message) => message.text)).toEqual([
      "正在执行委派任务",
      "workspaces/dialogos/api",
      "workspaces/dialogos/components",
    ]);
  });

  it("coalesces adjacent identical activity entries", () => {
    const groups = groupMessagesForDisplay([
      { id: "child", role: "system", kind: "activity", activityKind: "subagent", origin: "子 Agent · 探索项目结构", text: "正在执行委派任务", pending: true },
      { id: "glob-1", role: "system", kind: "activity", activityKind: "tool", origin: "子 Agent · 探索项目结构", text: "glob workspaces/dialogos", status: "running", pending: true },
      { id: "glob-2", role: "system", kind: "activity", activityKind: "search", origin: "子 Agent · 探索项目结构", text: " glob   workspaces/dialogos ", status: "completed", pending: false },
      { id: "glob-3", role: "system", kind: "activity", activityKind: "tool", origin: "子 Agent · 探索项目结构", text: "glob workspaces/dialogos/api", status: "completed", pending: false },
      { id: "glob-4", role: "system", kind: "activity", activityKind: "tool", origin: "子 Agent · 探索项目结构", text: "glob workspaces/dialogos", status: "completed", pending: false },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].messages.map((message) => message.text)).toEqual([
      "正在执行委派任务",
      "glob workspaces/dialogos",
      "glob workspaces/dialogos/api",
      "glob workspaces/dialogos",
    ]);
    expect(groups[0].messages[1]).toMatchObject({ id: "glob-1", status: "completed", pending: false });
  });

  it("keeps different main-agent stages and errors separate", () => {
    const groups = groupMessagesForDisplay([
      { id: "thinking", role: "system", kind: "activity", activityKind: "thinking", origin: "OpenCode", text: "分析完成" },
      { id: "step", role: "system", kind: "activity", activityKind: "step", origin: "OpenCode", text: "开始处理下一步" },
      { id: "error", role: "system", kind: "activity", activityKind: "tool", origin: "OpenCode", text: "读取失败", status: "error" },
    ]);
    expect(groups).toHaveLength(3);
  });

  it("marks a multi-step activity group complete only after pending work finishes", () => {
    const [active] = groupMessagesForDisplay([
      { id: "child", role: "system", kind: "activity", activityKind: "subagent", origin: "子 Agent · 探索项目结构", text: "正在执行", status: "running", pending: true },
      { id: "read", role: "system", kind: "activity", activityKind: "tool", origin: "子 Agent · 探索项目结构", text: "workspaces/dialogos" },
    ]);
    expect(isCompletedActivityGroup(active)).toBe(false);
    expect(isCompletedActivityGroup({
      ...active,
      messages: active.messages.map((message) => ({ ...message, status: "completed", pending: false })),
    })).toBe(true);
  });

  it("shows a waiting step before the first backend progress event", () => {
    expect(shouldShowWaitingIndicator([{ id: "u1", role: "user", text: "hello" }], true)).toBe(true);
    expect(shouldShowWaitingIndicator([{ id: "p1", role: "system", text: "running", pending: true }], true)).toBe(false);
    expect(shouldShowWaitingIndicator([], false)).toBe(false);
  });

  it("upserts streaming deltas without duplicating the item", () => {
    const first = upsertMessage([], { id: "a1", role: "assistant", text: "Hel" });
    const second = upsertMessage(first, { id: "a1", role: "assistant", text: "Hello" });
    expect(second).toHaveLength(1);
    expect(second[0].text).toBe("Hello");
  });

  it("orders one model call by semantic phase even when events arrive out of order", () => {
    let messages = upsertMessage([], { id: "tool", role: "tool", text: "读取文件", phaseGroup: "message-1", phaseOrder: 30 });
    messages = upsertMessage(messages, { id: "step", role: "system", kind: "activity", text: "决定调用工具", phaseGroup: "message-1", phaseOrder: 20 });
    messages = upsertMessage(messages, { id: "reasoning", role: "system", kind: "activity", text: "理解任务", phaseGroup: "message-1", phaseOrder: 10 });
    expect(messages.map((message) => message.id)).toEqual(["reasoning", "step", "tool"]);
  });

  it("keeps concurrent streaming output isolated by thread", () => {
    let runtimes: ThreadRuntimes = {
      first: { ...emptyThreadRuntime(true), running: true, activeTurnId: "turn-1" },
      second: emptyThreadRuntime(true),
    };
    runtimes = applyNotificationToRuntimes(runtimes, {
      method: "item/agentMessage/delta",
      params: { threadId: "first", itemId: "answer-1", delta: "后台输出" },
    });
    expect(runtimes.first.messages[0].text).toBe("后台输出");
    expect(runtimes.first.running).toBe(true);
    expect(runtimes.second.messages).toEqual([]);

    runtimes = applyNotificationToRuntimes(runtimes, {
      method: "turn/completed",
      params: { threadId: "first", turn: { id: "turn-1", status: "completed" } },
    });
    expect(runtimes.first.running).toBe(false);
    expect(runtimes.second).toEqual(emptyThreadRuntime(true));
  });

  it("keeps running tools pending until a completed update arrives", () => {
    let runtimes: ThreadRuntimes = { first: emptyThreadRuntime(true) };
    runtimes = applyNotificationToRuntimes(runtimes, {
      method: "item/started",
      params: {
        threadId: "first",
        item: { id: "task-1", type: "commandExecution", command: "task Explore repository", status: "running" },
      },
    });
    expect(runtimes.first.messages[0].pending).toBe(true);
    expect(runtimes.first.messages[0].status).toBe("running");

    runtimes = applyNotificationToRuntimes(runtimes, {
      method: "item/completed",
      params: {
        threadId: "first",
        item: { id: "task-1", type: "commandExecution", command: "task Explore repository", aggregatedOutput: "done", status: "completed" },
      },
    });
    expect(runtimes.first.messages).toHaveLength(1);
    expect(runtimes.first.messages[0].pending).toBe(false);
    expect(runtimes.first.messages[0].text).toContain("done");
  });
});

describe("gateway endpoint validation", () => {
  it("defaults to HTTPS", () => {
    expect(normalizeEndpoint("codex.example.com")).toBe("https://codex.example.com");
  });

  it("rejects remote cleartext HTTP", () => {
    expect(() => normalizeEndpoint("http://codex.example.com")).toThrow(/HTTPS/);
  });

  it("allows localhost HTTP for development", () => {
    expect(normalizeEndpoint("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
  });
});

describe("agent request timeouts", () => {
  it("allows a single OCR-backed turn to use the configured 300 second ceiling", () => {
    expect(agentRequestTimeoutMs("turn/start")).toBe(330_000);
    expect(agentRequestTimeoutMs("turn/steer")).toBe(330_000);
    expect(agentRequestTimeoutMs("model/list")).toBe(45_000);
  });
});
