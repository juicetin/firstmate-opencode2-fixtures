import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import type { ProjectPolicy, ProjectRemote } from "./fleet-records.ts";

const github = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?$/;
const bitbucket = /^(?:git@bitbucket\.org:|ssh:\/\/git@bitbucket\.org\/|https:\/\/bitbucket\.org\/)[\w.-]+\/[\w.-]+?(?:\.git)?$/;
const remoteName = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

/** Return the GitHub owner/repository identity, or undefined for another host. */
export function githubRepository(url: string) {
  const match = github.exec(url);
  return match?.[1] && match[2] ? `${match[1]}/${match[2]}` : undefined;
}

function contextURL(url: string) {
  if (githubRepository(url) || bitbucket.test(url)) return true;
  return isAbsolute(url) && resolve(url) === url;
}

function validRemoteName(name: string) {
  if (!remoteName.test(name) || name.includes("..") || name.includes("//") || name.includes("@{") ||
    name.endsWith("/") || name.endsWith(".") ||
    name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) {
    throw new Error("Supply a safe Git remote name for every recorded remote.");
  }
}

function validateRemote(remote: ProjectRemote, purpose: string) {
  validRemoteName(remote.name);
  if (!remote.url || remote.url.length > 512 || /\s/.test(remote.url)) {
    throw new Error(`Supply a credential-free ${purpose} URL.`);
  }
}

/**
 * Resolve a repo-managed worktree root. Relative roots are anchored at the
 * canonical checkout; absolute roots must still live inside that checkout.
 */
export function resolveWorktreeRoot(root: string, value: string) {
  if (!value || value.length > 512 || value.trim() !== value || /[\u0000-\u001f]/.test(value) || value.endsWith("/")) {
    throw new Error("Supply a normalized worktreeRoot path.");
  }
  const directory = isAbsolute(value) ? resolve(value) : resolve(root, value);
  if (isAbsolute(value) ? resolve(value) !== value : value !== normalize(value)) {
    throw new Error("Supply a normalized worktreeRoot path.");
  }
  const rel = relative(root, directory);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("The repo-managed worktreeRoot must be a subdirectory of the registered checkout.");
  }
  if (rel === ".git" || rel.startsWith(`.git${sep}`)) {
    throw new Error("The repo-managed worktreeRoot must not be inside Git metadata.");
  }
  return directory;
}

/** Validate the authority combinations and remote identities of a project policy. */
export function validateProjectPolicy(policy: ProjectPolicy) {
  if ((policy.forge === "none") !== (policy.mode === "local-only")) {
    throw new Error("Local-only projects require forge none; publishing projects require an explicit forge.");
  }
  if (policy.worktreeRoot !== undefined) resolveWorktreeRoot(policy.root, policy.worktreeRoot);
  if (policy.forge === "github") {
    if (!policy.origin || !githubRepository(policy.origin)) {
      throw new Error("GitHub policy requires a credential-free github.com origin.");
    }
    if (policy.remotes?.length) throw new Error("Non-publishing remote context is only valid for a local-only project.");
    if (policy.pushRemote) {
      if (policy.mode !== "direct-PR") {
        throw new Error("A fork push remote is only valid for direct-PR delivery.");
      }
      validateRemote(policy.pushRemote, "fork push");
      if (policy.pushRemote.name === "origin") {
        throw new Error("The fork push remote must be distinct from the upstream origin.");
      }
      if (!githubRepository(policy.pushRemote.url)) {
        throw new Error("A fork push remote must be a credential-free github.com repository.");
      }
      if (githubRepository(policy.pushRemote.url)?.toLowerCase() === githubRepository(policy.origin)?.toLowerCase()) {
        throw new Error("The fork push repository must differ from the upstream base repository.");
      }
    }
    return;
  }
  if (policy.origin && !contextURL(policy.origin)) {
    throw new Error("A local-only origin must be a credential-free GitHub or Bitbucket URL, or an absolute local path.");
  }
  if (policy.pushRemote) throw new Error("A local-only project has no publication push remote.");
  const names = new Set<string>();
  for (const remote of policy.remotes ?? []) {
    validateRemote(remote, "context remote");
    if (names.has(remote.name)) throw new Error("Record each context remote once.");
    names.add(remote.name);
    if (!contextURL(remote.url)) {
      throw new Error("A context remote must be a credential-free GitHub or Bitbucket URL, or an absolute local path.");
    }
    if (remote.name === "origin" && policy.origin && remote.url !== policy.origin) {
      throw new Error("The origin remote is recorded twice with different URLs.");
    }
  }
}
