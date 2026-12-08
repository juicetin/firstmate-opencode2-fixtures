import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkReleaseCompatibility } from "../../src/domain/release.ts";
import type { ReleaseManifest } from "../../src/domain/release.ts";
import { writeReleaseArchives } from "../../src/release/artifacts.ts";
import { createReleaseManifest } from "../../src/release/manifest.ts";
import { verifyRelease } from "../../src/release/verify.ts";

const source = process.cwd();

async function setVersion(repo: string, version: string) {
  const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  pkg.version = version;
  await writeFile(join(repo, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  const lock = JSON.parse(await readFile(join(repo, "package-lock.json"), "utf8"));
  lock.version = version;
  lock.packages[""].version = version;
  await writeFile(join(repo, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
}

test("release compatibility allows the 0.3.1 patch pair in both directions and refuses unlisted, same-version, and unverified releases", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "firstmate-release-compatibility-"));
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

  const manifests = new Map<string, ReleaseManifest>();
  const directories = new Map<string, string>();
  for (const [version, marker] of [["0.1.0", "A"], ["0.2.0", "B"], ["0.3.0", "C"], ["0.3.1", "D"]] as const) {
    await setVersion(repo, version);
    await writeFile(join(repo, "RELEASE"), `release ${marker}\n`);
    git("add", "-A");
    git("commit", "-m", `release: ${version} fixture`);
    git("tag", `v${version}`);
    const directory = join(root, `artifacts-${version}`);
    await writeReleaseArchives(repo, "firstmate-opencode2", version, `v${version}`, directory);
    manifests.set(version, await createReleaseManifest({ repo, tag: `v${version}`, artifactDirectory: directory }));
    directories.set(version, directory);
  }
  const verify = async (version: string) => verifyRelease({
    repo,
    manifest: manifests.get(version)!,
    artifactDirectory: directories.get(version)!,
  });
  const [v010, v020, v030, v031] = await Promise.all([
    verify("0.1.0"), verify("0.2.0"), verify("0.3.0"), verify("0.3.1"),
  ]);

  const upgrade = checkReleaseCompatibility({
    source: v020, target: v030, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  });
  assert.equal(upgrade.from, "0.2.0");
  assert.equal(upgrade.to, "0.3.0");
  assert.equal(upgrade.artifacts, "verified");
  const rollback = checkReleaseCompatibility({
    source: v030, target: v020, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  });
  assert.equal(rollback.from, "0.3.0");
  assert.equal(rollback.to, "0.2.0");
  assert.equal(rollback.artifacts, "verified");
  assert.equal(checkReleaseCompatibility({
    source: v010, target: v020, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }).to, "0.2.0");
  const patchUpgrade = checkReleaseCompatibility({
    source: v030, target: v031, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  });
  assert.equal(patchUpgrade.from, "0.3.0");
  assert.equal(patchUpgrade.to, "0.3.1");
  assert.equal(patchUpgrade.artifacts, "verified");
  const patchRollback = checkReleaseCompatibility({
    source: v031, target: v030, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  });
  assert.equal(patchRollback.from, "0.3.1");
  assert.equal(patchRollback.to, "0.3.0");
  assert.equal(patchRollback.artifacts, "verified");
  assert.throws(() => checkReleaseCompatibility({
    source: v010, target: v030, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /refuses upgrade from 0\.1\.0 to 0\.3\.0/);
  assert.throws(() => checkReleaseCompatibility({
    source: v030, target: v010, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  }), /refuses rollback from 0\.3\.0 to 0\.1\.0/);
  assert.throws(() => checkReleaseCompatibility({
    source: v020, target: v031, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /refuses upgrade from 0\.2\.0 to 0\.3\.1/);
  assert.throws(() => checkReleaseCompatibility({
    source: v031, target: v020, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  }), /refuses rollback from 0\.3\.1 to 0\.2\.0/);
  assert.throws(() => checkReleaseCompatibility({
    source: v031, target: v010, direction: "rollback", opencode: "2.4.5", node: "24.15.0",
  }), /refuses rollback from 0\.3\.1 to 0\.1\.0/);
  assert.throws(() => checkReleaseCompatibility({
    source: v030, target: v030, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /same release/);
  assert.throws(() => checkReleaseCompatibility({
    source: v031, target: v031, direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /same release/);
  assert.throws(() => checkReleaseCompatibility({
    source: { manifest: manifests.get("0.2.0")!, attestation: "00" }, target: v030,
    direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /unverified/);
  assert.throws(() => checkReleaseCompatibility({
    source: v030, target: { manifest: manifests.get("0.3.1")!, attestation: "00" },
    direction: "upgrade", opencode: "2.4.5", node: "24.15.0",
  }), /unverified/);
});