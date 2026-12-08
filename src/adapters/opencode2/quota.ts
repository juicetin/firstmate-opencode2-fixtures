import type { ModelSelection } from "../../ports/agent-runtime.ts";
import type { QuotaProviderSnapshot, QuotaSnapshot } from "../../domain/usage.ts";
import { command } from "./git.ts";

const source = "quota-axi";

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Parse the machine-readable quota report without changing its provider evidence.
 * Only the requested provider's entries are retained; credentials are never requested or stored.
 */
export function parseQuotaAxiSnapshot(payload: unknown, provider: string, observedAt: number, commandLine?: string): QuotaSnapshot {
  const root = object(payload);
  const rows = Array.isArray(root?.providers) ? root.providers : undefined;
  if (!root || !rows) {
    return {
      source, command: commandLine, observedAt, providers: [],
      uncertainty: ["quota-axi output did not contain a providers array."],
    };
  }
  const providers = rows.filter((row): row is QuotaProviderSnapshot => object(row)?.provider === provider);
  const uncertainty = providers.length ? [] : [`quota-axi reported no provider entry for ${provider}.`];
  return {
    source,
    command: commandLine,
    generatedAt: typeof root.generatedAt === "string" ? root.generatedAt : undefined,
    observedAt,
    providers,
    uncertainty,
  };
}

/**
 * Read-only quota preflight source. `--no-credential-refresh` prevents delegated
 * credential renewal; the command never selects an account or mutates provider configuration.
 * Tests set QUOTA_AXI_SNAPSHOT so this same path reads deterministic cache-format fixtures.
 */
export async function readQuotaSnapshot(directory: string, selection: ModelSelection, observedAt = Date.now()): Promise<QuotaSnapshot> {
  const args = ["--json", "--no-credential-refresh", "--provider", selection.providerID];
  const commandLine = `quota-axi ${args.join(" ")}`;
  try {
    const output = await command(directory, "quota-axi", args, 30_000);
    let payload: unknown;
    try {
      payload = JSON.parse(output);
    } catch {
      return {
        source, command: commandLine, observedAt, providers: [],
        uncertainty: ["quota-axi returned unreadable JSON."],
      };
    }
    return parseQuotaAxiSnapshot(payload, selection.providerID, observedAt, commandLine);
  } catch (error) {
    return {
      source,
      command: commandLine,
      observedAt,
      providers: [],
      uncertainty: [`quota-axi could not read ${selection.providerID}: ${errorText(error)}`],
    };
  }
}