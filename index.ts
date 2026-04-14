import * as pulumi from "@pulumi/pulumi";
import * as azure from "@pulumi/azure-native";
import * as k8s from "@pulumi/kubernetes";
import { deployIngress } from "./ingress";
import { configureNetworkPolicies } from "./networkPolicies";
import { configureRbac } from "./rbac";

const config = new pulumi.Config();
const location = config.get("location") ?? "westeurope";
const resourceGroupName = config.get("resourceGroupName") ?? "rg-acme-media-prod";
const hubVnetResourceId = config.require("hubVnetResourceId");
const subscriptionId = config.require("subscriptionId");
const postgresAdminUsername = config.get("postgresAdminUsername") ?? "acmeadmin";
const postgresAdminPassword = config.requireSecret("postgresAdminPassword");
const hubFirewallPrivateIp = config.get("hubFirewallPrivateIp") ?? "10.0.1.4";
const hubAcrResourceId =
  config.get("hubAcrResourceId") ??
  `/subscriptions/${subscriptionId}/resourceGroups/rg-acme-hub-prod/providers/Microsoft.ContainerRegistry/registries/acracmehubprod`;
const hubKeyVaultUri = config.get("hubKeyVaultUri") ?? "https://kv-acme-hub-prod.vault.azure.net/";
const opcoPlatformGroupObjectId = config.get("opcoPlatformGroupObjectId") ?? "11111111-1111-1111-1111-111111111111";
const opcoReadOnlyGroupObjectId = config.get("opcoReadOnlyGroupObjectId") ?? "22222222-2222-2222-2222-222222222222";
const namespaceUserGroupObjectIds = config.getObject<Record<string, string>>("namespaceUserGroupObjectIds") ?? {};

const tags = {
  workload: "acme-media",
  environment: "prod",
  managedBy: "pulumi",
};

const resourceGroup = new azure.resources.ResourceGroup("rg-acme-media-prod", {
  resourceGroupName,
  location,
  tags,
});

const vnet = new azure.network.VirtualNetwork("vnet-acme-media-prod", {
  resourceGroupName: resourceGroup.name,
  location,
  virtualNetworkName: "vnet-acme-media-prod",
  addressSpace: {
    addressPrefixes: ["10.6.0.0/16"],
  },
  tags,
});

type SubnetDefinition = {
  name: string;
  prefix: string;
  delegatedPostgres?: boolean;
  privateEndpoint?: boolean;
};

const subnetDefinitions: SubnetDefinition[] = [
  { name: "snet-aks-system", prefix: "10.6.0.0/22" },
  { name: "snet-aks-workload", prefix: "10.6.4.0/22" },
  { name: "snet-aks-gpu", prefix: "10.6.8.0/22" },
  { name: "snet-aks-highcpu", prefix: "10.6.12.0/22" },
  { name: "snet-databases", prefix: "10.6.16.0/24", delegatedPostgres: true },
  { name: "snet-private-endpoints", prefix: "10.6.17.0/24", privateEndpoint: true },
];

const subnets: Record<string, azure.network.Subnet> = {};
for (const subnet of subnetDefinitions) {
  subnets[subnet.name] = new azure.network.Subnet(subnet.name, {
    resourceGroupName: resourceGroup.name,
    virtualNetworkName: vnet.name,
    subnetName: subnet.name,
    addressPrefix: subnet.prefix,
    privateEndpointNetworkPolicies: subnet.privateEndpoint ? "Disabled" : "Enabled",
    delegations: subnet.delegatedPostgres
      ? [
          {
            name: "postgres-flex-delegation",
            serviceName: "Microsoft.DBforPostgreSQL/flexibleServers",
          } as any,
        ]
      : undefined,
  } as any);
}

new azure.network.VirtualNetworkPeering("peer-media-to-hub", {
  resourceGroupName: resourceGroup.name,
  virtualNetworkName: vnet.name,
  virtualNetworkPeeringName: "peer-media-to-hub",
  remoteVirtualNetwork: { id: hubVnetResourceId },
  allowForwardedTraffic: true,
  allowVirtualNetworkAccess: true,
  allowGatewayTransit: false,
  useRemoteGateways: false,
});

