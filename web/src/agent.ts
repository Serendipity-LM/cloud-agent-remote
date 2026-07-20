import type { AgentItem, AgentThread, ApprovalRequest, ChatAttachment, ChatMessage, JsonRpcNotification } from "./types";

type JsonRpcId = number | string;
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: number };

export type AgentSocketHandlers = {
  onNotification?: (event: JsonRpcNotification) => void;
  onApproval?: (request: ApprovalRequest) => void;
  onClose?: (reason: string) => void;
};

export class AgentSocket {
  private socket?: WebSocket;
  private nextId = 1;
  private pending = new Map<JsonRpcId, Pending>();
  private closedByUser = false;

  constructor(private readonly handlers: AgentSocketHandlers = {}) {}

  async connect(url: string): Promise<void> {
    this.closedByUser = false;
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = window.setTimeout(() => {
        socket.close();
        reject(new Error("连接远程 Agent 超时"));
      }, 10_000);
      socket.onopen = () => {
        window.clearTimeout(timer);
        this.socket = socket;
        resolve();
      };
      socket.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error("无法建立 Agent WebSocket"));
      };
      socket.onmessage = (event) => this.handleMessage(String(event.data));
      socket.onclose = (event) => this.handleClose(event.reason || `连接已关闭 (${event.code})`);
    });
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "cloud_agent_remote", title: "Cloud Agent Remote", version: "0.2.0" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    this.notify("initialized", {});
  }

  request<T = any>(method: string, params: Record<string, unknown>): Promise<T> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Agent 尚未连接"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 请求超时`));
      }, agentRequestTimeoutMs(method));
      this.pending.set(id, { resolve, reject, timer });
      this.socket?.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  respond(id: JsonRpcId, result: Record<string, unknown>): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  close(): void {
    this.closedByUser = true;
    this.socket?.close(1000, "user disconnected");
    this.socket = undefined;
  }

  private handleMessage(raw: string): void {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.method && message.id !== undefined) {
      this.handlers.onApproval?.({ id: message.id, method: message.method, params: message.params ?? {} });
      return;
    }
    if (message.method) {
      this.handlers.onNotification?.({ method: message.method, params: message.params ?? {} });
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      window.clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || "Agent 请求失败"));
      else pending.resolve(message.result);
    }
  }

  private handleClose(reason: string): void {
    this.socket = undefined;
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    if (!this.closedByUser) this.handlers.onClose?.(reason);
  }
}

export function agentRequestTimeoutMs(method: string): number {
  return method === "turn/start" || method === "turn/steer" ? 330_000 : 45_000;
}

export type ThreadRuntime = {
  messages: ChatMessage[];
  running: boolean;
  activeTurnId: string | null;
  loaded: boolean;
};

export type ThreadRuntimes = Record<string, ThreadRuntime>;

export type DisplayMessageGroup = {
  id: string;
  messages: ChatMessage[];
};

export function emptyThreadRuntime(loaded = false): ThreadRuntime {
  return { messages: [], running: false, activeTurnId: null, loaded };
}

export function runtimeFromThread(thread: AgentThread): ThreadRuntime {
  const activeTurn = [...(thread.turns ?? [])].reverse().find((turn) => turn.status === "inProgress");
  return {
    messages: messagesFromThread(thread),
    running: Boolean(activeTurn),
    activeTurnId: activeTurn?.id ?? null,
    loaded: true,
  };
}

export function mergeThreadRuntime(thread: AgentThread, existing?: ThreadRuntime): ThreadRuntime {
  const restored = runtimeFromThread(thread);
  if (!existing) return restored;
  if (existing.loaded) return existing;
  const messages = existing.messages.reduce((items, message) => upsertMessage(items, message), restored.messages);
  return {
    messages,
    running: existing.running || restored.running,
    activeTurnId: existing.activeTurnId ?? restored.activeTurnId,
    loaded: true,
  };
}

