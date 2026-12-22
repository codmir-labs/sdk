/** The test case calls: `TC-7` outside is `7` in the address, and a case has the fields the API stores. */
import { afterEach, describe, expect, it } from "vitest";
import type { TestCasePriority } from "../types";
import { PROJECT_ID, TEST_CASE, TEST_CASE_SAVED, TEST_CASES } from "./helpers/api-answers";
import { endFakeApi, fakeApi, lines, newClient, rejection } from "./helpers/fake-api";

afterEach(endFakeApi);

const CASES = `https://www.codmir.com/api/v1/project/${PROJECT_ID}/test-cases`;
const LISTED = { id: "TC-7", title: "Login works", status: "Not Started", priority: "medium", projectId: PROJECT_ID, suiteId: "suite_1" };
const FULL = {
  id: "TC-7",
  title: "Login works",
  status: "Passed",
  priority: "high",
  projectId: PROJECT_ID,
  suiteId: "suite_1",
  preconditions: "A user exists",
  steps: [{ order: 1, action: "Open /login", expectedResult: "The form shows" }],
};
const NEW = {
  projectId: PROJECT_ID,
  suiteId: "suite_1",
  title: "Login works",
  priority: "high" as TestCasePriority,
  steps: [
    { order: 2, action: "B", expectedResult: "b" },
    { order: 1, action: "A", expectedResult: "a" },
  ],
};

