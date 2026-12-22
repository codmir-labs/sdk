/** The ticket calls: what goes out in the API's words, and what comes back in the published ones. */
import { afterEach, describe, expect, it } from "vitest";
import type { TicketStatus } from "../types";
import {
  DELETE_REFUSED, PROJECT_ID, TICKET, TICKET_CREATED, TICKET_DELETED, TICKET_ID, TICKET_UPDATED, TICKETS,
} from "./helpers/api-answers";
import { endFakeApi, fakeApi, newClient, rejection } from "./helpers/fake-api";

afterEach(endFakeApi);

const LISTED = {
  id: TICKET_ID,
  title: "Fix login",
  status: "review",
  priority: "high",
  type: "story",
  projectId: PROJECT_ID,
  labels: ["auth"],
  createdAt: "2026-01-02T03:04:05.000Z",
  updatedAt: "2026-01-03T03:04:05.000Z",
};

describe("listTickets", () => {
  it("returns the rows of data and the page as the type has it; a story comes back as a story", async () => {
    fakeApi({ json: TICKETS });
    const result = await newClient().listTickets(PROJECT_ID, { page: 2, pageSize: 50 });
    expect(result).toEqual({ data: [LISTED], pagination: { total: 51, page: 2, pageSize: 50, totalPages: 2 } });
    expect(Object.keys(result.data[0]).sort()).toEqual(Object.keys(LISTED).sort());
  });

  it("returns the same from a newer API that sends more", async () => {
    fakeApi({ json: { ...TICKETS, asOf: "2026-12-22T00:00:00.000Z", scope: "project", counts: { open: 1 } } });
    const result = await newClient().listTickets(PROJECT_ID, { page: 2, pageSize: 50 });
    expect(result).toEqual({ data: [LISTED], pagination: { total: 51, page: 2, pageSize: 50, totalPages: 2 } });
  });

  it("pageSize is the size the API really used", async () => {
    fakeApi({ json: { ...TICKETS, pagination: { page: 1, limit: 500, total: 51, totalPages: 1 } } });
    expect((await newClient().listTickets(PROJECT_ID, { pageSize: 9999 })).pagination.pageSize).toBe(500);
  });
});

describe("getTicket", () => {
  it("returns the ticket, with the project id it was given", async () => {
    fakeApi({ json: TICKET });
    const ticket = await newClient().getTicket(PROJECT_ID, "T-5");
    expect(ticket).toEqual({
      id: TICKET_ID,
      title: "Fix login",
      description: "Steps",
      status: "review",
      priority: "high",
      type: "bug",
      projectId: PROJECT_ID,
      assigneeId: "user_2",
      reporterId: "user_1",
      labels: ["auth"],
      dueDate: "2026-02-01T00:00:00.000Z",
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-03T03:04:05.000Z",
    });
    expect(Object.keys(ticket)).toHaveLength(13);
  });

  it.each([
    ["BACKLOG", "open"],
    ["TODO", "open"],
    ["OPEN", "open"],
    ["IN_PROGRESS", "in_progress"],
    ["NEEDS_REVIEW", "review"],
    ["DONE", "done"],
    ["CANCELED", "closed"],
    ["review", "review"],
    ["closed", "closed"],
    ["constructor", "open"],
    [null, "open"],
    [undefined, "open"],
  ])("status %s is %s", async (status, expected) => {
    fakeApi({ json: { ...TICKET, status } });
    expect((await newClient().getTicket(PROJECT_ID, TICKET_ID)).status).toBe(expected);
  });

  it("without priority, type and labels it is a medium task with no labels", async () => {
    fakeApi({ json: { ...TICKET, priority: null, type: undefined, labels: undefined } });
    expect(await newClient().getTicket(PROJECT_ID, TICKET_ID)).toMatchObject({ priority: "medium", type: "task", labels: [] });
  });
});