const aksCluster = new azure.containerservice.ManagedCluster("aks-acme-media-prod", {
  resourceGroupName: resourceGroup.name,
  location,
  resourceName: "aks-acme-media-prod",
  dnsPrefix: "aks-acme-media-prod",
  kubernetesVersion: "1.30.0",
  sku: {
    name: "Base",
    tier: "Standard",
  },
  identity: {
    type: "SystemAssigned",
  },
  apiServerAccessProfile: {
    enablePrivateCluster: true,
    enablePrivateClusterPublicFQDN: false,
  },
  oidcIssuerProfile: {
    enabled: true,
  },
  workloadIdentityProfile: {
    enabled: true,
  },
  networkProfile: {
    networkPlugin: "azure",
    networkPluginMode: "overlay",
    networkPolicy: "azure",
    loadBalancerSku: "standard",
  },
  aadProfile: {
    managed: true,
    enableAzureRBAC: true,
  },
  agentPoolProfiles: [
    {
      name: "system",
      mode: "System",
      count: 2,
      vmSize: "Standard_D4s_v5",
      maxPods: 250,
      enableAutoScaling: true,
      minCount: 2,
      maxCount: 5,
      osType: "Linux",
      osSKU: "AzureLinux",
      type: "VirtualMachineScaleSets",
      vnetSubnetID: subnets["snet-aks-system"].id,
      nodeLabels: { workload: "system" },
    },
    {
      name: "workload",
      mode: "User",
      count: 3,
      vmSize: "Standard_D8s_v5",
      maxPods: 250,
      enableAutoScaling: true,
      minCount: 3,
      maxCount: 10,
      osType: "Linux",
      osSKU: "AzureLinux",
      type: "VirtualMachineScaleSets",
      vnetSubnetID: subnets["snet-aks-workload"].id,
      nodeLabels: { workload: "general" },
    },
  ],
  disableLocalAccounts: true,
  autoUpgradeProfile: {
    upgradeChannel: "stable",
  },
  securityProfile: {
    workloadIdentity: { enabled: true },
    defender: { securityMonitoring: { enabled: true } },
  },
  tags,
} as any);

const gpuPool = new azure.containerservice.AgentPool("aks-media-gpu", {
  resourceGroupName: resourceGroup.name,
  resourceName: aksCluster.name,
  agentPoolName: "gpu",
  mode: "User",
  count: 1,
  vmSize: "Standard_NC6s_v3",
  enableAutoScaling: true,
  minCount: 1,
  maxCount: 3,
  osType: "Linux",
  osSKU: "AzureLinux",
  type: "VirtualMachineScaleSets",
  vnetSubnetID: subnets["snet-aks-gpu"].id,
  nodeLabels: { workload: "gpu" },
  nodeTaints: ["workload=gpu:NoSchedule"],
} as any);

const highCpuPool = new azure.containerservice.AgentPool("aks-media-highcpu", {
  resourceGroupName: resourceGroup.name,
  resourceName: aksCluster.name,
  agentPoolName: "highcpu",
  mode: "User",
  count: 2,
  vmSize: "Standard_F16s_v2",
  enableAutoScaling: true,
  minCount: 2,
  maxCount: 6,
  osType: "Linux",
  osSKU: "AzureLinux",
  type: "VirtualMachineScaleSets",
  vnetSubnetID: subnets["snet-aks-highcpu"].id,
  nodeLabels: { workload: "highcpu" },
  nodeTaints: ["workload=highcpu:NoSchedule"],
} as any);

const postgresPrivateDnsZone = new azure.network.PrivateZone("privatelink-postgres", {
  resourceGroupName: resourceGroup.name,
  privateZoneName: "privatelink.postgres.database.azure.com",
  location: "global",
  tags,
});

new azure.network.VirtualNetworkLink("postgres-dns-vnet-link", {
  resourceGroupName: resourceGroup.name,
  privateZoneName: postgresPrivateDnsZone.name,
  virtualNetworkLinkName: "postgres-dns-vnet-link",
  registrationEnabled: false,
  virtualNetwork: { id: vnet.id },
});

const postgresServers = [
  "psql-acme-media-streaming-prod",
  "psql-acme-media-ad-prod",
  "psql-acme-media-reco-prod",
].map((serverName) =>
  new azure.dbforpostgresql.Server(serverName, {
    resourceGroupName: resourceGroup.name,
    serverName,
    location,
    version: "15",
    administratorLogin: postgresAdminUsername,
    administratorLoginPassword: postgresAdminPassword,
    delegatedSubnetArguments: {
      subnetArmResourceId: subnets["snet-databases"].id,
    },
    privateDnsZoneArguments: {
      privateDnsZoneArmResourceId: postgresPrivateDnsZone.id,
    },
    backup: {
      backupRetentionDays: 30,
      geoRedundantBackup: "Enabled",
    },
    highAvailability: {
      mode: "ZoneRedundant",
    },
    createMode: "Create",
    network: {
      publicNetworkAccess: "Disabled",
    },
    storage: {
      storageSizeGB: 512,
      autoGrow: "Enabled",
    },
    sku: {
      name: "Standard_D4s_v3",
      tier: "GeneralPurpose",
    },
    tags,
  } as any),
);

const cosmosAccounts = [
  "cosmos-acme-media-cms-prod",
  "cosmos-acme-media-workflow-prod",
].map((accountName) =>
  new azure.documentdb.DatabaseAccount(accountName, {
    accountName,
    resourceGroupName: resourceGroup.name,
    location,
    locations: [{ locationName: location, failoverPriority: 0 }],
    databaseAccountOfferType: "Standard",
    kind: "MongoDB",
    capabilities: [{ name: "EnableMongo" }],
    publicNetworkAccess: "Disabled",
    isVirtualNetworkFilterEnabled: true,
    ipRules: [],
    minimalTlsVersion: "Tls12",
    tags,
  } as any),
);