export function applyNotificationToRuntimes(runtimes: ThreadRuntimes, event: JsonRpcNotification): ThreadRuntimes {
  const params = event.params;
  const threadId = notificationThreadId(event);
  if (!threadId) return runtimes;
  const current = runtimes[threadId] ?? emptyThreadRuntime();
  let next = current;

  if (event.method === "turn/started") {
    next = { ...current, running: true, activeTurnId: params.turn?.id ?? current.activeTurnId };
  } else if (event.method === "item/agentMessage/delta") {
    const id = typeof params.itemId === "string" ? params.itemId : "";
    if (!id) return runtimes;
    const existing = current.messages.find((item) => item.id === id);
    next = {
      ...current,
      messages: upsertMessage(current.messages, {
        id,
        role: "assistant",
        text: `${existing?.text ?? ""}${params.delta ?? ""}`,
        pending: true,
      }),
    };
  } else if (event.method === "item/started" || event.method === "item/completed") {
    const item = messageFromItem(params.item);
    if (!item || item.role === "user") return runtimes;
    const pending = event.method === "item/started" || item.status === "pending" || item.status === "running";
    next = {
      ...current,
      messages: upsertMessage(current.messages, { ...item, pending }),
    };
  } else if (event.method === "turn/completed") {
    next = {
      ...current,
      running: false,
      activeTurnId: null,
      messages: current.messages.map((item) => ({ ...item, pending: false })),
    };
  } else {
    return runtimes;
  }

  return { ...runtimes, [threadId]: next };
}

function notificationThreadId(event: JsonRpcNotification): string {
  const direct = event.params.threadId;
  if (typeof direct === "string" && direct) return direct;
  const nested = event.params.turn?.threadId;
  return typeof nested === "string" ? nested : "";
}

export function messagesFromThread(thread: AgentThread): ChatMessage[] {
  let messages: ChatMessage[] = [];
  for (const turn of thread.turns ?? []) {
    for (const item of turn.items ?? []) {
      const message = messageFromItem(item);
      if (message) messages = upsertMessage(messages, message);
    }
  }
  return messages;
}

