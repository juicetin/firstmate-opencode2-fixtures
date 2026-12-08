import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const releaseSchemaVersion = 1;

export interface ChangelogEntry {
  commit: string;
  subject: string;
}

export interface ReleaseArtifact {
  name: string;
  bytes: number;
  sha256: string;
}

export interface ReleaseManifest {
  schemaVersion: typeof releaseSchemaVersion;
  package: string;
  version: string;
  tag: string;
  commit: string;
  tree: string;
  changelog: readonly ChangelogEntry[];
  artifacts: readonly ReleaseArtifact[];
}

export interface ReleaseCompatibilityPolicy {
  schemaVersion: typeof releaseSchemaVersion;
  opencode: { minimum: string; maximumMajor: number };
  node: { minimum: string };
  paths: readonly {
    from: string;
    to: string;
    upgrade: boolean;
    rollback: boolean;
  }[];
}

export const releaseCompatibility: ReleaseCompatibilityPolicy = {
  schemaVersion: releaseSchemaVersion,
  opencode: { minimum: "2.4.5", maximumMajor: 2 },
  node: { minimum: "24.0.0" },
  paths: [
    { from: "0.1.0", to: "0.2.0", upgrade: true, rollback: true },
    { from: "0.2.0", to: "0.3.0", upgrade: true, rollback: true },
    { from: "0.3.0", to: "0.3.1", upgrade: true, rollback: true },
  ],
};

export interface CompatibilityReceipt {
  policy: "firstmate-oc2-release-compatibility/v1";
  direction: "upgrade" | "rollback";
  from: string;
  to: string;
  source: { version: string; tag: string; commit: string; tree: string };
  target: { version: string; tag: string; commit: string; tree: string };
  opencode: string;
  node: string;
  artifacts: "verified";
}

