#!/usr/bin/env bun
import fs from "node:fs";
import * as core from "oci-core";
import * as identity from "oci-identity";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
} from "../../mcp/oci-server/src/auth.ts";
import { loadMergedEnv } from "./sops-env.ts";

export interface AdAvailability {
  adIndex: number;
  available: boolean;
}

/**
 * Picks the preferred AD if available, otherwise the first available AD index, or null.
 */
export function selectAvailableAdIndex(
  statuses: readonly AdAvailability[],
  preferredIndex: number,
): number | null {
  const preferred = statuses.find((s) => s.adIndex === preferredIndex && s.available);
  if (preferred) return preferred.adIndex;
  const fallback = statuses.find((s) => s.available);
  return fallback ? fallback.adIndex : null;
}

function writeGithubOutputs(values: Record<string, string>): void {
  const outFile = process.env.GITHUB_OUTPUT;
  if (!outFile) return;
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}\n`);
  fs.appendFileSync(outFile, lines.join(""), "utf8");
}

async function main() {
  const { env } = loadMergedEnv(process.env);
  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, env.OCI_COMPARTMENT_OCID);
  const tenancyId = env.OCI_TENANCY_OCID?.trim() || ctx.tenancyId || compartmentId;
  const namePrefix = env.CLOUDTOP_NAME_PREFIX?.trim() || "my-cloudtop";
  const preferredAdIndex = Number.parseInt(env.CLOUDTOP_AD_INDEX?.trim() || "0", 10) || 0;
  const ocpus = Number.parseInt(env.CLOUDTOP_OCPUS?.trim() || "2", 10) || 2;
  const memoryInGBs = Number.parseInt(env.CLOUDTOP_MEMORY_GB?.trim() || "12", 10) || 12;

  const computeClient = configureClientRegion(
    new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );
  const idClient = configureClientRegion(
    new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );

  try {
    // 1. Check whether the Cloudtop VM already exists (skip retry cleanly once deployed)
    const instances = await computeClient.listInstances({
      compartmentId,
      displayName: `${namePrefix}-vm`,
    });
    const active = instances.items.find(
      (i) =>
        i.lifecycleState !== core.models.Instance.LifecycleState.Terminated &&
        i.lifecycleState !== core.models.Instance.LifecycleState.Terminating,
    );

    if (active) {
      console.log(
        `[OK] Cloudtop VM already exists (state=${active.lifecycleState}). Skipping capacity retry.`,
      );
      writeGithubOutputs({
        already_running: "true",
        available_ad_index: "",
        should_launch: "false",
        ad_changed: "false",
      });
      return;
    }

    // 2. Probe Ampere A1.Flex capacity across all Availability Domains (never log tenancy AD prefixes)
    const ads = await idClient.listAvailabilityDomains({ compartmentId: tenancyId });
    const statuses: AdAvailability[] = [];

    for (let i = 0; i < ads.items.length; i++) {
      const adName = ads.items[i]?.name;
      if (!adName) continue;
      try {
        const report = await computeClient.createComputeCapacityReport({
          createComputeCapacityReportDetails: {
            compartmentId,
            availabilityDomain: adName,
            shapeAvailabilities: [
              {
                instanceShape: "VM.Standard.A1.Flex",
                instanceShapeConfig: { ocpus, memoryInGBs },
              },
            ],
          },
        });
        const status = report.computeCapacityReport.shapeAvailabilities[0]?.availabilityStatus;
        const available =
          status === core.models.CapacityReportShapeAvailability.AvailabilityStatus.Available;
        console.log(`AD[${i}] VM.Standard.A1.Flex (${ocpus}c/${memoryInGBs}g): ${status ?? "UNKNOWN"}`);
        statuses.push({ adIndex: i, available });
      } catch {
        console.log(`AD[${i}] VM.Standard.A1.Flex (${ocpus}c/${memoryInGBs}g): PROBE_ERROR`);
        statuses.push({ adIndex: i, available: false });
      }
    }

    const chosen = selectAvailableAdIndex(statuses, preferredAdIndex);
    if (chosen === null) {
      console.log("No Ampere A1.Flex capacity available right now; will retry on next schedule tick.");
      writeGithubOutputs({
        already_running: "false",
        available_ad_index: "",
        should_launch: "false",
        ad_changed: "false",
      });
      return;
    }

    const adChanged = chosen !== preferredAdIndex;
    console.log(
      `[AVAILABLE] Found VM.Standard.A1.Flex (${ocpus}c/${memoryInGBs}g) capacity in AD[${chosen}]${
        adChanged ? ` (relocating empty /data volume from AD[${preferredAdIndex}])` : ""
      }!`,
    );
    writeGithubOutputs({
      already_running: "false",
      available_ad_index: String(chosen),
      should_launch: "true",
      ad_changed: adChanged ? "true" : "false",
    });
  } finally {
    computeClient.close();
    idClient.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Capacity check failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
