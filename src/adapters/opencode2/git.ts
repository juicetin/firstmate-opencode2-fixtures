import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export async function command(directory: string, program: string, args: string[], timeout = 20_000): Promise<string> {
  // Go and some Node CLIs trust PWD over the actual working directory.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", PWD: directory };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_NAMESPACE"] as const) {
    delete env[key];
  }
  const { stdout } = await execute(program, args, { cwd: directory, env, timeout, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

export function git(directory: string, ...args: string[]) {
  return command(directory, "git", args);
}

export function exitCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export async function gitBoolean(directory: string, ...args: string[]) {
  try {
    await git(directory, ...args);
    return true;
  } catch (error) {
    if (exitCode(error) === 1) return false;
    throw error;
  }
}