const verifiedKey = randomBytes(32);
const objectID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const runtimeVersion = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/;
const artifactName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const packageName = /^[a-z0-9][a-z0-9._-]{0,213}$/;
const sha256 = /^[0-9a-f]{64}$/;

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} has unsupported fields: ${actual.join(", ")}.`);
  }
}

function text(value: unknown, label: string, maximum = 1_000) {
  if (typeof value !== "string" || !value.length || value.length > maximum || value.trim() !== value) {
    throw new Error(`${label} must be a trimmed non-empty string of at most ${maximum} characters.`);
  }
  return value;
}

export function compareVersions(left: string, right: string) {
  return compareParts(parseVersion(left, "release"), parseVersion(right, "release"));
}

function parseVersion(value: unknown, kind: "release" | "runtime") {
  if (typeof value !== "string") throw new Error(`The ${kind} version must be a string.`);
  const match = (kind === "release" ? stableVersion : runtimeVersion).exec(value);
  if (!match) {
    throw new Error(kind === "release"
      ? `Invalid stable release version: ${value}.`
      : `Invalid runtime version: ${value}.`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every((part) => Number.isSafeInteger(part))) {
    throw new Error(`The ${kind} version is outside the supported range.`);
  }
  return { major, minor, patch };
}

function validateChangelog(value: unknown): ChangelogEntry[] {
  if (!Array.isArray(value) || !value.length || value.length > 10_000) {
    throw new Error("The changelog must contain between 1 and 10000 entries.");
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const item = record(entry, `changelog[${index}]`);
    exactKeys(item, ["commit", "subject"], `changelog[${index}]`);
    const commit = text(item.commit, `changelog[${index}].commit`, 64);
    const subject = text(item.subject, `changelog[${index}].subject`, 1_000);
    if (!objectID.test(commit)) throw new Error(`changelog[${index}].commit is not a Git object ID.`);
    if (/[\r\n]/.test(subject)) throw new Error(`changelog[${index}].subject must be one line.`);
    if (seen.has(commit)) throw new Error(`The changelog repeats commit ${commit}.`);
    seen.add(commit);
    return { commit, subject };
  });
}

function validateArtifacts(value: unknown): ReleaseArtifact[] {
  if (!Array.isArray(value) || !value.length || value.length > 1_000) {
    throw new Error("The manifest must contain between 1 and 1000 artifacts.");
  }
  const names = new Set<string>();
  const artifacts = value.map((entry, index) => {
    const item = record(entry, `artifacts[${index}]`);
    exactKeys(item, ["name", "bytes", "sha256"], `artifacts[${index}]`);
    const name = text(item.name, `artifacts[${index}].name`, 200);
    const bytes = item.bytes;
    const digest = text(item.sha256, `artifacts[${index}].sha256`, 64);
    if (!artifactName.test(name) || name === "." || name === "..") {
      throw new Error(`Artifact name is not a safe file name: ${name}.`);
    }
    if (names.has(name)) throw new Error(`The manifest repeats artifact ${name}.`);
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 1024 * 1024 * 1024) {
      throw new Error(`Artifact ${name} has an invalid byte length.`);
    }
    if (!sha256.test(digest)) throw new Error(`Artifact ${name} has an invalid SHA-256 digest.`);
    names.add(name);
    return { name, bytes, sha256: digest };
  });
  return artifacts.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function validateReleaseManifest(value: unknown): ReleaseManifest {
  const manifest = record(value, "The release manifest");
  exactKeys(manifest, ["schemaVersion", "package", "version", "tag", "commit", "tree", "changelog", "artifacts"],
    "The release manifest");
  if (manifest.schemaVersion !== releaseSchemaVersion) {
    throw new Error(`Unsupported release manifest schema: ${String(manifest.schemaVersion)}.`);
  }
  const name = text(manifest.package, "manifest.package", 214);
  if (!packageName.test(name)) throw new Error(`Invalid package name: ${name}.`);
  const version = text(manifest.version, "manifest.version", 100);
  parseVersion(version, "release");
  const tag = text(manifest.tag, "manifest.tag", 101);
  if (tag !== `v${version}`) throw new Error("The release tag must be v followed by the manifest version.");
  const commit = text(manifest.commit, "manifest.commit", 64);
  const tree = text(manifest.tree, "manifest.tree", 64);
  if (!objectID.test(commit) || !objectID.test(tree)) {
    throw new Error("The manifest commit and tree must be full Git object IDs.");
  }
  return {
    schemaVersion: releaseSchemaVersion,
    package: name,
    version,
    tag,
    commit,
    tree,
    changelog: validateChangelog(manifest.changelog),
    artifacts: validateArtifacts(manifest.artifacts),
  };
}

export function serializeReleaseManifest(value: unknown) {
  return `${JSON.stringify(validateReleaseManifest(value), null, 2)}\n`;
}

function attestation(manifest: ReleaseManifest) {
  return createHmac("sha256", verifiedKey).update(serializeReleaseManifest(manifest)).digest("hex");
}

export interface VerifiedRelease {
  readonly manifest: ReleaseManifest;
  readonly attestation: string;
}

// The release verifier calls this only after checking Git, runtime package metadata,
// changelog entries and every artifact. Compatibility checks reject any other object.
export function attestVerifiedRelease(value: unknown): VerifiedRelease {
  const manifest = validateReleaseManifest(value);
  return Object.freeze({ manifest, attestation: attestation(manifest) });
}

function verified(value: unknown): value is VerifiedRelease {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<VerifiedRelease>;
  if (typeof candidate.attestation !== "string") return false;
  let manifest: ReleaseManifest;
  try {
    manifest = validateReleaseManifest(candidate.manifest);
  } catch {
    return false;
  }
  const expected = Buffer.from(attestation(manifest), "hex");
  const actual = Buffer.from(candidate.attestation, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function runtime(value: string, label: string) {
  try {
    return parseVersion(value, "runtime");
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function compareParts(left: { major: number; minor: number; patch: number }, right: { major: number; minor: number; patch: number }) {
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return 0;
}

function ensureRuntime(opencode: string, node: string) {
  const oc = runtime(opencode, "OpenCode");
  const minimumOC = parseVersion(releaseCompatibility.opencode.minimum, "release");
  if (oc.major !== releaseCompatibility.opencode.maximumMajor || compareParts(oc, minimumOC) < 0) {
    throw new Error(`OpenCode ${opencode} is not supported; use ${releaseCompatibility.opencode.minimum} or a later compatible ${releaseCompatibility.opencode.maximumMajor}.x release.`);
  }
  const nodeVersion = runtime(node, "Node");
  const minimumNode = parseVersion(releaseCompatibility.node.minimum, "release");
  if (compareParts(nodeVersion, minimumNode) < 0) {
    throw new Error(`Node ${node} is not supported; use ${releaseCompatibility.node.minimum} or later.`);
  }
}

export function checkReleaseCompatibility(input: {
  source: VerifiedRelease;
  target: VerifiedRelease;
  direction: "upgrade" | "rollback";
  opencode: string;
  node: string;
}): CompatibilityReceipt {
  if (!verified(input.source) || !verified(input.target)) {
    throw new Error("Refusing an unverified release: Git, manifest and artifact verification are required.");
  }
  ensureRuntime(input.opencode, input.node);
  const source = validateReleaseManifest(input.source.manifest);
  const target = validateReleaseManifest(input.target.manifest);
  if (source.package !== target.package) throw new Error("The source and target are different packages.");
  if (source.version === target.version) throw new Error("The source and target are the same release; no adoption is needed.");
  const path = releaseCompatibility.paths.find((candidate) => input.direction === "upgrade"
    ? candidate.from === source.version && candidate.to === target.version && candidate.upgrade
    : candidate.from === target.version && candidate.to === source.version && candidate.rollback);
  if (!path) {
    throw new Error(`The compatibility policy refuses ${input.direction} from ${source.version} to ${target.version}.`);
  }
  return {
    policy: "firstmate-oc2-release-compatibility/v1",
    direction: input.direction,
    from: source.version,
    to: target.version,
    source: { version: source.version, tag: source.tag, commit: source.commit, tree: source.tree },
    target: { version: target.version, tag: target.tag, commit: target.commit, tree: target.tree },
    opencode: input.opencode,
    node: input.node,
    artifacts: "verified",
  };
}