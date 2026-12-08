import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  attestVerifiedRelease,
  checkReleaseCompatibility,
  releaseCompatibility,
  serializeReleaseManifest,
  validateReleaseManifest,
} from "../../src/domain/release.ts";
import type { ReleaseManifest } from "../../src/domain/release.ts";
import { writeReleaseArchives } from "../../src/release/artifacts.ts";
import { createReleaseManifest } from "../../src/release/manifest.ts";
import { verifyRelease, verifyReleaseFile } from "../../src/release/verify.ts";

const source = process.cwd();

function manifest(overrides: Record<string, unknown> = {}): ReleaseManifest {
  return validateReleaseManifest({
    schemaVersion: 1,
    package: "firstmate-opencode2",
    version: "0.1.0",
    tag: "v0.1.0",
    commit: "1".repeat(40),
    tree: "2".repeat(40),
    changelog: [{ commit: "1".repeat(40), subject: "feat: initial release" }],
    artifacts: [
      { name: "b.tar", bytes: 2, sha256: "b".repeat(64) },
      { name: "a.tar", bytes: 1, sha256: "a".repeat(64) },
    ],
    ...overrides,
  });
}

test("release manifests are deterministic and reject malformed or ambiguous metadata", () => {
  const first = serializeReleaseManifest(manifest());
  const second = serializeReleaseManifest(manifest({
    artifacts: [
      { name: "a.tar", bytes: 1, sha256: "a".repeat(64) },
      { name: "b.tar", bytes: 2, sha256: "b".repeat(64) },
    ],
  }));
  assert.equal(first, second, "artifact order does not change the canonical manifest");
  assert.deepEqual(validateReleaseManifest(JSON.parse(first)).artifacts.map(({ name }) => name), ["a.tar", "b.tar"]);

  const invalid: [string, Record<string, unknown>][] = [
    ["schema", { schemaVersion: 2 }],
    ["version", { version: "0.1" }],
    ["tag", { tag: "0.1.0" }],
    ["commit", { commit: "abc" }],
    ["tree", { tree: "abc" }],
    ["empty changelog", { changelog: [] }],
    ["duplicate changelog", { changelog: [
      { commit: "1".repeat(40), subject: "one" },
      { commit: "1".repeat(40), subject: "two" },
    ] }],
    ["traversal", { artifacts: [{ name: "../a.tar", bytes: 1, sha256: "a".repeat(64) }] }],
    ["duplicate artifact", { artifacts: [
      { name: "a.tar", bytes: 1, sha256: "a".repeat(64) },
      { name: "a.tar", bytes: 1, sha256: "a".repeat(64) },
    ] }],
    ["bad digest", { artifacts: [{ name: "a.tar", bytes: 1, sha256: "A".repeat(64) }] }],
    ["bad size", { artifacts: [{ name: "a.tar", bytes: -1, sha256: "a".repeat(64) }] }],
    ["unknown field", { extra: true }],
  ];
  for (const [label, override] of invalid) {
    assert.throws(() => manifest(override), label);
  }
});

