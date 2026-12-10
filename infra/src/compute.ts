import * as pulumi from "@pulumi/pulumi";
import * as oci from "@pulumi/oci";
import type { InfraConfig } from "./config.ts";
import type { NetworkResources } from "./network.ts";
import type { SecurityAndStorageResources } from "./security.ts";

export interface ComputeResources {
  availabilityDomain: pulumi.Output<string>;
  dataVolume: oci.core.Volume;
  nixosImage?: oci.core.Image;
  instance?: oci.core.Instance;
  reservedPublicIp?: oci.core.PublicIp;
  volumeAttachment?: oci.core.VolumeAttachment;
}

const DATA_VOLUME_DEVICE_PATH = "/dev/oracleoci/oraclevdb";
const AMPERE_SHAPE = "VM.Standard.A1.Flex";

export function createCompute(
  config: InfraConfig,
  provider: oci.Provider,
  network: NetworkResources,
  security: SecurityAndStorageResources,
): ComputeResources {
  const tags = {
    "managed-by": "pulumi",
    project: config.namePrefix,
  };

  const ads = oci.identity.getAvailabilityDomainsOutput(
    { compartmentId: config.tenancyOcid },
    { provider },
  );

  const availabilityDomain = ads.apply((res) => {
    const ad = res.availabilityDomains[config.adIndex] ?? res.availabilityDomains[0];
    if (!ad) {
      throw new Error(`No availability domains found for tenancy in region ${config.region}`);
    }
    return ad.name;
  });

  // 120 GB persistent data volume (protected from accidental deletion/replacement)
  const dataVolume = new oci.core.Volume(
    "cloudtop-data-volume",
    {
      compartmentId: config.compartmentOcid,
      availabilityDomain,
      displayName: `${config.namePrefix}-data`,
      sizeInGbs: String(config.dataVolumeGb),
      vpusPerGb: "10", // Balanced performance (included in Always Free)
      freeformTags: tags,
    },
    { provider, protect: config.protectCritical },
  );

  if (!config.enableInstance) {
    return {
      availabilityDomain,
      dataVolume,
    };
  }

  // Import the custom NixOS ARM64 UEFI .qcow2 built by .github/workflows/build-nixos-image.yml.
  // Once the VM has launched, set CLOUDTOP_KEEP_CUSTOM_IMAGE=false to delete the custom image
  // (3 GB billed after Free Trial) without touching the running VM or its 80 GB boot volume.
  let nixosImage: oci.core.Image | undefined;
  let ampereShapeCompat: oci.core.ShapeManagement | undefined;

  if (config.keepCustomImage) {
    nixosImage = new oci.core.Image(
      "cloudtop-nixos-image",
      {
        compartmentId: config.compartmentOcid,
        displayName: `${config.namePrefix}-nixos-aarch64`,
        launchMode: "PARAVIRTUALIZED",
        imageSourceDetails: {
          sourceType: "objectStorageTuple",
          namespaceName: config.namespace,
          bucketName: security.assetsBucket.name,
          objectName: config.nixosImageObject,
          sourceImageType: "QCOW2",
          operatingSystem: "Custom",
          operatingSystemVersion: "NixOS-aarch64",
        },
        freeformTags: tags,
      },
      { provider },
    );

    // Lookup OCI's global image capability schema so we can declare UEFI_64 firmware for ARM64 A1.Flex
    const globalSchemas = oci.core.getComputeGlobalImageCapabilitySchemasOutput(
      {},
      { provider },
    );

    const globalSchemaId = globalSchemas.apply((s) => {
      const first = s.computeGlobalImageCapabilitySchemas[0];
      if (!first) {
        throw new Error("Unable to locate OCI Compute Global Image Capability Schema");
      }
      return first.id;
    });

    const globalSchemaVersions = globalSchemaId.apply((schemaId) =>
      oci.core.getComputeGlobalImageCapabilitySchemasVersions(
        { computeGlobalImageCapabilitySchemaId: schemaId },
        { provider },
      ),
    );

    const latestSchemaVersionName = globalSchemaVersions.apply((v) => {
      const first = v.computeGlobalImageCapabilitySchemaVersions[0];
      if (!first) {
        throw new Error("Unable to locate OCI Compute Global Image Capability Schema version");
      }
      return first.name;
    });

    // Explicitly mark the custom NixOS image as UEFI_64 + PARAVIRTUALIZED (required for ARM64 A1.Flex)
    const imageCapabilities = new oci.core.ComputeImageCapabilitySchema(
      "cloudtop-nixos-image-capabilities",
      {
        compartmentId: config.compartmentOcid,
        computeGlobalImageCapabilitySchemaVersionName: latestSchemaVersionName,
        imageId: nixosImage.id,
        displayName: `${config.namePrefix}-nixos-uefi-caps`,
        schemaData: {
          "Compute.Firmware": JSON.stringify({
            descriptorType: "enumstring",
            source: "IMAGE",
            defaultValue: "UEFI_64",
            values: ["UEFI_64"],
          }),
          "Compute.LaunchMode": JSON.stringify({
            descriptorType: "enumstring",
            source: "IMAGE",
            defaultValue: "PARAVIRTUALIZED",
            values: ["PARAVIRTUALIZED"],
          }),
          "Storage.ParavirtualizedAttachmentVersion": JSON.stringify({
            descriptorType: "enumstring",
            source: "IMAGE",
            defaultValue: "2",
            values: ["2"],
          }),
        },
        freeformTags: tags,
      },
      { provider },
    );

    // Register VM.Standard.A1.Flex as a compatible shape for this custom NixOS image
    ampereShapeCompat = new oci.core.ShapeManagement(
      "cloudtop-nixos-shape-a1",
      {
        compartmentId: config.compartmentOcid,
        imageId: nixosImage.id,
        shapeName: AMPERE_SHAPE,
      },
      { provider, dependsOn: [imageCapabilities] },
    );
  }

  // Non-secret runtime wiring passed via OCI Instance Metadata (http://169.254.169.254/opc/v2/instance/metadata/)
  // Actual secrets (GitHub deploy key, Komodo tokens, restic passphrase) are fetched from OCI Vault via Instance Principal.
  const instanceDependsOn: pulumi.Resource[] = [security.instancePolicy];
  if (ampereShapeCompat) {
    instanceDependsOn.push(ampereShapeCompat);
  }

  const instance = new oci.core.Instance(
    "cloudtop-vm",
    {
      compartmentId: config.compartmentOcid,
      availabilityDomain,
      displayName: `${config.namePrefix}-vm`,
      shape: AMPERE_SHAPE,
      shapeConfig: {
        ocpus: config.ocpus,
        memoryInGbs: config.memoryGb,
      },
      sourceDetails: {
        sourceType: "image",
        sourceId: nixosImage ? nixosImage.id : "retained-existing-boot-volume",
        bootVolumeSizeInGbs: String(config.bootVolumeGb),
      },
      createVnicDetails: {
        subnetId: network.subnet.id,
        nsgIds: [network.nsg.id],
        // Use a FREE OCI Reserved Public IP attached below so the IP survives VM recreation
        assignPublicIp: "false",
        displayName: `${config.namePrefix}-vnic`,
        hostnameLabel: "cloudtop",
      },
      // Mark metadata containing SSH key comments, region, namespace, or OCIDs as Pulumi secrets
      // so public GitHub Actions preview/apply logs never reveal personal identifiers.
      metadata: {
        ssh_authorized_keys: pulumi.secret(config.sshPublicKey),
        cloudtop_github_repo: config.githubRepo,
        cloudtop_github_branch: config.githubBranch,
        cloudtop_region: pulumi.secret(config.region),
        cloudtop_compartment_id: pulumi.secret(config.compartmentOcid),
        cloudtop_vault_id: pulumi.secret(security.vault.id),
        cloudtop_assets_bucket: pulumi.secret(security.assetsBucket.name),
        cloudtop_namespace: pulumi.secret(config.namespace),
        cloudtop_data_device: DATA_VOLUME_DEVICE_PATH,
      },
      agentConfig: {
        areAllPluginsDisabled: true,
        isManagementDisabled: true,
        isMonitoringDisabled: true,
      },
      freeformTags: tags,
    },
    {
      provider,
      protect: config.protectCritical,
      dependsOn: instanceDependsOn,
      // Prevent accidental VM replacement when removing the bootstrap custom image or rolling it
      ignoreChanges: ["sourceDetails.sourceId"],
    },
  );

  // Attach a FREE OCI Reserved Public IP ($0/mo) to the instance's primary private IP
  // so your SSH/Remote-SSH endpoint never changes even if the VM is rebuilt.
  const primaryPrivateIps = oci.core.getPrivateIpsOutput(
    {
      subnetId: network.subnet.id,
      ipAddress: instance.privateIp,
    },
    { provider },
  );

  const primaryPrivateIpId = primaryPrivateIps.apply((res) => {
    const first = res.privateIps[0];
    if (!first) {
      throw new Error("Unable to locate primary private IP OCID for cloudtop instance");
    }
    return first.id;
  });

  const reservedPublicIp = new oci.core.PublicIp(
    "cloudtop-reserved-ip",
    {
      compartmentId: config.compartmentOcid,
      displayName: `${config.namePrefix}-reserved-ip`,
      lifetime: "RESERVED",
      privateIpId: primaryPrivateIpId,
      freeformTags: tags,
    },
    { provider, protect: config.protectCritical },
  );

  const volumeAttachment = new oci.core.VolumeAttachment(
    "cloudtop-data-attachment",
    {
      attachmentType: "paravirtualized",
      instanceId: instance.id,
      volumeId: dataVolume.id,
      device: DATA_VOLUME_DEVICE_PATH,
      displayName: `${config.namePrefix}-data-attachment`,
      isReadOnly: false,
      isShareable: false,
    },
    { provider },
  );

  return {
    availabilityDomain,
    dataVolume,
    nixosImage,
    instance,
    reservedPublicIp,
    volumeAttachment,
  };
}
