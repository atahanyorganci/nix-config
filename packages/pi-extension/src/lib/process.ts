import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Run a program without a shell, resolving with its output. */
export const run = promisify(execFile);