const redisClusters = [
  "redis-acme-media-streaming-prod",
  "redis-acme-media-reco-prod",
].map((clusterName) =>
  new azure.cache.RedisEnterprise(clusterName, {
    clusterName,
    resourceGroupName: resourceGroup.name,
    location,
    minimumTlsVersion: "1.2",
    sku: {
      name: "Enterprise_E10",
      capacity: 2,
    },
    tags,
  } as any),
);

redisClusters.forEach((cluster, idx) => {
  const logicalName = idx === 0 ? "redis-streaming-db" : "redis-reco-db";
  new azure.cache.Database(logicalName, {
    resourceGroupName: resourceGroup.name,
    clusterName: cluster.name,
    databaseName: "default",
    clientProtocol: "Encrypted",
    clusteringPolicy: "OSSCluster",
    evictionPolicy: "VolatileLRU",
    modules: [],
    port: 10000,
  } as any);
});

const managedIdentityNames = [
  "id-acme-media-cms",
  "id-acme-media-streaming",
  "id-acme-media-ad",
  "id-acme-media-recommendation",
  "id-acme-media-workflow",
  "id-acme-media-publishing",
  "id-acme-media-drm",
];

const namespaceIdentities = managedIdentityNames.map(
  (name) =>
    new azure.managedidentity.UserAssignedIdentity(name, {
      resourceGroupName: resourceGroup.name,
      location,
      resourceName: name,
      tags,
    }),
);

const kubeconfig = pulumi
  .all([resourceGroup.name, aksCluster.name])
  .apply(([rg, clusterName]) =>
    azure.containerservice.listManagedClusterUserCredentialsOutput({
      resourceGroupName: rg,
      resourceName: clusterName,
    }).kubeconfigs[0].value.apply((enc) => Buffer.from(enc, "base64").toString()),
  );

const k8sProvider = new k8s.Provider("aks-provider", {
  kubeconfig,
}, { dependsOn: [gpuPool, highCpuPool] });

const namespaces = [
  "cms",
  "streaming",
  "ad-platform",
  "recommendation",
  "content-workflow",
  "publishing",
  "drm",
];
const databasePrivateEndpointCidrs = ["10.6.17.0/24"];
const databaseEgressPorts = [5432, 443, 10000];

for (const ns of namespaces) {
  new k8s.core.v1.Namespace(ns, {
    metadata: {
      name: ns,
      labels: {
        "acme.media/namespace": ns,
      },
    },
  }, { provider: k8sProvider });
}

configureNetworkPolicies({
  provider: k8sProvider,
  namespaces,
  databasePrivateEndpointCidrs,
  databaseEgressPorts,
  hubFirewallPrivateIp,
});

deployIngress({
  provider: k8sProvider,
  keyVaultUri: hubKeyVaultUri,
});

configureRbac({
  resourceGroupId: resourceGroup.id,
  aksClusterId: aksCluster.id,
  aksKubeletObjectId: aksCluster.identityProfile.apply((identityProfile) => identityProfile?.kubeletidentity?.objectId ?? ""),
  namespaces,
  opcoPlatformGroupObjectId,
  opcoReadOnlyGroupObjectId,
  namespaceUserGroupObjectIds,
  hubAcrResourceId,
});

new k8s.apps.v1.StatefulSet("clickhouse-statefulset", {
  metadata: {
    name: "clickhouse",
    namespace: "ad-platform",
    labels: { app: "clickhouse" },
  },
  spec: {
    serviceName: "clickhouse",
    replicas: 3,
    selector: { matchLabels: { app: "clickhouse" } },
    template: {
      metadata: { labels: { app: "clickhouse" } },
      spec: {
        containers: [
          {
            name: "clickhouse",
            image: "clickhouse/clickhouse-server:24.8",
            ports: [{ name: "http", containerPort: 8123 }, { name: "native", containerPort: 9000 }],
            resources: {
              requests: { cpu: "2000m", memory: "4Gi" },
              limits: { cpu: "4000m", memory: "8Gi" },
            },
            volumeMounts: [{ name: "data", mountPath: "/var/lib/clickhouse" }],
          },
        ],
        nodeSelector: {
          workload: "general",
        },
      },
    },
    volumeClaimTemplates: [
      {
        metadata: { name: "data" },
        spec: {
          accessModes: ["ReadWriteOnce"],
          resources: { requests: { storage: "200Gi" } },
        },
      },
    ],
  },
}, { provider: k8sProvider });

export const mediaVnetId = vnet.id;
export const mediaAksName = aksCluster.name;
export const postgresServerNames = postgresServers.map((s) => s.name);
export const cosmosAccountNames = cosmosAccounts.map((c) => c.name);
export const redisClusterNames = redisClusters.map((r) => r.name);
export const workloadIdentities = namespaceIdentities.map((mi) => mi.name);
export const sqlServerProvisioning = "SQL Server 2019 remains external (on-prem or IaaS) and is intentionally not provisioned by this stack.";
export const targetSubscription = subscriptionId;
