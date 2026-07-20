import assert from "node:assert/strict";
import test from "node:test";
import { TicketStore } from "./tickets.js";

test("ticket is single use", () => {
  const store = new TicketStore(60_000); const issued = store.issue("project-a");
  assert.equal(store.consume(issued.ticket)?.projectId, "project-a"); assert.equal(store.consume(issued.ticket), undefined);
});

test("expired ticket fails closed", () => {
  const store = new TicketStore(-1_000); const issued = store.issue("project-a"); assert.equal(store.consume(issued.ticket), undefined);
});
