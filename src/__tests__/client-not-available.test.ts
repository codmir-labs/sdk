/** A method that does not work through this client says so at once: a rejected promise, and nothing is sent. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodmirApiError } from "../api-error";
import { newClient, rejection } from "./helpers/fake-api";
import { NOT_AVAILABLE } from "./helpers/not-available";

const source = readFileSync(fileURLToPath(new URL("../client.ts", import.meta.url)), "utf8");

afterEach(() => vi.unstubAllGlobals());

describe.each(NOT_AVAILABLE.map((row) => [row.method, row] as const))("%s", (method, { why, call }) => {
  it("rejects with NOT_AVAILABLE and sends nothing", async () => {
    const fetch = vi.fn();
    const EventSource = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("EventSource", EventSource);

    // Called outside of `rejection`: a method that throws instead of rejecting fails here.
    const promise = call(newClient());
    const error = await rejection(promise);
    expect(fetch).not.toHaveBeenCalled();
    expect(EventSource).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(CodmirApiError);
    expect(error).toMatchObject({ code: "NOT_AVAILABLE", message: `${method} is not available: ${why}` });
    expect((error as CodmirApiError).statusCode).toBeUndefined();
  });

  it("is @deprecated, with the same sentence, in the comment right above it", () => {
    const above = source.slice(0, source.indexOf(`  async ${method}(`)).trimEnd();
    const comment = above.slice(above.lastIndexOf("/**"));
    expect(comment).toBe(`/** @deprecated \`${method}\` is not available: ${why} */`);
  });
});
