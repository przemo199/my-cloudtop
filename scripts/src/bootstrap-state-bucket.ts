#!/usr/bin/env bun
import * as objectstorage from "oci-objectstorage";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
} from "../../mcp/oci-server/src/auth.ts";
import { loadMergedEnv } from "./sops-env.ts";

export interface StateBucketTarget {
  bucketName: string;
  compartmentId?: string;
  namespace?: string;
  namePrefix: string;
}

export interface EnsureStateBucketResult {
  bucketName: string;
  namespace: string;
  compartmentId: string;
  created: boolean;
}

export function resolveStateBucketTarget(
  env: Record<string, string | undefined>,
): StateBucketTarget {
  const namePrefix = env.CLOUDTOP_NAME_PREFIX?.trim() || "my-cloudtop";
  const bucketName = env.OCI_STATE_BUCKET?.trim() || `${namePrefix}-state`;
  const compartmentId = env.OCI_COMPARTMENT_OCID?.trim() || env.OCI_TENANCY_OCID?.trim();
  const namespace = env.OCI_NAMESPACE?.trim() || undefined;
  return { bucketName, compartmentId, namespace, namePrefix };
}

export function isOciNotFoundError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ("statusCode" in err && (err as { statusCode?: unknown }).statusCode === 404) {
    return true;
  }
  if ("serviceCode" in err) {
    const code = String((err as { serviceCode?: unknown }).serviceCode ?? "");
    if (code === "BucketNotFound" || code === "NotAuthorizedOrNotFound") {
      return true;
    }
  }
  return false;
}

/**
 * Idempotently ensures the private OCI Object Storage bucket used for Pulumi's
 * self-managed state backend exists, and auto-discovers the OCI Object Storage
 * namespace if OCI_NAMESPACE was not provided.
 */
export async function ensureStateBucket(
  env: Record<string, string | undefined> = process.env,
): Promise<EnsureStateBucketResult> {
  const target = resolveStateBucketTarget(env);
  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, target.compartmentId);

  const osClient = configureClientRegion(
    new objectstorage.ObjectStorageClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );

  try {
    const namespace =
      target.namespace ||
      (await osClient.getNamespace({ compartmentId: ctx.tenancyId || compartmentId })).value;

    try {
      await osClient.headBucket({
        namespaceName: namespace,
        bucketName: target.bucketName,
      });
      return {
        bucketName: target.bucketName,
        namespace,
        compartmentId,
        created: false,
      };
    } catch (err) {
      if (!isOciNotFoundError(err)) {
        throw err;
      }
    }

    await osClient.createBucket({
      namespaceName: namespace,
      createBucketDetails: {
        name: target.bucketName,
        compartmentId,
        publicAccessType: objectstorage.models.CreateBucketDetails.PublicAccessType.NoPublicAccess,
        storageTier: objectstorage.models.CreateBucketDetails.StorageTier.Standard,
        versioning: objectstorage.models.CreateBucketDetails.Versioning.Enabled,
        freeformTags: {
          "managed-by": "my-cloudtop-bootstrap",
          project: target.namePrefix,
        },
      },
    });

    return {
      bucketName: target.bucketName,
      namespace,
      compartmentId,
      created: true,
    };
  } finally {
    osClient.close();
  }
}

async function main() {
  const { env, source } = loadMergedEnv(process.env);
  if (source === "sops") {
    console.log("Loaded OCI config in memory from config/oci.enc.env (sops + age).");
  }
  const result = await ensureStateBucket(env);
  if (result.created) {
    console.log(
      `[CREATED] Private versioned OCI state bucket "${result.bucketName}" in namespace "${result.namespace}".`,
    );
  } else {
    console.log(
      `[OK] OCI state bucket "${result.bucketName}" already exists in namespace "${result.namespace}".`,
    );
  }
  console.log(`OCI_NAMESPACE=${result.namespace}`);
  console.log(`OCI_STATE_BUCKET=${result.bucketName}`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Failed to bootstrap OCI state bucket:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
