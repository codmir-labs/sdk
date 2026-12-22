/** Each method of the API client asks for an address the API serves, and for nothing else. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CodmirClient } from "../client";
import {
  PROFILE, PROJECT, PROJECT_CREATED, PROJECT_ID, PROJECTS, TEST_CASE, TEST_CASE_SAVED, TEST_CASES, TICKET, TICKET_CREATED,
  TICKET_DELETED, TICKET_ID, TICKET_UPDATED, TICKETS,
} from "./helpers/api-answers";
import { endFakeApi, fakeApi, lines, newClient, rejection, type Answer } from "./helpers/fake-api";
import { NOT_AVAILABLE } from "./helpers/not-available";

afterEach(endFakeApi);

interface Row {
  method: keyof CodmirClient;
  with?: string;
  call: (client: CodmirClient) => Promise<unknown>;
  answers: Answer[];
  asks: string[];
}

const steps = [{ order: 1, action: "A", expectedResult: "a" }];

const ROWS: Row[] = [
  { method: "whoami", call: (c) => c.whoami(), answers: [{ json: PROFILE }], asks: ["GET https://www.codmir.com/api/v1/user/profile"] },
  { method: "listProjects", call: (c) => c.listProjects(), answers: [{ json: PROJECTS }], asks: ["GET https://www.codmir.com/api/v1/projects"] },
  {
    method: "getProject",
    call: (c) => c.getProject(PROJECT_ID),
    answers: [{ json: PROJECT }],
    asks: ["GET https://www.codmir.com/api/v1/projects/cjld2cjxh0000qzrmn831i7rn"],
  },
  {
    method: "createProject",
    call: (c) => c.createProject({ name: "Web", organizationId: "org_1" }),
    answers: [{ json: PROJECT_CREATED }, { json: PROJECT }],
    asks: ["POST https://www.codmir.com/api/v1/projects", "GET https://www.codmir.com/api/v1/projects/cjld2cjxh0000qzrmn831i7rn"],
  },
  {
    method: "listTickets",
    call: (c) => c.listTickets(PROJECT_ID),
    answers: [{ json: TICKETS }],
    asks: ["GET https://www.codmir.com/api/v1/tickets?projectId=cjld2cjxh0000qzrmn831i7rn&page=1"],
  },
  {
    method: "listTickets",
    with: "every option",
    call: (c) => c.listTickets(PROJECT_ID, { page: 2, pageSize: 50, status: "in_progress" }),
    answers: [{ json: TICKETS }],
    asks: ["GET https://www.codmir.com/api/v1/tickets?projectId=cjld2cjxh0000qzrmn831i7rn&page=2&limit=50&status=in_progress"],
  },
  {
    method: "getTicket",
    call: (c) => c.getTicket(PROJECT_ID, TICKET_ID),
    answers: [{ json: TICKET }],
    asks: ["GET https://www.codmir.com/api/v1/ticket/cm1a2b3c4d5e6f7g8h9i0j1k2?projectId=cjld2cjxh0000qzrmn831i7rn"],
  },
  {
    method: "createTicket",
    call: (c) => c.createTicket({ title: "Fix login", projectId: PROJECT_ID }),
    answers: [{ status: 201, json: TICKET_CREATED }],
    asks: ["POST https://www.codmir.com/api/v1/tickets"],
  },
  {
    method: "updateTicket",
    call: (c) => c.updateTicket(PROJECT_ID, TICKET_ID, { status: "done" }),
    answers: [{ json: TICKET_UPDATED }],
    asks: ["PATCH https://www.codmir.com/api/v1/tickets/cm1a2b3c4d5e6f7g8h9i0j1k2"],
  },
  {
    method: "updateTicket",
    with: "labels",
    call: (c) => c.updateTicket(PROJECT_ID, TICKET_ID, { labels: ["auth"] }),
    answers: [{ json: TICKET }, { json: TICKET_UPDATED }],
    asks: [
      "GET https://www.codmir.com/api/v1/ticket/cm1a2b3c4d5e6f7g8h9i0j1k2?projectId=cjld2cjxh0000qzrmn831i7rn",
      "PATCH https://www.codmir.com/api/v1/tickets/cm1a2b3c4d5e6f7g8h9i0j1k2",
    ],
  },
  {
    method: "deleteTicket",
    call: (c) => c.deleteTicket(PROJECT_ID, TICKET_ID),
    answers: [{ json: TICKET_DELETED }],
    asks: ["DELETE https://www.codmir.com/api/v1/tickets/cm1a2b3c4d5e6f7g8h9i0j1k2"],
  },
  {
    method: "listTestCases",
    call: (c) => c.listTestCases(PROJECT_ID),
    answers: [{ json: TEST_CASES }],
    asks: ["GET https://www.codmir.com/api/v1/project/cjld2cjxh0000qzrmn831i7rn/test-cases?limit=500&offset=0"],
  },
  {
    method: "getTestCase",
    call: (c) => c.getTestCase(PROJECT_ID, "TC-7"),
    answers: [{ json: TEST_CASE }],
    asks: ["GET https://www.codmir.com/api/v1/project/cjld2cjxh0000qzrmn831i7rn/test-cases/7"],
  },
  {
    method: "createTestCase",
    call: (c) => c.createTestCase({ projectId: PROJECT_ID, suiteId: "suite_1", title: "Login works", steps }),
    answers: [{ json: TEST_CASE_SAVED }],
    asks: ["POST https://www.codmir.com/api/v1/project/cjld2cjxh0000qzrmn831i7rn/test-cases"],
  },
  {
    method: "updateTestCase",
    call: (c) => c.updateTestCase(PROJECT_ID, "TC-7", { title: "Login works" }),
    answers: [{ json: TEST_CASE_SAVED }, { json: TEST_CASE }],
    asks: [
      "PATCH https://www.codmir.com/api/v1/project/cjld2cjxh0000qzrmn831i7rn/test-cases/7",
      "GET https://www.codmir.com/api/v1/project/cjld2cjxh0000qzrmn831i7rn/test-cases/7",
    ],
  },
];

/** The helpers of the class. TypeScript's `private` is gone at run time, so they are named here. */
const PRIVATE = ["request", "get", "post", "patch", "delete", "labelChange", "testCaseBody"];

