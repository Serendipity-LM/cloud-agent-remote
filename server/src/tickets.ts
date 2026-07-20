import { createHash, randomBytes } from "node:crypto";

export interface TicketRecord { projectId: string; expiresAt: Date; }

export class TicketStore {
  readonly #ttlMs: number;
  readonly #tickets = new Map<string, TicketRecord>();
  constructor(ttlMs: number) { this.#ttlMs = ttlMs; }
  issue(projectId: string): { ticket: string; expiresAt: Date } {
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + this.#ttlMs);
    this.cleanup(); this.#tickets.set(this.key(ticket), { projectId, expiresAt });
    return { ticket, expiresAt };
  }
  consume(ticket: string): TicketRecord | undefined {
    this.cleanup(); const key = this.key(ticket); const record = this.#tickets.get(key);
    if (!record || record.expiresAt.getTime() <= Date.now()) return undefined;
    this.#tickets.delete(key); return record;
  }
  private key(ticket: string): string { return createHash("sha256").update(ticket).digest("hex"); }
  private cleanup(): void { const now = Date.now(); for (const [key, record] of this.#tickets) if (record.expiresAt.getTime() <= now) this.#tickets.delete(key); }
}
