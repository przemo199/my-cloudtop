import {
  type OciAuthOptions,
  type OciRuntimeContext,
  configureClientRegion,
  createOciRuntimeContext as createUpstreamOciRuntimeContext,
  resolveCompartmentId,
} from "oci-mcp-server";

export { configureClientRegion, resolveCompartmentId };
export type { OciAuthOptions, OciRuntimeContext };

/**
 * Normalizes `OCI_AUTH_MODE=ApiKey` (accepted by `infra/src/config.ts`) to `EnvApiKey`
 * so `my-cloudtop` helper scripts work cleanly with `oci-mcp-server`'s strict mode validation.
 */
export function normalizeOciAuthEnv(
  rawEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const mode = rawEnv.OCI_AUTH_MODE?.trim().toLowerCase();
  if (mode !== "apikey") {
    return rawEnv;
  }
  return { ...rawEnv, OCI_AUTH_MODE: "EnvApiKey" };
}

export function createOciRuntimeContext(
  rawEnv: Record<string, string | undefined> = process.env,
  options?: OciAuthOptions,
): Promise<OciRuntimeContext> {
  return createUpstreamOciRuntimeContext(normalizeOciAuthEnv(rawEnv), options);
}
