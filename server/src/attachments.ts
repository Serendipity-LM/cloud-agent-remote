import Busboy from "busboy";
import { randomBytes } from "node:crypto";
import { constants, lstatSync, mkdirSync, openSync, closeSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Project } from "./types.js";

export const attachmentRelativeDir = ".cloud-agent-remote/attachments";
export const maxImageBytes = 10 * 1024 * 1024;
export const maxVideoBytes = 50 * 1024 * 1024;
export const maxUploadBytes = maxVideoBytes + 1024 * 1024;

export const allowedAttachmentTypes: Record<string, { kind: "image" | "video"; extension: string; maxBytes: number }> = {
  "image/gif": { kind: "image", extension: ".gif", maxBytes: maxImageBytes },
  "image/jpeg": { kind: "image", extension: ".jpg", maxBytes: maxImageBytes },
  "image/png": { kind: "image", extension: ".png", maxBytes: maxImageBytes },
  "image/webp": { kind: "image", extension: ".webp", maxBytes: maxImageBytes },
  "video/mp4": { kind: "video", extension: ".mp4", maxBytes: maxVideoBytes },
  "video/quicktime": { kind: "video", extension: ".mov", maxBytes: maxVideoBytes },
  "video/webm": { kind: "video", extension: ".webm", maxBytes: maxVideoBytes },
};

export function detectAttachmentContentType(header: Uint8Array): string {
  const bytes = Buffer.from(header);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString())) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString() === "ftyp") return bytes.subarray(8, 12).toString() === "qt  " ? "video/quicktime" : "video/mp4";
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
  return "application/octet-stream";
}

export function pathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function ensurePrivateDirectorySync(directory: string): boolean {
  try {
    const info = lstatSync(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("path is not a directory");
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(directory, { mode: 0o700 }); return true;
  }
}

export function prepareAttachmentStorageSync(projectPath: string): string {
  let projectRoot: string;
  try { projectRoot = realpathSync(projectPath); } catch { throw new Error("selected project is unavailable"); }
  const metadataRoot = path.join(projectRoot, ".cloud-agent-remote");
  let created: boolean;
  try { created = ensurePrivateDirectorySync(metadataRoot); } catch { throw new Error("attachment storage must remain inside the selected project"); }
  if (created) writeFileSync(path.join(metadataRoot, ".gitignore"), "*\n", { mode: 0o600 });
  const directory = path.join(metadataRoot, "attachments");
  try { ensurePrivateDirectorySync(directory); } catch { throw new Error("attachment storage must remain inside the selected project"); }
  let resolved: string;
  try { resolved = realpathSync(directory); } catch { throw new Error("attachment storage must remain inside the selected project"); }
  if (!pathWithin(projectRoot, resolved)) throw new Error("attachment storage must remain inside the selected project");
  return resolved;
}

export function sanitizeAttachmentName(name: string): string {
  let result = path.basename(Buffer.from(name).toString("utf8")).trim().replace(/[\x00-\x1f\x7f]/g, "_");
  if (!result || result === ".") result = "attachment";
  return [...result].slice(0, 180).join("");
}

export interface UploadedAttachment { name: string; content_type: string; kind: string; path: string; size: number; }

export async function handleAttachmentUpload(
  req: IncomingMessage,
  res: ServerResponse,
  findProject: (id: string) => Project | undefined,
  writeJSON: (res: ServerResponse, status: number, value: unknown) => void,
): Promise<void> {
  const length = Number(req.headers["content-length"] ?? 0);
  if (length > maxUploadBytes) { writeJSON(res, 400, { error: "invalid or oversized attachment upload" }); return; }
  let busboy: Busboy.Busboy;
  try { busboy = Busboy({ headers: req.headers, defParamCharset: "utf8", limits: { fileSize: maxVideoBytes + 1, files: 1, fields: 8 } }); }
  catch { writeJSON(res, 400, { error: "invalid or oversized attachment upload" }); return; }
  let projectId = ""; let filename = ""; let fileBuffer: Buffer | undefined; let oversized = false; let totalBytes = 0;
  const chunks: Buffer[] = [];
  busboy.on("field", (name, value) => { if (name === "project_id") projectId = value.trim(); });
  busboy.on("file", (name, stream, info) => {
    if (name !== "file") { stream.resume(); return; }
    filename = info.filename;
    stream.on("limit", () => { oversized = true; });
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => { fileBuffer = Buffer.concat(chunks); });
  });
  const completed = new Promise<void>((resolve, reject) => { busboy.on("finish", resolve); busboy.on("error", reject); });
  req.on("data", (chunk: Buffer) => { totalBytes += chunk.length; if (totalBytes > maxUploadBytes && !busboy.destroyed) busboy.destroy(new Error("oversized attachment upload")); });
  req.pipe(busboy);
  try { await completed; } catch { writeJSON(res, 400, { error: "invalid or oversized attachment upload" }); return; }
  const project = findProject(projectId);
  if (!project) { writeJSON(res, 404, { error: "project not found" }); return; }
  if (!fileBuffer) { writeJSON(res, 400, { error: "attachment file is required" }); return; }
  if (!fileBuffer.length) { writeJSON(res, 400, { error: "attachment is empty" }); return; }
  const contentType = detectAttachmentContentType(fileBuffer.subarray(0, 512)); const rule = allowedAttachmentTypes[contentType];
  if (!rule) { writeJSON(res, 415, { error: "only JPEG, PNG, GIF, WebP, MP4, MOV, and WebM attachments are supported" }); return; }
  if (oversized || fileBuffer.length > rule.maxBytes) { writeJSON(res, 413, { error: `${rule.kind} attachment is too large` }); return; }
  let directory: string;
  try { directory = prepareAttachmentStorageSync(project.path); }
  catch (error) { writeJSON(res, 500, { error: (error as Error).message }); return; }
  const storageName = `${randomBytes(16).toString("hex")}${rule.extension}`; const destination = path.join(directory, storageName);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(descriptor, fileBuffer); closeSync(descriptor); descriptor = undefined;
  } catch { if (descriptor !== undefined) try { closeSync(descriptor); } catch {} try { unlinkSync(destination); } catch {} writeJSON(res, 500, { error: "could not save attachment" }); return; }
  writeJSON(res, 201, { attachment: { name: sanitizeAttachmentName(filename), content_type: contentType, kind: rule.kind, path: destination, size: fileBuffer.length } satisfies UploadedAttachment });
}
