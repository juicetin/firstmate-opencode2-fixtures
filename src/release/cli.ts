import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkReleaseCompatibility, serializeReleaseManifest } from "../domain/release.ts";
import { writeReleaseArchives } from "./artifacts.ts";
import { createReleaseManifest, packageIdentity } from "./manifest.ts";
import { verifyReleaseFile } from "./verify.ts";

const usage = `Usage:
  node src/release/cli.ts pack --tag <tag> --out-dir <directory> [--repo <repository>]
  node src/release/cli.ts manifest --tag <tag> --artifact-dir <directory> --out <manifest.json> [--repo <repository>]
  node src/release/cli.ts verify --manifest <manifest.json> --artifact-dir <directory> [--repo <repository>]
  node src/release/cli.ts check --source-manifest <file> --source-artifacts <directory> --target-manifest <file> --target-artifacts <directory> --direction <upgrade|rollback> --opencode <version> --node <version> [--repo <repository>]`;

type Options = ReturnType<typeof parseArgs>["values"];

function option(options: Options, name: string) {
  const value = options[name];
  if (typeof value !== "string" || !value) throw new Error(`Missing --${name}.\n${usage}`);
  return value;
}

function optional(options: Options, name: string) {
  const value = options[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) throw new Error(`--${name} needs a value.`);
  return value;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string" },
      tag: { type: "string" },
      "out-dir": { type: "string" },
      "artifact-dir": { type: "string" },
      out: { type: "string" },
      manifest: { type: "string" },
      "source-manifest": { type: "string" },
      "source-artifacts": { type: "string" },
      "target-manifest": { type: "string" },
      "target-artifacts": { type: "string" },
      direction: { type: "string" },
      opencode: { type: "string" },
      node: { type: "string" },
    },
  });
  const command = positionals[0];
  const repo = resolve(optional(values, "repo") ?? process.cwd());
  if (command === "pack") {
    const tag = option(values, "tag");
    const out = resolve(option(values, "out-dir"));
    const { name, version } = await packageIdentity(repo, tag);
    const artifacts = await writeReleaseArchives(repo, name, version, tag, out);
    console.log(JSON.stringify({ tag, artifacts }, null, 2));
    return;
  }
  if (command === "manifest") {
    const tag = option(values, "tag");
    const artifactDirectory = resolve(option(values, "artifact-dir"));
    const out = resolve(option(values, "out"));
    const manifest = await createReleaseManifest({ repo, tag, artifactDirectory });
    const serialized = serializeReleaseManifest(manifest);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, serialized, "utf8");
    process.stdout.write(serialized);
    return;
  }
  if (command === "verify") {
    const verified = await verifyReleaseFile({
      repo,
      manifestPath: resolve(option(values, "manifest")),
      artifactDirectory: resolve(option(values, "artifact-dir")),
    });
    console.log(JSON.stringify({
      verified: true,
      package: verified.manifest.package,
      version: verified.manifest.version,
      tag: verified.manifest.tag,
      commit: verified.manifest.commit,
      tree: verified.manifest.tree,
      artifacts: verified.manifest.artifacts,
    }, null, 2));
    return;
  }
  if (command === "check") {
    const direction = option(values, "direction");
    if (direction !== "upgrade" && direction !== "rollback") throw new Error("--direction must be upgrade or rollback.");
    const [source, target] = await Promise.all([
      verifyReleaseFile({
        repo,
        manifestPath: resolve(option(values, "source-manifest")),
        artifactDirectory: resolve(option(values, "source-artifacts")),
      }),
      verifyReleaseFile({
        repo,
        manifestPath: resolve(option(values, "target-manifest")),
        artifactDirectory: resolve(option(values, "target-artifacts")),
      }),
    ]);
    const receipt = checkReleaseCompatibility({
      source,
      target,
      direction,
      opencode: option(values, "opencode"),
      node: option(values, "node"),
    });
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }
  throw new Error(usage);
}

main().catch((error: unknown) => {
  console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});