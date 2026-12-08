import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { compareVersions } from "../domain/release.ts";
import type { ChangelogEntry, ReleaseArtifact } from "../domain/release.ts";
import { validateReleaseManifest } from "../domain/release.ts";
import { artifactNames, gitText } from "./artifacts.ts";

export async function packageIdentity(repo: string, tag: string) {
  const pkg = JSON.parse(await gitText(repo, ["show", `${tag}:package.json`])) as { name?: unknown; version?: unknown };
  if (typeof pkg.name !== "string" || typeof pkg.version !== "string") {
    throw new Error(`Release ${tag} lacks package name/version.`);
  }
  return { name: pkg.name, version: pkg.version };
}

export async function previousTag(repo: string, tag: string) {
  const tags = (await gitText(repo, ["tag", "--list", "v*", "--sort=-v:refname"])).split("\n").filter(Boolean);
  return tags.find((candidate) => {
    try {
      return compareVersions(candidate.slice(1), tag.slice(1)) < 0;
    } catch {
      return false;
    }
  });
}

export async function changelog(repo: string, tag: string): Promise<ChangelogEntry[]> {
  const base = await previousTag(repo, tag);
  const range = base ? `${base}..${tag}` : tag;
  const output = await gitText(repo, ["log", "--reverse", "--format=%H%x09%s", range]);
  const entries = output.split("\n").filter(Boolean).map((line) => {
    const separator = line.indexOf("\t");
    if (separator < 1) throw new Error(`Cannot read changelog entry: ${line}`);
    return { commit: line.slice(0, separator), subject: line.slice(separator + 1) };
  });
  if (!entries.length) throw new Error(`No changelog entries found for ${range}.`);
  return entries;
}

export async function artifactsFromDirectory(directory: string): Promise<ReleaseArtifact[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  if (!entries.length || entries.some((entry) => !entry.isFile())) {
    throw new Error("The artifact directory must contain only regular files and cannot be empty.");
  }
  const artifacts: ReleaseArtifact[] = [];
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const data = await readFile(join(directory, entry.name));
    artifacts.push({
      name: entry.name,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
  }
  return artifacts;
}

export async function createReleaseManifest(input: {
  repo: string;
  tag: string;
  artifactDirectory: string;
}) {
  const { name, version } = await packageIdentity(input.repo, input.tag);
  const artifacts = await artifactsFromDirectory(input.artifactDirectory);
  const required = artifactNames(name, version);
  if (!artifacts.some(({ name: artifact }) => artifact === required.source) ||
    !artifacts.some(({ name: artifact }) => artifact === required.runtime)) {
    throw new Error(`The artifact directory must contain ${required.source} and ${required.runtime}.`);
  }
  return validateReleaseManifest({
    schemaVersion: 1,
    package: name,
    version,
    tag: input.tag,
    commit: await gitText(input.repo, ["rev-parse", "--verify", `${input.tag}^{commit}`]),
    tree: await gitText(input.repo, ["rev-parse", "--verify", `${input.tag}^{tree}`]),
    changelog: await changelog(input.repo, input.tag),
    artifacts,
  });
}