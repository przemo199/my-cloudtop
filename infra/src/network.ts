import * as oci from "@pulumi/oci";
import * as pulumi from "@pulumi/pulumi";
import type { InfraConfig } from "./config.ts";

export interface NetworkResources {
  vcn: oci.core.Vcn;
  internetGateway: oci.core.InternetGateway;
  routeTable: oci.core.RouteTable;
  subnet: oci.core.Subnet;
  nsg: oci.core.NetworkSecurityGroup;
}

export function createNetwork(config: InfraConfig, provider: oci.Provider): NetworkResources {
  const opts = { provider };
  const tags = {
    "managed-by": "pulumi",
    project: config.namePrefix,
  };

  const vcn = new oci.core.Vcn(
    "cloudtop-vcn",
    {
      compartmentId: config.compartmentOcid,
      cidrBlocks: ["10.0.0.0/16"],
      displayName: `${config.namePrefix}-vcn`,
      dnsLabel: "cloudtop",
      freeformTags: tags,
    },
    opts,
  );

  const internetGateway = new oci.core.InternetGateway(
    "cloudtop-igw",
    {
      compartmentId: config.compartmentOcid,
      vcnId: vcn.id,
      displayName: `${config.namePrefix}-igw`,
      enabled: true,
      freeformTags: tags,
    },
    opts,
  );

  const routeTable = new oci.core.RouteTable(
    "cloudtop-rt",
    {
      compartmentId: config.compartmentOcid,
      vcnId: vcn.id,
      displayName: `${config.namePrefix}-public-rt`,
      routeRules: [
        {
          networkEntityId: internetGateway.id,
          destination: "0.0.0.0/0",
          destinationType: "CIDR_BLOCK",
          description: "Default outbound route via Internet Gateway",
        },
      ],
      freeformTags: tags,
    },
    opts,
  );

  // Empty security list — actual firewall rules live in the NSG attached to the VNIC
  // so adding future rules (Tailscale/Caddy/etc.) is clean and isolated.
  const emptySecurityList = new oci.core.SecurityList(
    "cloudtop-empty-sl",
    {
      compartmentId: config.compartmentOcid,
      vcnId: vcn.id,
      displayName: `${config.namePrefix}-empty-sl`,
      egressSecurityRules: [],
      ingressSecurityRules: [],
      freeformTags: tags,
    },
    opts,
  );

  const subnet = new oci.core.Subnet(
    "cloudtop-public-subnet",
    {
      compartmentId: config.compartmentOcid,
      vcnId: vcn.id,
      cidrBlock: "10.0.1.0/24",
      displayName: `${config.namePrefix}-public-subnet`,
      dnsLabel: "public",
      routeTableId: routeTable.id,
      securityListIds: [emptySecurityList.id],
      prohibitPublicIpOnVnic: false,
      freeformTags: tags,
    },
    opts,
  );

  const nsg = new oci.core.NetworkSecurityGroup(
    "cloudtop-nsg",
    {
      compartmentId: config.compartmentOcid,
      vcnId: vcn.id,
      displayName: `${config.namePrefix}-nsg`,
      freeformTags: tags,
    },
    opts,
  );

  // Unrestricted outbound (needed for t3 up tunnel, GitHub pull-sync, Nix cache, Docker pulls, OCI APIs)
  new oci.core.NetworkSecurityGroupSecurityRule(
    "cloudtop-nsg-egress-all",
    {
      networkSecurityGroupId: nsg.id,
      direction: "EGRESS",
      protocol: "all",
      destination: "0.0.0.0/0",
      destinationType: "CIDR_BLOCK",
      description: "Allow all outbound traffic",
    },
    opts,
  );

  // Hardened key-only SSH ingress (TCP 22)
  new oci.core.NetworkSecurityGroupSecurityRule(
    "cloudtop-nsg-ingress-ssh",
    {
      networkSecurityGroupId: nsg.id,
      direction: "INGRESS",
      protocol: "6", // TCP
      // Marked secret so personal home IP CIDRs (<IP>/32) never appear in public CI preview/apply logs
      source: pulumi.secret(config.sshAllowedCidr),
      sourceType: "CIDR_BLOCK",
      tcpOptions: {
        destinationPortRange: {
          min: 22,
          max: 22,
        },
      },
      description: "SSH access (key-only + fail2ban enforced on host)",
    },
    opts,
  );

  // Required for Path MTU Discovery (prevents silent TLS/SSH/Mosh hangs over links with MTU < 1500)
  new oci.core.NetworkSecurityGroupSecurityRule(
    "cloudtop-nsg-ingress-icmp-pmtu",
    {
      networkSecurityGroupId: nsg.id,
      direction: "INGRESS",
      protocol: "1", // ICMP
      source: "0.0.0.0/0",
      sourceType: "CIDR_BLOCK",
      icmpOptions: {
        type: 3,
        code: 4,
      },
      description: "ICMP Destination Unreachable (Fragmentation Needed) for Path MTU Discovery",
    },
    opts,
  );

  // Standard OCI VCN internal ICMP Type 3 (Destination Unreachable)
  new oci.core.NetworkSecurityGroupSecurityRule(
    "cloudtop-nsg-ingress-icmp-vcn",
    {
      networkSecurityGroupId: nsg.id,
      direction: "INGRESS",
      protocol: "1", // ICMP
      source: "10.0.0.0/16",
      sourceType: "CIDR_BLOCK",
      icmpOptions: {
        type: 3,
      },
      description: "ICMP Destination Unreachable inside VCN",
    },
    opts,
  );

  // Optional Mosh UDP ports for mobile-resilient SSH sessions
  if (config.enableMosh) {
    new oci.core.NetworkSecurityGroupSecurityRule(
      "cloudtop-nsg-ingress-mosh",
      {
        networkSecurityGroupId: nsg.id,
        direction: "INGRESS",
        protocol: "17", // UDP
        source: pulumi.secret(config.sshAllowedCidr),
        sourceType: "CIDR_BLOCK",
        udpOptions: {
          destinationPortRange: {
            min: 60000,
            max: 60010,
          },
        },
        description: "Mosh UDP ports for roaming mobile terminal sessions",
      },
      opts,
    );
  }

  // Optional HTTP/HTTPS ingress (disabled by default until hosting public web apps via Ferron)
  if (config.exposeWeb) {
    new oci.core.NetworkSecurityGroupSecurityRule(
      "cloudtop-nsg-ingress-http",
      {
        networkSecurityGroupId: nsg.id,
        direction: "INGRESS",
        protocol: "6", // TCP
        source: "0.0.0.0/0",
        sourceType: "CIDR_BLOCK",
        tcpOptions: {
          destinationPortRange: { min: 80, max: 80 },
        },
        description: "Public HTTP (ACME/redirect or port-80 preview)",
      },
      opts,
    );

    new oci.core.NetworkSecurityGroupSecurityRule(
      "cloudtop-nsg-ingress-https",
      {
        networkSecurityGroupId: nsg.id,
        direction: "INGRESS",
        protocol: "6", // TCP
        source: "0.0.0.0/0",
        sourceType: "CIDR_BLOCK",
        tcpOptions: {
          destinationPortRange: { min: 443, max: 443 },
        },
        description: "Public HTTPS",
      },
      opts,
    );
  }

  // Optional direct IP+port HTTP ingress (TCP 8080-8099) for apps hosted via Ferron before attaching a custom domain
  if (config.exposeAppPorts) {
    new oci.core.NetworkSecurityGroupSecurityRule(
      "cloudtop-nsg-ingress-app-ports",
      {
        networkSecurityGroupId: nsg.id,
        direction: "INGRESS",
        protocol: "6", // TCP
        source: "0.0.0.0/0",
        sourceType: "CIDR_BLOCK",
        tcpOptions: {
          destinationPortRange: { min: 8080, max: 8099 },
        },
        description: "Public Ferron HTTP app ports (IP+port hosting without a custom domain)",
      },
      opts,
    );
  }

  return { vcn, internetGateway, routeTable, subnet, nsg };
}
