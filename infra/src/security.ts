import * as oci from "@pulumi/oci";
import type { InfraConfig } from "./config.ts";

export interface SecurityAndStorageResources {
  assetsBucket: oci.objectstorage.Bucket;
  vault: oci.kms.Vault;
  masterKey: oci.kms.Key;
  dynamicGroup: oci.identity.DynamicGroup;
  instancePolicy: oci.identity.Policy;
}

/**
 * Provisions Always Free OCI Vault (Default + SOFTWARE key = $0/mo),
 * the assets/backups Object Storage bucket, and Instance Principal IAM permissions.
 */
export function createSecurityAndStorage(
  config: InfraConfig,
  provider: oci.Provider,
): SecurityAndStorageResources {
  const tags = {
    "managed-by": "pulumi",
    project: config.namePrefix,
  };

  // Private bucket for NixOS .qcow2 images + daily encrypted restic backups (20 GB Always Free total)
  const assetsBucket = new oci.objectstorage.Bucket(
    "cloudtop-assets-bucket",
    {
      compartmentId: config.compartmentOcid,
      namespace: config.namespace,
      name: config.assetsBucketName,
      accessType: "NoPublicAccess",
      storageTier: "Standard",
      versioning: "Disabled",
      freeformTags: tags,
    },
    { provider, protect: config.protectCritical },
  );

  // IMPORTANT: vaultType MUST remain "DEFAULT" ($0/mo). "VIRTUAL_PRIVATE" bills ~$3.72/hr.
  const vault = new oci.kms.Vault(
    "cloudtop-vault",
    {
      compartmentId: config.compartmentOcid,
      displayName: `${config.namePrefix}-vault`,
      vaultType: "DEFAULT",
      freeformTags: tags,
    },
    { provider, protect: config.protectCritical },
  );

  // IMPORTANT: protectionMode MUST remain "SOFTWARE" ($0/mo, unlimited keys/versions).
  const masterKey = new oci.kms.Key(
    "cloudtop-master-key",
    {
      compartmentId: config.compartmentOcid,
      displayName: `${config.namePrefix}-software-key`,
      managementEndpoint: vault.managementEndpoint,
      protectionMode: "SOFTWARE",
      keyShape: {
        algorithm: "AES",
        length: 32, // AES-256
      },
      freeformTags: tags,
    },
    { provider, protect: config.protectCritical },
  );

  // IAM Dynamic Groups MUST be created in the root tenancy compartment.
  const dynamicGroupName = `${config.namePrefix}-instances`;
  const dynamicGroup = new oci.identity.DynamicGroup(
    "cloudtop-dynamic-group",
    {
      compartmentId: config.tenancyOcid,
      name: dynamicGroupName,
      description: "Matches compute instances in the cloudtop compartment for Instance Principal auth",
      matchingRule: `ALL {instance.compartment.id = '${config.compartmentOcid}'}`,
      freeformTags: tags,
    },
    { provider },
  );

  const scope =
    config.compartmentOcid === config.tenancyOcid
      ? "tenancy"
      : `compartment id ${config.compartmentOcid}`;

  // Least-privilege policy for Instance Principal running on the cloudtop VM:
  // 1. Read secrets from OCI Vault (GitHub deploy key, Komodo tokens, restic passphrase)
  // 2. Read/write objects ONLY in the assets/backups bucket (for restic backups)
  // 3. Read-only inspection of compute/network/volumes/vaults (for the on-VM Bun OCI MCP server)
  const instancePolicy = new oci.identity.Policy(
    "cloudtop-instance-policy",
    {
      compartmentId: config.tenancyOcid,
      name: `${config.namePrefix}-instance-policy`,
      description: "Least-privilege Instance Principal permissions for the cloudtop VM",
      statements: [
        `Allow dynamic-group ${dynamicGroupName} to read secret-family in ${scope}`,
        `Allow dynamic-group ${dynamicGroupName} to read vaults in ${scope}`,
        `Allow dynamic-group ${dynamicGroupName} to manage objects in ${scope} where target.bucket.name='${config.assetsBucketName}'`,
        `Allow dynamic-group ${dynamicGroupName} to read buckets in ${scope}`,
        `Allow dynamic-group ${dynamicGroupName} to read instance-family in ${scope}`,
        // OCI IAM only defines the `manage` metaverb for ephemeral CreateComputeCapacityReport queries
        `Allow dynamic-group ${dynamicGroupName} to manage compute-capacity-reports in ${scope}`,
        `Allow dynamic-group ${dynamicGroupName} to read virtual-network-family in ${scope}`,
        `Allow dynamic-group ${dynamicGroupName} to read volume-family in ${scope}`,
        `Allow dynamic-group ${dynamicGroupName} to inspect limits in tenancy`,
      ],
      freeformTags: tags,
    },
    { provider, dependsOn: [dynamicGroup] },
  );

  return {
    assetsBucket,
    vault,
    masterKey,
    dynamicGroup,
    instancePolicy,
  };
}