describe("each call asks for this method and address", () => {
  it.each(ROWS.map((row) => [row.with ? `${row.method} with ${row.with}` : row.method, row] as const))("%s", async (_name, row) => {
    const calls = fakeApi(...row.answers);
    await row.call(newClient());
    expect(lines(calls)).toEqual(row.asks);
  });
});

describe("the route list", () => {
  it("every address is in the route list, and every route of the list is used", async () => {
    const file = fileURLToPath(new URL("./__fixtures__/api-routes.json", import.meta.url));
    const { routes } = JSON.parse(readFileSync(file, "utf8")) as { routes: { method: string; path: string }[] };
    const list = routes.map(({ method, path }) => ({
      name: `${method} ${path}`,
      method,
      pattern: new RegExp(`^${path.replace(/\{[^{}]+\}/g, "[^/]+")}$`),
    }));

    const used = new Set<string>();
    const notListed: string[] = [];
    for (const row of ROWS) {
      const calls = fakeApi(...row.answers);
      await row.call(newClient());
      for (const { method, url } of calls) {
        const { pathname } = new URL(url);
        const route = list.find((r) => r.method === method && r.pattern.test(pathname));
        if (route) used.add(route.name);
        else notListed.push(`${method} ${pathname}`);
      }
    }
    expect(notListed, "addresses the route list does not have").toEqual([]);
    expect([...used].sort()).toEqual(list.map((r) => r.name).sort());
  });

  it("every method of the client is in the table or in the not-available list", () => {
    const methods = Object.getOwnPropertyNames(CodmirClient.prototype).filter((name) => name !== "constructor" && !PRIVATE.includes(name));
    const covered = new Set<string>([...ROWS.map((row) => row.method), ...NOT_AVAILABLE.map((row) => row.method)]);
    expect(methods.sort()).toEqual([...covered].sort());
    expect(NOT_AVAILABLE).toHaveLength(17);
  });
});

describe("base address", () => {
  it.each([
    [undefined, "https://www.codmir.com/api"],
    ["https://www.codmir.com/api/", "https://www.codmir.com/api"],
    ["https://www.codmir.com/api/v1", "https://www.codmir.com/api"],
    ["https://www.codmir.com/api/v1/", "https://www.codmir.com/api"],
    ["https://codmir.com/api", "https://www.codmir.com/api"],
    ["http://codmir.com/api", "https://www.codmir.com/api"],
    ["https://codmir.com/api/v1", "https://www.codmir.com/api"],
    ["http://localhost:4000/api/v1", "http://localhost:4000/api"],
    ["https://CODMIR.COM/api", "https://www.codmir.com/api"],
    // Only the bare host is moved: any other address is used as it was given, so the key goes nowhere else.
    ["https://codmir.com.example.com/api", "https://codmir.com.example.com/api"],
    ["https://codmir.com:8443/api", "https://codmir.com:8443/api"],
    ["https://codmir.com@example.com/api", "https://codmir.com@example.com/api"],
  ])("%s", async (baseUrl, used) => {
    const calls = fakeApi({ json: PROJECTS });
    await newClient({ baseUrl }).listProjects();
    expect(lines(calls)).toEqual([`GET ${used}/v1/projects`]);
  });
});

describe("what goes out with a request", () => {
  it("the key goes out as a Bearer header", async () => {
    const calls = fakeApi({ json: PROJECTS });
    await newClient({ apiKey: "secret" }).listProjects();
    expect(calls[0].headers.Authorization).toBe("Bearer secret");
    expect(calls[0].body).toBeUndefined();
  });

  it("an id is encoded; an empty id, . and .. make no request", async () => {
    const calls = fakeApi({ json: PROJECT });
    const client = newClient();
    await client.getProject("a/b");
    expect(lines(calls)).toEqual(["GET https://www.codmir.com/api/v1/projects/a%2Fb"]);

    const refused: [string, (id: string) => Promise<unknown>][] = [
      ["projectId", (id) => client.getProject(id)],
      ["projectId", (id) => client.listTickets(id)],
      ["projectId", (id) => client.getTicket(id, TICKET_ID)],
      ["ticketId", (id) => client.getTicket(PROJECT_ID, id)],
      ["projectId", (id) => client.createTicket({ title: "x", projectId: id })],
      ["projectId", (id) => client.updateTicket(id, TICKET_ID, { title: "x" })],
      ["ticketId", (id) => client.updateTicket(PROJECT_ID, id, { title: "x" })],
      ["projectId", (id) => client.deleteTicket(id, TICKET_ID)],
      ["ticketId", (id) => client.deleteTicket(PROJECT_ID, id)],
      ["projectId", (id) => client.listTestCases(id)],
      ["projectId", (id) => client.getTestCase(id, "TC-7")],
      ["projectId", (id) => client.createTestCase({ projectId: id, suiteId: "s", title: "x", steps })],
      ["projectId", (id) => client.updateTestCase(id, "TC-7", { title: "x" })],
    ];
    for (const [name, call] of refused) {
      for (const id of ["", ".", "..", undefined as unknown as string]) {
        expect(await rejection(call(id))).toMatchObject({ name: "CodmirApiError", code: "INVALID_INPUT", message: `${name} is required` });
      }
    }
    expect(calls).toHaveLength(1);
  });
});
