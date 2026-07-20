import type { Project, ServerUIConfig, UploadedAttachment } from "./types";

export function normalizeEndpoint(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("请输入服务器地址");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (!parsed.hostname) throw new Error("服务器地址无效");
  const localDevelopment = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !localDevelopment) {
    throw new Error("安卓客户端要求使用 HTTPS 服务器地址");
  }
  return parsed.toString().replace(/\/$/, "");
}

async function api<T>(endpoint: string, token: string, path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (!(init?.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const response = await fetch(`${endpoint}${path}`, {
    ...init,
    headers,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
  return body as T;
}

export async function fetchServerInfo(endpoint: string, token: string): Promise<{ projects: Project[]; ui?: ServerUIConfig }> {
  return api<{ projects: Project[]; ui?: ServerUIConfig }>(endpoint, token, "/api/projects");
}

export async function issueTicket(endpoint: string, token: string, projectId: string): Promise<string> {
  const result = await api<{ ticket: string; ws_path: string }>(endpoint, token, "/api/ws-ticket", {
    method: "POST",
    body: JSON.stringify({ project_id: projectId }),
  });
  const url = new URL(endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = result.ws_path;
  url.search = new URLSearchParams({ ticket: result.ticket }).toString();
  return url.toString();
}

export async function uploadAttachment(endpoint: string, token: string, projectId: string, file: File): Promise<UploadedAttachment> {
  const body = new FormData();
  body.set("project_id", projectId);
  body.set("file", file, file.name);
  const result = await api<{ attachment: UploadedAttachment }>(endpoint, token, "/api/attachments", {
    method: "POST",
    body,
  });
  return result.attachment;
}