describe("createTicket", () => {
  it("the sample of the docs works and loses nothing", async () => {
    const calls = fakeApi({ status: 201, json: TICKET_CREATED });
    const input = { title: "Fix login", projectId: PROJECT_ID, status: "open", type: "bug", labels: ["auth"] } as const;
    const ticket = await newClient().createTicket({ ...input, labels: [...input.labels] });
    expect(calls[0].body).toEqual(input);
    expect(ticket).toEqual({
      id: TICKET_ID,
      title: "Fix login",
      status: "open",
      priority: "medium",
      type: "bug",
      projectId: PROJECT_ID,
      labels: ["auth"],
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    for (const absent of ["description", "assigneeId", "reporterId", "dueDate"]) expect(Object.keys(ticket)).not.toContain(absent);
  });
});

describe("updateTicket", () => {
  it("sends the API's words and returns the published ones", async () => {
    const calls = fakeApi({ json: TICKET_UPDATED });
    const ticket = await newClient().updateTicket(PROJECT_ID, TICKET_ID, { status: "done", priority: "high", dueDate: "2026-02-01" });
    expect(calls[0].body).toEqual({ status: "DONE", priority: "HIGH", dueDate: "2026-02-01T00:00:00.000Z" });
    expect(ticket).toEqual({
      id: TICKET_ID,
      title: "Fix login",
      status: "done",
      priority: "high",
      type: "bug",
      projectId: PROJECT_ID,
      reporterId: "user_1",
      labels: ["auth"],
      dueDate: "2026-02-01T00:00:00.000Z",
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-04T03:04:05.000Z",
    });
    expect(Object.keys(ticket)).not.toContain("description");
  });

  it.each([
    ["open", "OPEN"],
    ["in_progress", "IN_PROGRESS"],
    ["review", "NEEDS_REVIEW"],
    ["done", "DONE"],
    ["closed", "CANCELED"],
    ["blocked", "BLOCKED"],
  ])("status %s goes out as %s", async (status, sent) => {
    const calls = fakeApi({ json: TICKET_UPDATED });
    await newClient().updateTicket(PROJECT_ID, TICKET_ID, { status: status as TicketStatus });
    expect(calls[0].body).toEqual({ status: sent });
  });

  it("sends the other fields as given and leaves out what is undefined", async () => {
    const calls = fakeApi({ json: TICKET_UPDATED });
    await newClient().updateTicket(PROJECT_ID, TICKET_ID, {
      title: "New", description: "", assigneeId: "user_2", type: "story", status: undefined, labels: undefined, dueDate: undefined,
    });
    expect(calls[0].body).toEqual({ title: "New", description: "", assigneeId: "user_2", type: "STORY" });
  });

  it("dueDate: a null stays null, and a text that is no date makes no request", async () => {
    const calls = fakeApi({ json: TICKET_UPDATED });
    await newClient().updateTicket(PROJECT_ID, TICKET_ID, { dueDate: null as unknown as string });
    expect(calls[0].body).toEqual({ dueDate: null });

    for (const input of [{ dueDate: "next week" }, { dueDate: "", labels: ["auth"] }]) {
      expect(await rejection(newClient().updateTicket(PROJECT_ID, TICKET_ID, input))).toMatchObject({
        code: "INVALID_INPUT",
        message: "dueDate must be a valid date",
      });
    }
    expect(calls).toHaveLength(1);
  });

  it("labels replace the ones the ticket has", async () => {
    const calls = fakeApi({ json: TICKET }, { json: TICKET_UPDATED });
    await newClient().updateTicket(PROJECT_ID, TICKET_ID, { title: "New", labels: ["ui", "web"] });
    expect(calls[1].body).toEqual({ title: "New", addLabels: ["ui", "web"], removeLabels: ["auth"] });
  });

  it("the same labels in another case remove nothing", async () => {
    const calls = fakeApi({ json: TICKET }, { json: TICKET_UPDATED });
    await newClient().updateTicket(PROJECT_ID, TICKET_ID, { labels: [" Auth ", "ui"] });
    expect(calls[1].body).toEqual({ addLabels: [" Auth ", "ui"] });
  });

  it("a ticket without labels gets the wanted ones, and nothing is removed", async () => {
    const calls = fakeApi({ json: { ...TICKET, labels: [] } }, { json: TICKET_UPDATED });
    await newClient().updateTicket(PROJECT_ID, TICKET_ID, { labels: ["ui"] });
    expect(calls[1].body).toEqual({ addLabels: ["ui"] });
  });

  it("when reading the ticket's labels fails, nothing is changed", async () => {
    const calls = fakeApi({ status: 404, json: { error: "Ticket not found" } });
    expect(await rejection(newClient().updateTicket(PROJECT_ID, TICKET_ID, { title: "New", labels: ["ui"] }))).toMatchObject({
      code: "NOT_FOUND",
      message: "Ticket not found",
    });
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("an empty list takes every label off, with no extra request", async () => {
    const calls = fakeApi({ json: TICKET_UPDATED });
    await newClient().updateTicket(PROJECT_ID, TICKET_ID, { labels: [] });
    expect(calls.map((call) => call.body)).toEqual([{ labelIds: [] }]);
  });
});

describe("deleteTicket", () => {
  it("returns nothing", async () => {
    const calls = fakeApi({ json: TICKET_DELETED });
    expect(await newClient().deleteTicket(PROJECT_ID, TICKET_ID)).toBeUndefined();
    expect(calls[0].body).toBeUndefined();
  });

  it("a ticket with history is a CONFLICT, with the API's sentence", async () => {
    fakeApi({ status: 409, json: DELETE_REFUSED });
    expect(await rejection(newClient().deleteTicket(PROJECT_ID, TICKET_ID))).toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      message: "This ticket has linked dependencies or history and can't be deleted. Archive it instead.",
    });
  });
});

describe("an answer that is not what the call expects", () => {
  it.each([
    ["listTickets without pagination", { data: [] }, () => newClient().listTickets(PROJECT_ID)],
    ["listTickets with data that is no list", { ...TICKETS, data: {} }, () => newClient().listTickets(PROJECT_ID)],
    ["getTicket with null", null, () => newClient().getTicket(PROJECT_ID, TICKET_ID)],
  ])("%s is INVALID_RESPONSE", async (_name, json, call) => {
    fakeApi({ json });
    expect(await rejection(call())).toMatchObject({ code: "INVALID_RESPONSE", message: "The API answered without the expected data" });
  });
});
