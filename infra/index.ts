import * as pulumi from "@pulumi/pulumi";
import { loadInfraConfig } from "./src/config.ts";
import { createOciProvider } from "./src/provider.ts";
import { createNetwork } from "./src/network.ts";
import { createSecurityAndStorage } from "./src/security.ts";
import { createCompute } from "./src/compute.ts";

const config = loadInfraConfig();
const provider = createOciProvider(config);

const network = createNetwork(config, provider);
const security = createSecurityAndStorage(config, provider);
const compute = createCompute(config, provider, network, security);

// Mark all identifying operational outputs (IPs, OCIDs, region, buckets) as Pulumi secrets
// so public GitHub Actions logs NEVER expose your Reserved Public IP or OCI identifiers.
// Locally, `bun run ssh:config`, `bun run vault:bootstrap`, and `bun run infra:outputs -- --show-secrets`
// decrypt them transparently using your private state backend + passphrase.
export const region = pulumi.secret(config.region);
export const availabilityDomain = pulumi.secret(compute.availabilityDomain);
export const vcnId = pulumi.secret(network.vcn.id);
export const subnetId = pulumi.secret(network.subnet.id);
export const nsgId = pulumi.secret(network.nsg.id);
export const assetsBucketName = pulumi.secret(security.assetsBucket.name);
export const vaultId = pulumi.secret(security.vault.id);
export const masterKeyId = pulumi.secret(security.masterKey.id);
export const dynamicGroupId = pulumi.secret(security.dynamicGroup.id);
export const dataVolumeId = pulumi.secret(compute.dataVolume.id);
export const nixosImageId = compute.nixosImage ? pulumi.secret(compute.nixosImage.id) : undefined;
export const instanceId = compute.instance ? pulumi.secret(compute.instance.id) : undefined;
export const publicIp = compute.reservedPublicIp
  ? pulumi.secret(compute.reservedPublicIp.ipAddress)
  : undefined;
export const privateIp = compute.instance ? pulumi.secret(compute.instance.privateIp) : undefined;
export const instanceEnabled = config.enableInstance;
export const bootstrapMode = config.useCustomImage ? "custom-image" : "nixos-anywhere";
