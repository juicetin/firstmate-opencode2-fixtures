import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectLocalService } from "../../src/adapters/opencode2/service.ts";

const source = fileURLToPath(new URL("../..", import.meta.url));

export async function copyPlugin(root: string) {
  const plugin = join(root, "firstmate-plugin");
  await mkdir(join(plugin, ".opencode", "plugins"), { recursive: true });
  await Promise.all([
    cp(join(source, "src"), join(plugin, "src"), { recursive: true }),
    cp(join(source, "package.json"), join(plugin, "package.json")),
    cp(join(source, ".opencode", "plugins", "firstmate.ts"), join(plugin, ".opencode", "plugins", "firstmate.ts")),
    symlink(join(source, "node_modules"), join(plugin, "node_modules"), "dir"),
  ]);
  return plugin;
}

export async function fixture() {
  const root = await mkdtemp(join(process.env.FIRSTMATE_TEST_TMP ?? tmpdir(), "firstmate-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Firstmate Fixture",
    GIT_AUTHOR_EMAIL: "firstmate@example.invalid",
    GIT_COMMITTER_NAME: "Firstmate Fixture",
    GIT_COMMITTER_EMAIL: "firstmate@example.invalid",
    QUOTA_AXI_SNAPSHOT: "",
  };
  const gitAt = (directory: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: directory, env, encoding: "utf8" }).trim();
  const git = (...args: string[]) => gitAt(repo, ...args);
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "Fixture base");
  const quotaSnapshot = join(root, "quota-snapshot.json");
  await cp(join(source, "tests", "fixtures", "quota", "healthy.json"), quotaSnapshot);
  env.QUOTA_AXI_SNAPSHOT = quotaSnapshot;

  async function start(extraEnv?: Record<string, string>, directory = repo) {
    const location = relative(await realpath(root), await realpath(directory));
    if (!location || location === ".." || location.startsWith(`..${sep}`)) throw new Error("Fixture location is outside its private root.");
    const port = await new Promise<number>((resolve, reject) => {
      const socket = createServer();
      socket.once("error", reject);
      socket.listen(0, "127.0.0.1", () => {
        const address = socket.address();
        if (!address || typeof address === "string") throw new Error("Missing TCP address");
        socket.close((error) => error ? reject(error) : resolve(address.port));
      });
    });
    if (port === 4096) throw new Error("The integration server cannot use the default OpenCode port.");
    const baseURL = `http://127.0.0.1:${port}`;
    const password = randomBytes(32).toString("base64url");
    const binary = process.env.FIRSTMATE_TEST_OPENCODE ?? "opencode";
    const version = execFileSync(binary, ["--version"], { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (version.trim() !== "opencode v2.4.5") throw new Error(`Expected OpenCode v2.4.5, got ${version}`);
    const args = ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(port), "--log-level", "debug"];
    const server = spawn(binary, args, {
      cwd: directory,
      env: { ...extraEnv, ...env, OPENCODE_SERVER_PASSWORD: password },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    server.stdout.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
    server.stderr.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
    const exited = new Promise<void>((resolve) => server.once("close", () => resolve()));
    const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
      server.kill(signal);
      await exited;
    };
    try {
      if (!server.pid) throw new Error("No private server process started.");
      const owner = { pid: server.pid, version: "2.4.5", url: baseURL };
      const registration = join(env.XDG_STATE_HOME, "opencode", "service.json");
      const client = await eventually(() => connectLocalService(owner, registration), 15_000);
      return {
        client, baseURL, stop, owner, registration,
        logs: async () => {
          const directories = [env.XDG_DATA_HOME, env.XDG_STATE_HOME].map((home) => join(home, "opencode", "log"));
          const log = await Promise.all(directories.map(async (directory) => {
            const names = await readdir(directory).catch(() => []);
            return Promise.all(names.sort().slice(-3).map((name) =>
              readFile(join(directory, name), "utf8").catch(() => "")));
          }));
          return [logs, ...log.flat()].join("\n").replaceAll(password, "[redacted]");
        },
      };
    } catch (error) {
      await stop();
      throw new Error(`Isolated server did not start:\n${logs.replaceAll(password, "[redacted]")}`, { cause: error });
    }
  }
  return { root, repo, env, git, gitAt, start, dispose: () => rm(root, { recursive: true, force: true }) };
}

export async function eventually<T>(check: () => Promise<T>, timeout = 8_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await setTimeout(50);
    }
  }
}
