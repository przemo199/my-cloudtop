import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as core from "oci-core";
import * as identity from "oci-identity";
import * as limits from "oci-limits";
import * as objectstorage from "oci-objectstorage";
import * as vault from "oci-vault";
import { z } from "zod";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
  type OciAuthOptions,
  type OciRuntimeContext,
} from "./auth.js";

export interface RegisterOciToolsOptions {
  /** Override environment variables used to resolve OCI authentication (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Optional auth options (for example, explicit SOPS dotenv file path). */
  authOptions?: OciAuthOptions;
  /** Optional custom context provider (useful for programmatic use and tests). */
  getContext?: () => Promise<OciRuntimeContext>;
}

interface CloseableClient {
  close(): void;
}

/**
 * Ensures every per-request OCI SDK client closes its circuit-breaker timers and HTTP handles
 * deterministically so the long-lived stdio MCP process never leaks resources.
 */
async function withClients<TClients extends readonly CloseableClient[], TResult>(
  clients: TClients,
  fn: (...args: TClients) => Promise<TResult>,
): Promise<TResult> {
  try {
    return await fn(...clients);
  } finally {
    for (const client of clients) {
      try {
        client.close();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}

function okJson(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errResult(err: unknown) {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `OCI MCP error: ${message}`,
      },
    ],
  };
}

export const SAFE_INSTANCE_ACTIONS = ["START", "SOFTSTOP", "SOFTRESET", "RESET"] as const;
export type SafeInstanceAction = (typeof SAFE_INSTANCE_ACTIONS)[number];

/**
 * Guard helper exported for unit testing mutation safety rules.
 */
export function assertMutationAllowed(
  allowMutations: boolean,
  confirm: boolean,
  action: string,
): void {
  if (!allowMutations) {
    throw new Error(
      `Action "${action}" blocked: OCI_MCP_ALLOW_MUTATIONS is false (read-only mode). Set OCI_MCP_ALLOW_MUTATIONS=true to enable safe power actions.`,
    );
  }
  if (!confirm) {
    throw new Error(
      `Action "${action}" requires confirm=true to prevent accidental power changes.`,
    );
  }
}

export function registerOciTools(
  server: McpServer,
  options: RegisterOciToolsOptions = {},
): void {
  let cachedContextPromise: Promise<OciRuntimeContext> | null = null;

  const getContext = (): Promise<OciRuntimeContext> => {
    if (options.getContext) {
      return options.getContext();
    }
    if (!cachedContextPromise) {
      cachedContextPromise = createOciRuntimeContext(options.env, options.authOptions).catch(
        (err) => {
          cachedContextPromise = null;
          throw err;
        },
      );
    }
    return cachedContextPromise;
  };
  // 1. Whoami / Auth & Safety Status
  server.registerTool(
    "oci_whoami",
    {
      title: "OCI Auth & Context Status",
      description:
        "Show active OCI authentication mode (EnvApiKey / ConfigFile / InstancePrincipal), region, default compartment OCID, and whether mutating actions are enabled.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const ctx = await getContext();
        return okJson({
          authMode: ctx.authMode,
          region: ctx.regionId ?? null,
          tenancyId: ctx.tenancyId ?? null,
          defaultCompartmentId: ctx.defaultCompartmentId ?? null,
          namespace: ctx.namespace ?? null,
          allowMutations: ctx.allowMutations,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. List Compute Instances (with public/private VNIC IPs)
  server.registerTool(
    "oci_list_instances",
    {
      title: "List OCI Compute Instances",
      description:
        "List compute instances in a compartment including shape, OCPUs/RAM, lifecycle state, availability domain, and attached VNIC public/private IPs.",
      inputSchema: {
        compartmentId: z.string().optional().describe("OCI compartment OCID (defaults to OCI_COMPARTMENT_OCID)"),
        region: z.string().optional().describe("Override OCI region ID"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
            configureClientRegion(new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
          ] as const,
          async (computeClient, vnetClient) => {
            const instancesRes = await computeClient.listInstances({
              compartmentId: targetCompartment,
            });

            const results = await Promise.all(
              instancesRes.items.map(async (inst) => {
                const vnicAtts = await computeClient.listVnicAttachments({
                  compartmentId: targetCompartment,
                  instanceId: inst.id,
                });
                const vnics = await Promise.all(
                  vnicAtts.items
                    .filter((a) => a.vnicId && a.lifecycleState === core.models.VnicAttachment.LifecycleState.Attached)
                    .map(async (a) => {
                      const v = await vnetClient.getVnic({ vnicId: a.vnicId! });
                      return {
                        id: v.vnic.id,
                        isPrimary: v.vnic.isPrimary,
                        publicIp: v.vnic.publicIp ?? null,
                        privateIp: v.vnic.privateIp ?? null,
                        nsgIds: v.vnic.nsgIds ?? [],
                      };
                    }),
                );
                return {
                  id: inst.id,
                  displayName: inst.displayName,
                  lifecycleState: inst.lifecycleState,
                  availabilityDomain: inst.availabilityDomain,
                  shape: inst.shape,
                  ocpus: inst.shapeConfig?.ocpus ?? null,
                  memoryInGBs: inst.shapeConfig?.memoryInGBs ?? null,
                  timeCreated: inst.timeCreated,
                  vnics,
                };
              }),
            );

            return okJson({ compartmentId: targetCompartment, count: results.length, instances: results });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. Detailed Instance Inspection
  server.registerTool(
    "oci_get_instance_details",
    {
      title: "Get OCI Instance Details",
      description:
        "Inspect a single OCI compute instance: shape config, VNICs, attached block volumes, and non-secret metadata keys.",
      inputSchema: {
        instanceId: z.string().min(1).describe("OCI Compute Instance OCID"),
        region: z.string().optional().describe("Override OCI region ID"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ instanceId, region }) => {
      try {
        const ctx = await getContext();
        return await withClients(
          [
            configureClientRegion(new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
            configureClientRegion(new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
          ] as const,
          async (computeClient, vnetClient) => {
            const { instance } = await computeClient.getInstance({ instanceId });
            const compartmentId = instance.compartmentId;

            const [vnicAtts, volAtts] = await Promise.all([
              computeClient.listVnicAttachments({ compartmentId, instanceId }),
              computeClient.listVolumeAttachments({ compartmentId, instanceId }),
            ]);

            const vnics = await Promise.all(
              vnicAtts.items
                .filter((a) => a.vnicId)
                .map(async (a) => {
                  const { vnic } = await vnetClient.getVnic({ vnicId: a.vnicId! });
                  return {
                    id: vnic.id,
                    displayName: vnic.displayName,
                    publicIp: vnic.publicIp ?? null,
                    privateIp: vnic.privateIp ?? null,
                    subnetId: vnic.subnetId,
                    nsgIds: vnic.nsgIds ?? [],
                  };
                }),
            );

            // Redact ssh_authorized_keys/user_data bodies so only safe metadata keys/wiring appear
            const safeMetadata: Record<string, string> = {};
            for (const [k, v] of Object.entries(instance.metadata ?? {})) {
              safeMetadata[k] =
                k === "ssh_authorized_keys" || k === "user_data" ? `<redacted:${v.length}chars>` : v;
            }

            return okJson({
              id: instance.id,
              displayName: instance.displayName,
              lifecycleState: instance.lifecycleState,
              availabilityDomain: instance.availabilityDomain,
              faultDomain: instance.faultDomain,
              shape: instance.shape,
              shapeConfig: instance.shapeConfig,
              metadata: safeMetadata,
              vnics,
              volumeAttachments: volAtts.items.map((va) => ({
                id: va.id,
                displayName: va.displayName,
                volumeId: va.volumeId,
                device: va.device,
                attachmentType: va.attachmentType,
                lifecycleState: va.lifecycleState,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. Check Ampere A1.Flex Capacity across Availability Domains
  server.registerTool(
    "oci_check_a1_capacity",
    {
      title: "Check Ampere A1.Flex Capacity",
      description:
        "Query OCI Compute Capacity Reports across all Availability Domains in the region to see where VM.Standard.A1.Flex capacity is available.",
      inputSchema: {
        compartmentId: z.string().optional().describe("OCI compartment OCID"),
        shape: z.string().default("VM.Standard.A1.Flex").describe("Compute shape name"),
        ocpus: z.number().min(1).max(64).default(4).describe("Requested OCPUs"),
        memoryInGBs: z.number().min(1).max(512).default(24).describe("Requested RAM in GB"),
        region: z.string().optional().describe("Override OCI region ID"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, shape, ocpus, memoryInGBs, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        const tenancyId = ctx.tenancyId ?? targetCompartment;

        return await withClients(
          [
            configureClientRegion(new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
            configureClientRegion(new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
          ] as const,
          async (idClient, computeClient) => {
            const ads = await idClient.listAvailabilityDomains({ compartmentId: tenancyId });
            const reports = await Promise.all(
              ads.items.map(async (ad, index) => {
                try {
                  const res = await computeClient.createComputeCapacityReport({
                    createComputeCapacityReportDetails: {
                      compartmentId: targetCompartment,
                      availabilityDomain: ad.name!,
                      shapeAvailabilities: [
                        {
                          instanceShape: shape,
                          instanceShapeConfig: { ocpus, memoryInGBs },
                        },
                      ],
                    },
                  });
                  return {
                    adIndex: index,
                    availabilityDomain: ad.name,
                    shapeAvailabilities: res.computeCapacityReport.shapeAvailabilities,
                  };
                } catch (err) {
                  return {
                    adIndex: index,
                    availabilityDomain: ad.name,
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              }),
            );

            return okJson({ shape, ocpus, memoryInGBs, reports });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 5. Inspect VCNs, Subnets, and Network Security Groups
  server.registerTool(
    "oci_list_network",
    {
      title: "List OCI Network (VCNs, Subnets, NSGs)",
      description:
        "Inspect VCNs, subnets, and Network Security Group firewall rules in the compartment.",
      inputSchema: {
        compartmentId: z.string().optional(),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [configureClientRegion(new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }), ctx, region)] as const,
          async (vnetClient) => {
            const [vcns, subnets, nsgs] = await Promise.all([
              vnetClient.listVcns({ compartmentId: targetCompartment }),
              vnetClient.listSubnets({ compartmentId: targetCompartment }),
              vnetClient.listNetworkSecurityGroups({ compartmentId: targetCompartment }),
            ]);

            const nsgDetails = await Promise.all(
              nsgs.items.map(async (nsg) => {
                const rules = await vnetClient.listNetworkSecurityGroupSecurityRules({
                  networkSecurityGroupId: nsg.id,
                });
                return {
                  id: nsg.id,
                  displayName: nsg.displayName,
                  vcnId: nsg.vcnId,
                  rules: rules.items.map((r) => ({
                    direction: r.direction,
                    protocol: r.protocol,
                    source: r.source,
                    destination: r.destination,
                    icmpOptions: r.icmpOptions,
                    tcpOptions: r.tcpOptions,
                    udpOptions: r.udpOptions,
                    description: r.description,
                  })),
                };
              }),
            );

            return okJson({
              compartmentId: targetCompartment,
              vcns: vcns.items.map((v) => ({
                id: v.id,
                displayName: v.displayName,
                cidrBlocks: v.cidrBlocks,
                lifecycleState: v.lifecycleState,
              })),
              subnets: subnets.items.map((s) => ({
                id: s.id,
                displayName: s.displayName,
                vcnId: s.vcnId,
                cidrBlock: s.cidrBlock,
                prohibitPublicIpOnVnic: s.prohibitPublicIpOnVnic,
              })),
              networkSecurityGroups: nsgDetails,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 6. List Block & Boot Volumes (with Always Free 200 GB budget check)
  server.registerTool(
    "oci_list_volumes",
    {
      title: "List OCI Block & Boot Volumes",
      description:
        "List block volumes and boot volumes in the compartment and calculate total GB against the 200 GB Always Free allowance.",
      inputSchema: {
        compartmentId: z.string().optional(),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        const tenancyId = ctx.tenancyId ?? targetCompartment;
        return await withClients(
          [
            configureClientRegion(new core.BlockstorageClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
            configureClientRegion(new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }), ctx, region),
          ] as const,
          async (bsClient, idClient) => {
            const [blockVols, ads] = await Promise.all([
              bsClient.listVolumes({ compartmentId: targetCompartment }),
              idClient.listAvailabilityDomains({ compartmentId: tenancyId }),
            ]);

            const bootVolLists = await Promise.all(
              ads.items.map((ad) =>
                bsClient
                  .listBootVolumes({
                    compartmentId: targetCompartment,
                    availabilityDomain: ad.name!,
                  })
                  .then((r) => r.items)
                  .catch(() => []),
              ),
            );
            const bootVols = bootVolLists.flat();

            const activeBlock = blockVols.items.filter((v) => v.lifecycleState !== "TERMINATED");
            const activeBoot = bootVols.filter((v) => v.lifecycleState !== "TERMINATED");

            const totalGb =
              activeBlock.reduce((sum, v) => sum + (v.sizeInGBs ?? 0), 0) +
              activeBoot.reduce((sum, v) => sum + (v.sizeInGBs ?? 0), 0);

            return okJson({
              compartmentId: targetCompartment,
              alwaysFreeLimitGb: 200,
              totalActiveGb: totalGb,
              remainingFreeGb: Math.max(0, 200 - totalGb),
              bootVolumes: activeBoot.map((v) => ({
                id: v.id,
                displayName: v.displayName,
                sizeInGBs: v.sizeInGBs,
                availabilityDomain: v.availabilityDomain,
                lifecycleState: v.lifecycleState,
              })),
              blockVolumes: activeBlock.map((v) => ({
                id: v.id,
                displayName: v.displayName,
                sizeInGBs: v.sizeInGBs,
                availabilityDomain: v.availabilityDomain,
                lifecycleState: v.lifecycleState,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 7. Object Storage Buckets & Optional Object Listing
  server.registerTool(
    "oci_list_object_storage",
    {
      title: "List OCI Object Storage Buckets & Objects",
      description:
        "List Object Storage buckets in the compartment, or list objects inside a specific bucket.",
      inputSchema: {
        compartmentId: z.string().optional(),
        bucketName: z.string().optional().describe("Optional bucket name to list objects inside"),
        prefix: z.string().optional().describe("Optional object key prefix filter"),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, bucketName, prefix, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [configureClientRegion(new objectstorage.ObjectStorageClient({ authenticationDetailsProvider: ctx.provider }), ctx, region)] as const,
          async (osClient) => {
            const namespace =
              ctx.namespace ||
              (await osClient.getNamespace({ compartmentId: ctx.tenancyId || targetCompartment })).value;

            if (bucketName) {
              const objs = await osClient.listObjects({
                namespaceName: namespace,
                bucketName,
                prefix,
                fields: "name,size,timeModified",
                limit: 100,
              });
              return okJson({
                namespace,
                bucketName,
                prefix: prefix ?? null,
                objects: objs.listObjects.objects,
              });
            }

            const buckets = await osClient.listBuckets({
              namespaceName: namespace,
              compartmentId: targetCompartment,
            });
            return okJson({
              namespace,
              compartmentId: targetCompartment,
              buckets: buckets.items.map((b) => ({
                name: b.name,
                timeCreated: b.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 8. List Vault Secrets Metadata (NEVER returns secret plaintext!)
  server.registerTool(
    "oci_list_vault_secrets",
    {
      title: "List OCI Vault Secrets (Metadata Only)",
      description:
        "List OCI Vault secret names, OCIDs, and states in the compartment. Never retrieves or exposes plaintext secret values.",
      inputSchema: {
        compartmentId: z.string().optional(),
        vaultId: z.string().optional().describe("Optional Vault OCID filter"),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, vaultId, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [configureClientRegion(new vault.VaultsClient({ authenticationDetailsProvider: ctx.provider }), ctx, region)] as const,
          async (vaultsClient) => {
            const secretsRes = await vaultsClient.listSecrets({
              compartmentId: targetCompartment,
              vaultId,
            });

            return okJson({
              compartmentId: targetCompartment,
              note: "Metadata only — plaintext secret bundles are never returned by this MCP server.",
              secrets: secretsRes.items.map((s) => ({
                id: s.id,
                secretName: s.secretName,
                vaultId: s.vaultId,
                lifecycleState: s.lifecycleState,
                timeCreated: s.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 9. Check Service Limits (Ampere A1 & Block Storage)
  server.registerTool(
    "oci_check_limits",
    {
      title: "Check OCI Service Limits",
      description:
        "Inspect OCI tenancy limits for Ampere A1 compute cores/memory and block volume storage.",
      inputSchema: {
        serviceName: z.enum(["compute", "block-storage", "object-storage"]).default("compute"),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ serviceName, region }) => {
      try {
        const ctx = await getContext();
        const tenancyId = ctx.tenancyId ?? resolveCompartmentId(ctx);
        return await withClients(
          [configureClientRegion(new limits.LimitsClient({ authenticationDetailsProvider: ctx.provider }), ctx, region)] as const,
          async (limitsClient) => {
            const res = await limitsClient.listLimitValues({
              compartmentId: tenancyId,
              serviceName,
            });

            const relevant =
              serviceName === "compute"
                ? res.items.filter((i) => (i.name ?? "").includes("standard-a1"))
                : res.items.slice(0, 30);

            return okJson({
              tenancyId,
              serviceName,
              limits: relevant.map((i) => ({
                name: i.name,
                scopeType: i.scopeType,
                availabilityDomain: i.availabilityDomain ?? null,
                value: i.value,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 10. Guarded Safe Power Action (START / SOFTSTOP / SOFTRESET / RESET — NEVER TERMINATE)
  server.registerTool(
    "oci_instance_action",
    {
      title: "Power Action on OCI Instance (Guarded)",
      description:
        "Perform a non-destructive power action (START, SOFTSTOP, SOFTRESET, RESET) on an OCI compute instance. Blocked unless OCI_MCP_ALLOW_MUTATIONS=true and confirm=true. Termination is intentionally disallowed (use your IaC tool or OCI Console).",
      inputSchema: {
        instanceId: z.string().min(1).describe("OCI Compute Instance OCID"),
        action: z.enum(SAFE_INSTANCE_ACTIONS).describe("Power action to perform"),
        confirm: z.boolean().describe("Must be true to execute the power action"),
        region: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ instanceId, action, confirm, region }) => {
      try {
        const ctx = await getContext();
        assertMutationAllowed(ctx.allowMutations, confirm, action);

        return await withClients(
          [configureClientRegion(new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }), ctx, region)] as const,
          async (computeClient) => {
            const res = await computeClient.instanceAction({
              instanceId,
              action,
            });

            return okJson({
              instanceId: res.instance.id,
              displayName: res.instance.displayName,
              action,
              lifecycleState: res.instance.lifecycleState,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
