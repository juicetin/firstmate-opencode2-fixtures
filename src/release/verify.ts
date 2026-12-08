import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { attestVerifiedRelease } from "../domain/release.ts";
import type { ReleaseManifest, VerifiedRelease } from "../domain/release.ts";
import { validateReleaseManifest } from "../domain/release.ts";
import { artifactNames, gitText, releaseArchives } from "./artifacts.ts";
import { changelog } from "./manifest.ts";

const maximumManifestBytes = 1024 * 1024;

function sha256(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

async function packageAtTag(repo: string, tag: string) {
  const source = await gitText(repo, ["show", `${tag}:package.json`]);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error(`Release ${tag} has an invalid package.json.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Release ${tag} has invalid package metadata.`);
  }
  return value as { name?: unknown; version?: unknown };
}

async function verifyChangelog(repo: string, manifest: ReleaseManifest) {
  const expected = await changelog(repo, manifest.tag);
  if (JSON.stringify(manifest.changelog) !== JSON.stringify(expected)) {
    throw new Error(`Changelog does not match the commits reachable from ${manifest.tag}.`);
  }
}

async function verifyArtifacts(repo: string, manifest: ReleaseManifest, directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries.map((entry) => entry.name).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (entries.some((entry) => !entry.isFile())) {
    throw new Error("The artifact directory must contain only regular files.");
  }
  const expectedNames = manifest.artifacts.map(({ name }) => name);
  if (names.length !== expectedNames.length || names.some((name, index) => name !== expectedNames[index])) {
    throw new Error(`Artifact directory contents do not match the manifest: ${names.join(", ")}.`);
  }
  const expectedArchives = await releaseArchives(repo, manifest.package, manifest.version, manifest.tag);
  const required = artifactNames(manifest.package, manifest.version);
  for (const name of [required.source, required.runtime]) {
    const expected = expectedArchives.get(name);
    const recorded = manifest.artifacts.find((artifact) => artifact.name === name);
    if (!expected || !recorded || recorded.bytes !== expected.bytes || recorded.sha256 !== expected.sha256) {
      throw new Error(`Manifest artifact ${name} does not match the tagged source.`);
    }
  }
  for (const artifact of manifest.artifacts) {
    const path = join(directory, artifact.name);
    const info = await lstat(path);
    if (!info.isFile() || info.size !== artifact.bytes) {
      throw new Error(`Artifact ${artifact.name} is missing or has the wrong size.`);
    }
    const data = await readFile(path);
    if (sha256(data) !== artifact.sha256) throw new Error(`Artifact ${artifact.name} failed SHA-256 verification.`);
  }
}

export async function verifyRelease(input: {
  repo: string;
  manifest: unknown;
  artifactDirectory: string;
}): Promise<VerifiedRelease> {
  const manifest = validateReleaseManifest(input.manifest);
  const commit = await gitText(input.repo, ["rev-parse", "--verify", `${manifest.tag}^{commit}`]);
  const tree = await gitText(input.repo, ["rev-parse", "--verify", `${manifest.tag}^{tree}`]);
  if (commit !== manifest.commit || tree !== manifest.tree) {
    throw new Error(`Manifest revision does not match tag ${manifest.tag}.`);
  }
  const pkg = await packageAtTag(input.repo, manifest.tag);
  if (pkg.name !== manifest.package || pkg.version !== manifest.version) {
    throw new Error(`Manifest package identity does not match ${manifest.tag}:package.json.`);
  }
  await verifyChangelog(input.repo, manifest);
  await verifyArtifacts(input.repo, manifest, input.artifactDirectory);
  return attestVerifiedRelease(manifest);
}

export async function verifyReleaseFile(input: {
  repo: string;
  manifestPath: string;
  artifactDirectory: string;
}): Promise<VerifiedRelease> {
  const info = await lstat(input.manifestPath);
  if (!info.isFile() || info.size > maximumManifestBytes) {
    throw new Error("The release manifest must be a regular file of at most 1 MiB.");
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(input.manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`The release manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return verifyRelease({ repo: input.repo, manifest, artifactDirectory: input.artifactDirectory });
}