test("compatibility refuses unverified, unsupported, and incompatible release transitions", () => {
  const sourceManifest = manifest();
  const targetManifest = manifest({
    version: "0.2.0",
    tag: "v0.2.0",
    commit: "3".repeat(40),
    tree: "4".repeat(40),
  });
  const source = attestVerifiedRelease(sourceManifest);
  const target = attestVerifiedRelease(targetManifest);
  assert.deepEqual(checkReleaseCompatibility({
    source, target, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), {
    policy: "firstmate-oc2-release-compatibility/v1",
    direction: "upgrade",
    from: "0.1.0",
    to: "0.2.0",
    source: { version: "0.1.0", tag: "v0.1.0", commit: "1".repeat(40), tree: "2".repeat(40) },
    target: { version: "0.2.0", tag: "v0.2.0", commit: "3".repeat(40), tree: "4".repeat(40) },
    opencode: "2.4.5",
    node: "24.15.0",
    artifacts: "verified",
  });
  assert.equal(checkReleaseCompatibility({
    source: target, target: source, direction: "rollback", opencode: "v2.5.0+local", node: "v24.15.0",
  }).to, "0.1.0");
  const nextManifest = manifest({
    version: "0.3.0",
    tag: "v0.3.0",
    commit: "5".repeat(40),
    tree: "6".repeat(40),
  });
  const next = attestVerifiedRelease(nextManifest);
  assert.deepEqual(checkReleaseCompatibility({
    source: target, target: next, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), {
    policy: "firstmate-oc2-release-compatibility/v1",
    direction: "upgrade",
    from: "0.2.0",
    to: "0.3.0",
    source: { version: "0.2.0", tag: "v0.2.0", commit: "3".repeat(40), tree: "4".repeat(40) },
    target: { version: "0.3.0", tag: "v0.3.0", commit: "5".repeat(40), tree: "6".repeat(40) },
    opencode: "2.4.5",
    node: "24.15.0",
    artifacts: "verified",
  });
  assert.deepEqual(checkReleaseCompatibility({
    source: next, target, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  }), {
    policy: "firstmate-oc2-release-compatibility/v1",
    direction: "rollback",
    from: "0.3.0",
    to: "0.2.0",
    source: { version: "0.3.0", tag: "v0.3.0", commit: "5".repeat(40), tree: "6".repeat(40) },
    target: { version: "0.2.0", tag: "v0.2.0", commit: "3".repeat(40), tree: "4".repeat(40) },
    opencode: "2.4.5",
    node: "24.15.0",
    artifacts: "verified",
  });
  const patchManifest = manifest({
    version: "0.3.1",
    tag: "v0.3.1",
    commit: "7".repeat(40),
    tree: "8".repeat(40),
  });
  const patch = attestVerifiedRelease(patchManifest);
  assert.deepEqual(checkReleaseCompatibility({
    source: next, target: patch, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), {
    policy: "firstmate-oc2-release-compatibility/v1",
    direction: "upgrade",
    from: "0.3.0",
    to: "0.3.1",
    source: { version: "0.3.0", tag: "v0.3.0", commit: "5".repeat(40), tree: "6".repeat(40) },
    target: { version: "0.3.1", tag: "v0.3.1", commit: "7".repeat(40), tree: "8".repeat(40) },
    opencode: "2.4.5",
    node: "24.15.0",
    artifacts: "verified",
  });
  assert.deepEqual(checkReleaseCompatibility({
    source: patch, target: next, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  }), {
    policy: "firstmate-oc2-release-compatibility/v1",
    direction: "rollback",
    from: "0.3.1",
    to: "0.3.0",
    source: { version: "0.3.1", tag: "v0.3.1", commit: "7".repeat(40), tree: "8".repeat(40) },
    target: { version: "0.3.0", tag: "v0.3.0", commit: "5".repeat(40), tree: "6".repeat(40) },
    opencode: "2.4.5",
    node: "24.15.0",
    artifacts: "verified",
  });
  assert.throws(() => checkReleaseCompatibility({
    source: { manifest: sourceManifest, attestation: "00" }, target,
    direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /unverified/);
  assert.throws(() => checkReleaseCompatibility({
    source: next, target: { manifest: patchManifest, attestation: "00" },
    direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /unverified/);
  assert.throws(() => checkReleaseCompatibility({
    source, target: next, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /refuses upgrade from 0\.1\.0 to 0\.3\.0/);
  assert.throws(() => checkReleaseCompatibility({
    source: next, target: source, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  }), /refuses rollback from 0\.3\.0 to 0\.1\.0/);
  assert.throws(() => checkReleaseCompatibility({
    source: target, target: patch, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /refuses upgrade from 0\.2\.0 to 0\.3\.1/);
  assert.throws(() => checkReleaseCompatibility({
    source: patch, target, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  }), /refuses rollback from 0\.3\.1 to 0\.2\.0/);
  assert.throws(() => checkReleaseCompatibility({
    source, target: source, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /same release/);
  assert.throws(() => checkReleaseCompatibility({
    source: next, target: next, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /same release/);
  assert.throws(() => checkReleaseCompatibility({
    source: patch, target: patch, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /same release/);
  assert.throws(() => checkReleaseCompatibility({
    source, target, direction: "upgrade", opencode: "2.4.4", node: "24.15.0",
  }), /OpenCode 2\.4\.4 is not supported/);
  assert.throws(() => checkReleaseCompatibility({
    source, target, direction: "upgrade", opencode: "3.0.0", node: "24.15.0",
  }), /OpenCode 3\.0\.0 is not supported/);
  assert.throws(() => checkReleaseCompatibility({
    source, target, direction: "upgrade", opencode: "2.4.5", node: "23.11.0",
  }), /Node 23\.11\.0 is not supported/);
  assert.deepEqual(releaseCompatibility.paths, [
    { from: "0.1.0", to: "0.2.0", upgrade: true, rollback: true },
    { from: "0.2.0", to: "0.3.0", upgrade: true, rollback: true },
    { from: "0.3.0", to: "0.3.1", upgrade: true, rollback: true },
  ]);
});

async function version(repo: string, value: string) {
  const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  pkg.version = value;
  await writeFile(join(repo, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  const lock = JSON.parse(await readFile(join(repo, "package-lock.json"), "utf8"));
  lock.version = value;
  lock.packages[""].version = value;
  await writeFile(join(repo, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
}

test("release archives and manifests verify exact tags, trees, changelogs, and artifacts", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "firstmate-release-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(join(repo, ".opencode", "plugins"), { recursive: true });
  await Promise.all([
    cp(join(source, "src"), join(repo, "src"), { recursive: true }),
    cp(join(source, "docs"), join(repo, "docs"), { recursive: true }),
    cp(join(source, ".opencode", "plugins", "firstmate.ts"), join(repo, ".opencode", "plugins", "firstmate.ts")),
    cp(join(source, "README.md"), join(repo, "README.md")),
    cp(join(source, "package.json"), join(repo, "package.json")),
    cp(join(source, "package-lock.json"), join(repo, "package-lock.json")),
  ]);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Release Fixture",
      GIT_AUTHOR_EMAIL: "release@example.invalid",
      GIT_COMMITTER_NAME: "Release Fixture",
      GIT_COMMITTER_EMAIL: "release@example.invalid",
    },
    encoding: "utf8",
  }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Release Fixture");
  git("config", "user.email", "release@example.invalid");
  await version(repo, "0.1.0");
  await writeFile(join(repo, "RELEASE"), "release A\n");
  git("add", "-A");
  git("commit", "-m", "feat: release A");
  git("tag", "v0.1.0");
  await version(repo, "0.2.0");
  await writeFile(join(repo, "RELEASE"), "release B\n");
  git("add", "-A");
  git("commit", "-m", "feat: release B");
  git("tag", "v0.2.0");

  const aDir = join(root, "artifacts-a");
  const bDir = join(root, "artifacts-b");
  const bRepeat = join(root, "artifacts-b-repeat");
  await writeReleaseArchives(repo, "firstmate-opencode2", "0.1.0", "v0.1.0", aDir);
  await writeReleaseArchives(repo, "firstmate-opencode2", "0.2.0", "v0.2.0", bDir);
  await writeReleaseArchives(repo, "firstmate-opencode2", "0.2.0", "v0.2.0", bRepeat);
  const a = await createReleaseManifest({ repo, tag: "v0.1.0", artifactDirectory: aDir });
  const b = await createReleaseManifest({ repo, tag: "v0.2.0", artifactDirectory: bDir });
  const repeated = await createReleaseManifest({ repo, tag: "v0.2.0", artifactDirectory: bRepeat });
  assert.equal(serializeReleaseManifest(b), serializeReleaseManifest(repeated));
  assert.equal(b.changelog.at(-1)?.subject, "feat: release B");
  assert.equal(b.tag, "v0.2.0");
  assert.match(b.commit, /^[0-9a-f]{40}$/);
  assert.match(b.tree, /^[0-9a-f]{40}$/);

  const verifiedA = await verifyRelease({ repo, manifest: a, artifactDirectory: aDir });
  const verifiedB = await verifyRelease({ repo, manifest: b, artifactDirectory: bDir });
  await assert.rejects(verifyRelease({
    repo,
    manifest: { ...b, changelog: [{ commit: b.commit, subject: "tampered" }] },
    artifactDirectory: bDir,
  }), /Changelog does not match/);
  await assert.rejects(verifyRelease({
    repo,
    manifest: { ...b, tree: "0".repeat(40) },
    artifactDirectory: bDir,
  }), /revision does not match/);
  assert.equal(checkReleaseCompatibility({
    source: verifiedA, target: verifiedB, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }).to, "0.2.0");
  const manifestPath = join(root, "release.json");
  await writeFile(manifestPath, serializeReleaseManifest(b));
  await verifyReleaseFile({ repo, manifestPath, artifactDirectory: bDir });
  const tampered = join(root, "tampered");
  await cp(bDir, tampered, { recursive: true });
  await writeFile(join(tampered, b.artifacts[0]!.name), "tampered");
  await assert.rejects(
    verifyReleaseFile({ repo, manifestPath, artifactDirectory: tampered }),
    /wrong size|SHA-256|do not match/,
  );
});