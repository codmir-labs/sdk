import { afterAll, beforeEach } from "vitest";
import { useWindowStorage } from "./src/__tests__/jsdom-storage";

// The release and environment defaults read the host (see src/overseer/detect.ts). A CI runner sets some of them
// (GitHub Actions sets GITHUB_SHA), so clear them before each test file: a test sees one only when it stubs it.
// NODE_ENV stays as vitest sets it.
const HOST_VARS = [
  "CODMIR_RELEASE",
  "VERCEL_GIT_COMMIT_SHA",
  "RAILWAY_GIT_COMMIT_SHA",
  "RENDER_GIT_COMMIT",
  "SOURCE_VERSION",
  "CF_PAGES_COMMIT_SHA",
  "COMMIT_REF",
  "GITHUB_SHA",
  "CODMIR_ENVIRONMENT",
  "VERCEL_ENV",
  "NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA",
  "NEXT_PUBLIC_VERCEL_ENV",
  // The source map command reads these (src/sourcemaps): a developer shell that has them set must not reach a test.
  "CODMIR_AUTH_TOKEN",
  "CODMIR_PROJECT_ID",
  "CODMIR_API_URL",
];

for (const name of HOST_VARS) delete process.env[name];

// Node 25 and later have their own `localStorage` and `sessionStorage` on the global, which answer `undefined` without
// `--localstorage-file` and hide jsdom's (see src/__tests__/jsdom-storage.ts). In a jsdom file, put jsdom's back.
const jsdomWindow = (globalThis as { jsdom?: { window: object } }).jsdom?.window;
if (jsdomWindow) {
  const restore = useWindowStorage(globalThis, jsdomWindow);
  afterAll(restore);
}

// The replay session lives in `sessionStorage`, which a jsdom file keeps from one test to the next: each test starts as
// a new tab, and a test that wants a stored session writes it.
beforeEach(() => {
  if (typeof window !== "undefined") window.sessionStorage.clear();
});
