targetScope = 'resourceGroup'

@description('Dedicated pilot network with outbound access to Studio, ACR and approved mirrors.')
param workerSubnetId string
@description('Immutable Azure Compute Gallery image version with the Docker runner service installed.')
param workerImageVersion string
param sshPublicKey string
param adminUsername string
param controllerOrigin string
@minLength(5)
@maxLength(50)
param registryName string
param poolName string = 'studio-workers'
param vmSize string = 'Standard_D4s_v5'
param location string = resourceGroup().location
@description('Provisioner identity on the H3 controller.')
param provisionerPrincipalId string
@description('Distinct builder managed identity on the H3 controller.')
param builderPrincipalId string
@description('Workspace for managed build and registry health logs.')
param logAnalyticsWorkspaceId string
@description('Optional dedicated ACR Tasks agent pool subnet with approved mirror routes.')
param buildSubnetId string = ''

var tags = { owner: 'dev-studio', pool: poolName }
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: registryName
  location: location
  sku: { name: 'Premium' }
  tags: tags
  properties: {
    adminUserEnabled: false
    policies: {
      retentionPolicy: {
        days: 30
        status: 'enabled'
      }
    }
  }
}

resource buildAgents 'Microsoft.ContainerRegistry/registries/agentPools@2019-06-01-preview' = if (!empty(buildSubnetId)) {
  name: 'privatebuild'
  parent: registry
  location: location
  properties: {
    count: 1
    tier: 'S2'
    os: 'Linux'
    virtualNetworkSubnetResourceId: buildSubnetId
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'studio-registry-audit'
  scope: registry
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logs: [
      { categoryGroup: 'allLogs', enabled: true }
    ]
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}

resource workers 'Microsoft.Compute/virtualMachineScaleSets@2024-07-01' = {
  name: poolName
  location: location
  tags: tags
  sku: { name: vmSize, tier: 'Standard', capacity: 0 }
  identity: { type: 'SystemAssigned' }
  properties: {
    orchestrationMode: 'Uniform'
    overprovision: false
    upgradePolicy: { mode: 'Manual' }
    virtualMachineProfile: {
      osProfile: {
        adminUsername: adminUsername
        computerNamePrefix: 'studio'
        customData: base64(format('#cloud-config\nwrite_files:\n  - path: /etc/devstudio/azure.env\n    content: |\n      DEVSTUDIO_PUBLIC_ORIGIN={0}\n      DEVSTUDIO_ACR={1}\nruncmd:\n  - [systemctl, enable, --now, devstudio-azure-worker.service]\n', controllerOrigin, registryName))
        linuxConfiguration: {
          disablePasswordAuthentication: true
          ssh: {
            publicKeys: [
              { path: '/home/${adminUsername}/.ssh/authorized_keys', keyData: sshPublicKey }
            ]
          }
        }
      }
      storageProfile: {
        imageReference: { id: workerImageVersion }
        osDisk: {
          createOption: 'FromImage'
          deleteOption: 'Delete'
          managedDisk: { storageAccountType: 'Premium_LRS' }
        }
      }
      networkProfile: {
        networkInterfaceConfigurations: [
          {
            name: 'worker'
            properties: {
              primary: true
              ipConfigurations: [
                {
                  name: 'private'
                  properties: { subnet: { id: workerSubnetId } }
                }
              ]
            }
          }
        ]
      }
    }
  }
}

// The workers can pull environment images. Only the builder can queue and sign builds.
resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, workers.id, 'pull')
  scope: registry
  properties: {
    principalId: workers.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  }
}

resource builder 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, builderPrincipalId, 'build')
  scope: registry
  properties: {
    principalId: builderPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b24988ac-6180-42a0-ab88-20f7382dd24c')
  }
}

resource provisioner 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(workers.id, provisionerPrincipalId, 'scale')
  scope: workers
  properties: {
    principalId: provisionerPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '9980e02c-c2be-4d73-94e8-173b1dc7cf3c')
  }
}

output registryHost string = registry.properties.loginServer
output scaleSetId string = workers.id
output workerPrincipalId string = workers.identity.principalId
