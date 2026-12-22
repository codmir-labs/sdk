/** The account and project calls: what goes out, and what comes back from the API's answers. */
import { afterEach, describe, expect, it } from "vitest";
import type { CreateProjectInput } from "../types";
import { PROFILE, PROJECT, PROJECT_CREATED, PROJECT_ID, PROJECTS } from "./helpers/api-answers";
import { endFakeApi, fakeApi, newClient, rejection } from "./helpers/fake-api";

afterEach(endFakeApi);

const WEB = {
  id: PROJECT_ID,
  name: "Web",
  key: "web",
  slug: "web",
  accountId: "org_1",
  organizationId: "org_1",
  createdAt: "2026-01-02T03:04:05.000Z",
  updatedAt: "2026-01-03T03:04:05.000Z",
};

describe("whoami", () => {
  it("returns the five fields of the type, and no plan or role", async () => {
    fakeApi({ json: PROFILE });
    const user = await newClient().whoami();
    expect(user).toEqual({
      id: "user_1",
      email: "ada@example.com",
      name: "Ada",
      avatar: "https://example.com/ada.png",
      createdAt: "2026-01-02T03:04:05.000Z",
    });
    expect(Object.keys(user).sort()).toEqual(["avatar", "createdAt", "email", "id", "name"]);
  });

  it("leaves name and avatar out when the account has none", async () => {
    fakeApi({ json: { ...PROFILE, data: { ...PROFILE.data, name: null, image: null } } });
    expect(Object.keys(await newClient().whoami()).sort()).toEqual(["createdAt", "email", "id"]);
  });
});

describe("listProjects and getProject", () => {
  it("add slug and organizationId, and keep key and accountId", async () => {
    fakeApi({ json: PROJECTS }, { json: PROJECT });
    const [listed] = await newClient().listProjects();
    const project = await newClient().getProject(PROJECT_ID);
    expect(listed).toEqual(WEB);
    expect(project).toEqual(WEB);
    expect(Object.keys(project)).not.toContain("description");
  });

  it("leave slug out when the project has no key, and return a description", async () => {
    fakeApi({ json: { ...PROJECT, data: { ...PROJECT.data, key: null, description: "The site" } } });
    const project = await newClient().getProject(PROJECT_ID);
    expect(Object.keys(project)).not.toContain("slug");
    expect(project.description).toBe("The site");
  });
});

describe("createProject", () => {
  it("sends the organization as accountId and no slug, and returns the project it reads back", async () => {
    const calls = fakeApi({ json: PROJECT_CREATED }, { json: PROJECT });
    const project = await newClient().createProject({ name: "Web", organizationId: "org_1", slug: "x" });
    expect(calls[0].body).toEqual({ name: "Web", accountId: "org_1" });
    expect(calls[1].body).toBeUndefined();
    expect(project).toEqual(WEB);
  });

  it("takes accountId from code that follows the old docs", async () => {
    const calls = fakeApi({ json: PROJECT_CREATED }, { json: PROJECT });
    await newClient().createProject({ name: "Web", accountId: "org_1" } as unknown as CreateProjectInput);
    expect(calls[0].body).toEqual({ name: "Web", accountId: "org_1" });
  });

  it("without an organization makes no request", async () => {
    const calls = fakeApi();
    const error = await rejection(newClient().createProject({ name: "Web" } as CreateProjectInput));
    expect(error).toMatchObject({ code: "INVALID_INPUT", message: "organizationId is required" });
    expect(calls).toEqual([]);
  });

  it("says that the project exists when reading it back fails", async () => {
    fakeApi(
      { json: PROJECT_CREATED },
      { status: 503, json: { error: { code: "SERVICE_UNAVAILABLE", message: "The database is unavailable, try again", requestId: "req_1" } } },
    );
    expect(await rejection(newClient().createProject({ name: "Web", organizationId: "org_1" }))).toMatchObject({
      name: "CodmirApiError",
      code: "SERVICE_UNAVAILABLE",
      statusCode: 503,
      message: `Project ${PROJECT_ID} was created, but reading it back failed: The database is unavailable, try again`,
      details: { requestId: "req_1", projectId: PROJECT_ID },
    });
  });

  it("a refused creation is the API's own error, and nothing is read back", async () => {
    fakeApi({ status: 403, json: { error: "insufficient_scope" } });
    expect(await rejection(newClient().createProject({ name: "Web", organizationId: "org_1" }))).toMatchObject({
      code: "insufficient_scope",
      message: "This API key may only read. Use a key with write access.",
    });
  });
});
