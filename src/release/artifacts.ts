import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const runtimePaths = [".opencode", "src", "docs", "README.md", "package.json", "package-lock.json"] as const;

export interface ArtifactBytes {
  name: string;
  bytes: number;
  sha256: string;
  data: Buffer;
}

function git(repo: string, args: readonly string[], binary = false): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repo, ...args], {
      encoding: binary ? "buffer" : "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : stderr;
        reject(new Error(`git ${args.join(" ")} failed: ${detail.trim() || error.message}`));
        return;
      }
      resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
    });
  });
}

export async function gitText(repo: string, args: readonly string[]) {
  return (await git(repo, args)).toString("utf8").trimEnd();
}

export function artifactNames(name: string, version: string) {
  return {
    source: `${name}-${version}-source.tar`,
    runtime: `${name}-${version}-runtime.tar`,
  };
}

function digest(name: string, data: Buffer): ArtifactBytes {
  return {
    name,
    bytes: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    data,
  };
}

export async function releaseArchives(repo: string, name: string, version: string, tag: string) {
  const names = artifactNames(name, version);
  const prefix = `${name}-${version}`;
  const [source, runtime] = await Promise.all([
    git(repo, ["archive", "--format=tar", `--prefix=${prefix}/`, tag], true),
    git(repo, ["archive", "--format=tar", `--prefix=${prefix}/`, tag, "--", ...runtimePaths], true),
  ]);
  return new Map<string, ArtifactBytes>([
    [names.source, digest(names.source, source)],
    [names.runtime, digest(names.runtime, runtime)],
  ]);
}

export async function writeReleaseArchives(
  repo: string,
  name: string,
  version: string,
  tag: string,
  directory: string,
) {
  const archives = await releaseArchives(repo, name, version, tag);
  await mkdir(directory, { recursive: true });
  for (const artifact of archives.values()) {
    await writeFile(join(directory, artifact.name), artifact.data, { flag: "wx" });
  }
  return [...archives.values()].map(({ name: artifact, bytes, sha256 }) => ({ name: artifact, bytes, sha256 }));
}