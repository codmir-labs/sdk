#!/usr/bin/env node
import { main } from "./cli-main";

// A closed pipe (`codmir-sourcemaps … | head`) ends quietly.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

main(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, env: process.env }).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // Only the error's code, never its message: nothing from a failed request or its headers reaches the screen.
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    process.stderr.write(`codmir-sourcemaps: failed${typeof code === "string" ? ` (${code.replace(/[^\w.-]/g, "")})` : ""}\n`);
    process.exitCode = 2;
  },
);
