# acme-infra-media

Pulumi TypeScript infrastructure for the Acme Media spoke.

## Provisioned scope

- Resource group: `rg-acme-media-prod`
- Spoke VNet: `vnet-acme-media-prod` (`10.6.0.0/16`)
- Subnets:
  - `snet-aks-system` (`10.6.0.0/22`)
  - `snet-aks-workload` (`10.6.4.0/22`)
  - `snet-aks-gpu` (`10.6.8.0/22`)
  - `snet-aks-highcpu` (`10.6.12.0/22`)
  - `snet-databases` (`10.6.16.0/24`)
  - `snet-private-endpoints` (`10.6.17.0/24`)
- VNet peering from media spoke to hub VNet (`acme-infra-hub`)
- AKS: `aks-acme-media-prod`
  - Kubernetes `1.30`
  - Azure CNI Overlay
  - Workload Identity + OIDC
  - Azure Linux node OS
  - Pools:
    - system: `Standard_D4s_v5` autoscale `2-5`
    - workload: `Standard_D8s_v5` autoscale `3-10`
    - gpu: `Standard_NC6s_v3` autoscale `1-3` (taint `workload=gpu`)
    - highcpu: `Standard_F16s_v2` autoscale `2-6` (taint `workload=highcpu`)
- Namespaces:
  - `cms`
  - `streaming`
  - `ad-platform`
  - `recommendation`
  - `content-workflow`
  - `publishing`
  - `drm`
- Datastores:
  - PostgreSQL Flexible Servers:
    - `psql-acme-media-streaming-prod`
    - `psql-acme-media-ad-prod`
    - `psql-acme-media-reco-prod`
  - Cosmos DB (MongoDB API):
    - `cosmos-acme-media-cms-prod`
    - `cosmos-acme-media-workflow-prod`
  - Redis Enterprise:
    - `redis-acme-media-streaming-prod`
    - `redis-acme-media-reco-prod`
  - ClickHouse StatefulSet in AKS (`ad-platform` namespace)
- Managed identities (one per namespace):
  - `id-acme-media-cms`
  - `id-acme-media-streaming`
  - `id-acme-media-ad`
  - `id-acme-media-recommendation`
  - `id-acme-media-workflow`
  - `id-acme-media-publishing`
  - `id-acme-media-drm`
- SQL Server 2019 for DRM is documented as external and not provisioned by this stack.

## Security defaults

- AKS private API endpoint enabled.
- AKS local accounts disabled; Azure RBAC enabled.
- Workload Identity enabled.
- PostgreSQL public network access disabled.
- Cosmos DB public network access disabled.
- TLS minimums set on managed data services.

## Prerequisites

- Pulumi CLI
- Node.js 20+
- Azure credentials with access to create:
  - Resource groups
  - VNets/subnets/peerings/private DNS
  - AKS and node pools
  - PostgreSQL Flexible Server
  - Cosmos DB
  - Redis Enterprise
  - Managed identities
  - Role assignments (if added later)

## Configure

```bash
pulumi stack init dev
pulumi config set acme-infra-media:subscriptionId <subscription-id>
pulumi config set acme-infra-media:hubVnetResourceId <hub-vnet-resource-id>
pulumi config set acme-infra-media:postgresAdminPassword --secret <strong-password>
```

## Validate

```bash
npm install
npx tsc --noEmit
pulumi preview
```

## State Management

This repository stores Pulumi state in Azure Blob Storage using:

```yaml
backend:
  url: azblob://pulumi-state
```

Initial backend provisioning is managed in `epam-acme-corp/acme-infra-bootstrap`.

Set this environment variable in local shells and CI:

```bash
export AZURE_STORAGE_ACCOUNT=stacmestateprod
```