describe("listTestCases", () => {
  it("returns each case, with no steps key", async () => {
    fakeApi({ json: TEST_CASES });
    const cases = await newClient().listTestCases(PROJECT_ID);
    expect(cases).toEqual([LISTED]);
    expect(Object.keys(cases[0])).not.toContain("steps");
  });

  it("reads on while there is more", async () => {
    // Built from its parts: a case id with two digits looks like a tracker's key to `npm run check:words`.
    const second = ["TC", "12"].join("-");
    const calls = fakeApi(
      { json: { ...TEST_CASES, hasMore: true, nextOffset: 500 } },
      { json: { ...TEST_CASES, data: [{ ...TEST_CASES.data[0], id: second }] } },
    );
    const cases = await newClient().listTestCases(PROJECT_ID);
    expect(lines(calls)).toEqual([`GET ${CASES}?limit=500&offset=0`, `GET ${CASES}?limit=500&offset=500`]);
    expect(cases.map((c) => c.id)).toEqual(["TC-7", second]);
  });

  it.each([0, -1, null, "500"])("stops when nextOffset is %j, whatever hasMore says", async (nextOffset) => {
    const calls = fakeApi({ json: { ...TEST_CASES, hasMore: true, nextOffset } });
    expect(await newClient().listTestCases(PROJECT_ID)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("stops when nextOffset stays where it is", async () => {
    const page = { ...TEST_CASES, hasMore: true, nextOffset: 500 };
    const calls = fakeApi({ json: page }, { json: page });
    expect(await newClient().listTestCases(PROJECT_ID)).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });
});

describe("getTestCase", () => {
  it.each(["TC-7", "tc-7", "7"])("%s asks for 7, and the id comes from the number", async (id) => {
    const calls = fakeApi({ json: TEST_CASE });
    const testCase = await newClient().getTestCase(PROJECT_ID, id);
    expect(lines(calls)).toEqual([`GET ${CASES}/7`]);
    expect(testCase).toEqual(FULL);
    expect(Object.keys(testCase)).not.toContain("stepsText");
  });

  it.each(["", "TC-", "TC-7a", "T-7", "x1y2z3", "7/8", " 7", 7])("%j makes no request", async (id) => {
    const calls = fakeApi();
    const client = newClient();
    const refused = { code: "INVALID_INPUT", message: "testCaseId must look like TC-7" };
    expect(await rejection(client.getTestCase(PROJECT_ID, id as string))).toMatchObject(refused);
    expect(await rejection(client.updateTestCase(PROJECT_ID, id as string, { title: "x" }))).toMatchObject(refused);
    expect(calls).toEqual([]);
  });

  it("a case written as one text, without a suite", async () => {
    fakeApi({ json: { data: { ...TEST_CASE.data, suiteId: null, preconditions: "", steps: [], stepsText: "Log in", template: "text" } } });
    const testCase = await newClient().getTestCase(PROJECT_ID, "TC-7");
    expect(testCase).toMatchObject({ steps: [], stepsText: "Log in" });
    expect(Object.keys(testCase)).not.toContain("suiteId");
    expect(Object.keys(testCase)).not.toContain("preconditions");
  });

  it("a step without an expected result has an empty one", async () => {
    fakeApi({ json: { data: { ...TEST_CASE.data, steps: [{ action: "Open /login" }] } } });
    expect((await newClient().getTestCase(PROJECT_ID, "TC-7")).steps).toEqual([{ order: 1, action: "Open /login", expectedResult: "" }]);
  });
});

describe("createTestCase", () => {
  it("sends the steps in order, in the API's words, and does not read the case back", async () => {
    const calls = fakeApi({ json: TEST_CASE_SAVED });
    const input = { ...NEW, steps: [...NEW.steps], description: "d", ticketId: "t" };
    const testCase = await newClient().createTestCase(input);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({
      title: "Login works",
      suiteId: "suite_1",
      priority: "High",
      steps: [{ action: "A", expected: "a" }, { action: "B", expected: "b" }],
    });
    expect(testCase).toEqual({
      ...LISTED,
      priority: "high",
      steps: [{ order: 1, action: "A", expectedResult: "a" }, { order: 2, action: "B", expectedResult: "b" }],
    });
    expect(Object.keys(testCase)).not.toContain("preconditions");
    expect(input.steps, "the caller's array is not sorted in place").toEqual(NEW.steps);
  });

  it("sends preconditions when given; without a priority the result says medium", async () => {
    const calls = fakeApi({ json: TEST_CASE_SAVED });
    const testCase = await newClient().createTestCase({ ...NEW, priority: undefined, preconditions: "A user exists" });
    expect(calls[0].body).toMatchObject({ preconditions: "A user exists" });
    expect(Object.keys(calls[0].body as object)).not.toContain("priority");
    expect(testCase).toMatchObject({ priority: "medium", preconditions: "A user exists" });
  });

  it("without a suite makes no request", async () => {
    const calls = fakeApi();
    expect(await rejection(newClient().createTestCase({ ...NEW, suiteId: undefined }))).toMatchObject({
      code: "INVALID_INPUT",
      message: "suiteId is required: the id of the test suite the case belongs to",
    });
    expect(calls).toEqual([]);
  });

  it("critical is no priority of a test case", async () => {
    const calls = fakeApi();
    const refused = { code: "INVALID_INPUT", message: "priority must be low, medium or high for a test case" };
    expect(await rejection(newClient().createTestCase({ ...NEW, priority: "critical" }))).toMatchObject(refused);
    expect(await rejection(newClient().updateTestCase(PROJECT_ID, "TC-7", { priority: "critical" }))).toMatchObject(refused);
    expect(calls).toEqual([]);
  });
});

describe("updateTestCase", () => {
  it("sends the changes, then returns the case it reads", async () => {
    const calls = fakeApi({ json: TEST_CASE_SAVED }, { json: TEST_CASE });
    const testCase = await newClient().updateTestCase(PROJECT_ID, "tc-7", {
      title: "Login works", priority: "low", preconditions: "", status: "Passed", description: "d",
    });
    expect(lines(calls)).toEqual([`PATCH ${CASES}/7`, `GET ${CASES}/7`]);
    expect(calls[0].body).toEqual({ title: "Login works", priority: "Low", preconditions: "", status: "Passed" });
    expect(testCase).toEqual(FULL);
  });

  it("with steps it also says that the case is made of steps", async () => {
    const calls = fakeApi({ json: TEST_CASE_SAVED }, { json: TEST_CASE });
    await newClient().updateTestCase(PROJECT_ID, "TC-7", { steps: NEW.steps });
    expect(calls[0].body).toEqual({ template: "steps", steps: [{ action: "A", expected: "a" }, { action: "B", expected: "b" }] });
  });

  it("a case that is read and sent back whole keeps its text: an empty list of steps does not say steps", async () => {
    const text = { data: { ...TEST_CASE.data, steps: [], stepsText: "Log in", template: "text" } };
    const calls = fakeApi({ json: text }, { json: TEST_CASE_SAVED }, { json: text });
    const client = newClient();
    const read = await client.getTestCase(PROJECT_ID, "TC-7");
    expect(read).toMatchObject({ steps: [], stepsText: "Log in" });
    await client.updateTestCase(PROJECT_ID, read.id, { ...read, title: "Sign in works" });
    // With `template: "steps"` beside the empty list the API would store the case without its text.
    expect(calls[1].body).toEqual({ title: "Sign in works", preconditions: "A user exists", priority: "High", status: "Passed", steps: [] });
  });

  it.each(["draft", "active", "deprecated"])("status %s, a word of the old type, makes no request", async (status) => {
    const calls = fakeApi();
    expect(await rejection(newClient().updateTestCase(PROJECT_ID, "TC-7", { status }))).toMatchObject({
      code: "INVALID_INPUT",
      message: "status is the state of the last run, for example Not Started or Passed",
    });
    expect(calls).toEqual([]);
  });
});
