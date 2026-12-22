/** The ticket and agent-task schemas take the ids the platform uses (cuids), not only UUIDs. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CreateAgentTaskSchema, CreateTicketSchema } from "../types";

const projectId = "cjld2cjxh0000qzrmn831i7rn";
const assigneeId = "cm1a2b3c4d5e6f7g8h9i0j1k2";

describe("ticket and agent-task ids", () => {
  it("parses a ticket with a cuid projectId and assigneeId", () => {
    const ticket = CreateTicketSchema.parse({ title: "Fix login bug", projectId, assigneeId });
    expect(ticket.projectId).toBe(projectId);
    expect(ticket.assigneeId).toBe(assigneeId);
  });

  it("parses an agent task with a cuid projectId", () => {
    const task = CreateAgentTaskSchema.parse({ type: "code_review", prompt: "Review this", projectId });
    expect(task.projectId).toBe(projectId);
  });

  it("still takes a UUID", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    expect(CreateTicketSchema.parse({ title: "t", projectId: id, assigneeId: id }).projectId).toBe(id);
  });

  it("refuses an empty id and a missing projectId", () => {
    expect(CreateTicketSchema.safeParse({ title: "t", projectId: "" }).success).toBe(false);
    expect(CreateTicketSchema.safeParse({ title: "t", projectId, assigneeId: "" }).success).toBe(false);
    expect(CreateTicketSchema.safeParse({ title: "t" }).success).toBe(false);
    expect(CreateAgentTaskSchema.safeParse({ type: "code_review", prompt: "p", projectId: "" }).success).toBe(false);
  });

  it("takes a story and research as a ticket's type, and refuses a chore", () => {
    for (const type of ["story", "research"]) expect(CreateTicketSchema.parse({ title: "t", projectId, type }).type).toBe(type);
    expect(CreateTicketSchema.safeParse({ title: "t", projectId, type: "chore" }).success).toBe(false);
  });

  it("runs the README validation example as written", () => {
    const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
    const block = /Zod schemas validate API input[^\n]*\n\n```ts\n([\s\S]*?)```/.exec(readme);
    expect(block).not.toBeNull();
    const call = /const input = (CreateTicketSchema\.parse\([\s\S]*?\));/.exec(block![1]);
    expect(call).not.toBeNull();
    const run = new Function("CreateTicketSchema", `return ${call![1]};`);
    expect(run(CreateTicketSchema).projectId).toBe(projectId);
  });
});