export function messageFromItem(item: AgentItem): ChatMessage | null {
  if (!item || typeof item !== "object") return null;
  if (item.type === "userMessage") {
    const text = (item.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
    if (!text) return null;
    const projected = projectUserAttachmentContext(text);
    return { id: item.id, role: "user", text: projected.text, ...(projected.attachments.length ? { attachments: projected.attachments } : {}) };
  }
  if (item.type === "agentMessage" || item.type === "plan") {
    return { id: item.id, role: "assistant", text: item.text ?? "", phaseGroup: item.phaseGroup, phaseOrder: item.phaseOrder };
  }
  if (item.type === "agentActivity") {
    return {
      id: item.id,
      role: "system",
      text: item.text ?? "正在处理",
      origin: item.origin,
      status: item.status,
      pending: item.status === "pending" || item.status === "running",
      kind: "activity",
      activityKind: item.activityKind,
      phaseGroup: item.phaseGroup,
      phaseOrder: item.phaseOrder,
    };
  }
  if (item.type === "commandExecution") {
    const output = item.aggregatedOutput ? `\n\n${item.aggregatedOutput}` : "";
    const origin = item.origin ? `${item.origin}\n` : "";
    return {
      id: item.id,
      role: "tool",
      text: `${origin}$ ${item.command ?? "command"}${output}`,
      origin: item.origin,
      summary: item.summary ?? summarizeCommand(item.command),
      status: item.status,
      phaseGroup: item.phaseGroup,
      phaseOrder: item.phaseOrder,
    };
  }
  if (item.type === "fileChange") {
    const origin = item.origin ? `${item.origin}\n` : "";
    const count = item.changes?.length ?? 0;
    return {
      id: item.id,
      role: "tool",
      text: `${origin}文件修改：${count} 项（${item.status ?? "unknown"}）`,
      origin: item.origin,
      summary: item.summary ?? `修改了 ${count} 个文件`,
      status: item.status,
      phaseGroup: item.phaseGroup,
      phaseOrder: item.phaseOrder,
    };
  }
  return null;
}

export function projectUserAttachmentContext(value: string): { text: string; attachments: ChatAttachment[] } {
  const marker = "\n\n以下附件已由网关上传到当前工作区";
  const markerIndex = value.indexOf(marker);
  if (markerIndex < 0) return { text: value, attachments: [] };
  const attachments: ChatAttachment[] = [];
  for (const line of value.slice(markerIndex + marker.length).split("\n")) {
    const match = /^- (图片|视频) (.+)$/.exec(line.trim());
    if (!match) continue;
    let name = match[2]
      .replace(/（将使用 OCR 文字回退）$/, "")
      .replace(/（已作为视觉输入）$/, "")
      .replace(/（已作为模型输入）$/, "")
      .replace(/: \/.*$/, "")
      .trim();
    if (!name) name = match[1];
    attachments.push({ name, kind: match[1] === "图片" ? "image" : "video" });
  }
  if (!attachments.length) return { text: value, attachments: [] };
  return { text: value.slice(0, markerIndex).trim() || "请查看并处理附件。", attachments };
}

export function upsertMessage(messages: ChatMessage[], next: ChatMessage): ChatMessage[] {
  const index = messages.findIndex((message) => message.id === next.id);
  const copy = [...messages];
  if (index < 0) copy.push(next);
  else copy[index] = { ...copy[index], ...next };
  return orderSemanticPhases(copy, next.phaseGroup);
}

function orderSemanticPhases(messages: ChatMessage[], phaseGroup?: string): ChatMessage[] {
  if (!phaseGroup) return messages;
  const indexes: number[] = []; const phases: ChatMessage[] = [];
  messages.forEach((message, index) => { if (message.phaseGroup === phaseGroup) { indexes.push(index); phases.push(message); } });
  if (phases.length < 2) return messages;
  phases.sort((left, right) => (left.phaseOrder ?? Number.MAX_SAFE_INTEGER) - (right.phaseOrder ?? Number.MAX_SAFE_INTEGER));
  const ordered = [...messages]; indexes.forEach((index, phaseIndex) => { ordered[index] = phases[phaseIndex]; }); return ordered;
}

export function messagesForDisplay(messages: ChatMessage[], showToolMessages: boolean): ChatMessage[] {
  const visibleMessages = messages.filter((message) => !isLowValueCompletedActivity(message));
  if (showToolMessages) return visibleMessages;
  return visibleMessages.map((message) => {
    if (message.role !== "tool") return message;
    return {
      ...message,
      role: "system",
      text: message.summary ?? "执行工具",
      kind: "activity",
      activityKind: "tool",
      pending: message.status === "pending" || message.status === "running",
    };
  });
}

function isLowValueCompletedActivity(message: ChatMessage): boolean {
  if (message.kind !== "activity" || message.pending || message.status === "error") return false;
  const text = normalizedActivityText(message.text);
  return text === "分析完成" || text === "本轮处理完成";
}

export function groupMessagesForDisplay(messages: ChatMessage[]): DisplayMessageGroup[] {
  const groups: DisplayMessageGroup[] = [];
  for (const message of messages) {
    const key = activityGroupKey(message);
    const previous = groups.at(-1);
    if (key && previous && activityGroupKey(previous.messages[0]) === key) {
      const previousMessage = previous.messages.at(-1);
      if (previousMessage && isSameActivityEntry(previousMessage, message)) {
        previous.messages[previous.messages.length - 1] = {
          ...previousMessage,
          ...message,
          id: previousMessage.id,
          text: previousMessage.text,
          pending: message.pending,
          status: message.status,
        };
        continue;
      }
      previous.messages.push(message);
      continue;
    }
    groups.push({ id: message.id, messages: [message] });
  }
  return groups;
}

export function isCompletedActivityGroup(group: DisplayMessageGroup): boolean {
  return group.messages.length > 1
    && !group.messages.some((message) => message.pending || message.status === "pending" || message.status === "running" || message.status === "error");
}

function activityGroupKey(message: ChatMessage): string | null {
  if (message.kind !== "activity" || message.status === "error") return null;
  const origin = message.origin?.trim() ?? "";
  const isSubagent = message.activityKind === "subagent"
    || /子\s*agent/i.test(origin)
    || /subagent/i.test(origin);
  return isSubagent
    ? `subagent:${origin}`
    : `activity:${origin}:${message.activityKind ?? "progress"}`;
}

function isSameActivityEntry(previous: ChatMessage, next: ChatMessage): boolean {
  return previous.kind === "activity"
    && next.kind === "activity"
    && normalizedActivityText(previous.text) === normalizedActivityText(next.text);
}

function normalizedActivityText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function shouldShowWaitingIndicator(messages: ChatMessage[], running: boolean): boolean {
  return running && !messages.some((message) => message.pending);
}

function summarizeCommand(command?: string): string {
  const name = command?.trim().split(/\s+/, 1)[0];
  return name ? `执行 ${name}` : "执行工具";
}
