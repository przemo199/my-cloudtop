import * as oci from "@pulumi/oci";
import * as pulumi from "@pulumi/pulumi";
import type { InfraConfig } from "./config.ts";

/**
 * Builds an explicit OCI Pulumi provider from environment-driven config so zero
 * credentials or account identifiers need to be stored in Pulumi.<stack>.yaml.
 */
export function createOciProvider(config: InfraConfig): oci.Provider {
  if (config.authMode === "InstancePrincipal") {
    return new oci.Provider("oci-provider", {
      auth: "InstancePrincipal",
      region: config.region,
    });
  }

  return new oci.Provider("oci-provider", {
    auth: "ApiKey",
    region: config.region,
    tenancyOcid: config.tenancyOcid,
    userOcid: config.userOcid,
    fingerprint: config.fingerprint,
    privateKey: config.privateKey ? pulumi.secret(config.privateKey) : undefined,
    privateKeyPath: config.privateKey ? undefined : config.privateKeyPath,
    privateKeyPassword: config.privateKeyPassword
      ? pulumi.secret(config.privateKeyPassword)
      : undefined,
  });
}
