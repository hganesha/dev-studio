targetScope = 'resourceGroup'

@description('Deploy in the recovery resource group, separate from disposable workers.')
param location string = resourceGroup().location
param controllerPrincipalId string
param vaultName string
param storageName string
param databaseServerName string
param databaseAdmin string
@secure()
param databaseAdminPassword string
param databaseSubnetId string
param postgresDnsZoneId string
param privateEndpointSubnetId string
param blobDnsZoneId string
param vaultDnsZoneId string
param containerName string = 'studio-default'
param databaseSku string = 'Standard_D2ds_v5'
@minValue(7)
@maxValue(35)
param backupDays int = 14

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_ZRS' }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    publicNetworkAccess: 'Disabled'
    encryption: { keySource: 'Microsoft.Storage', requireInfrastructureEncryption: true }
  }
}

resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: { enabled: true, days: backupDays }
    containerDeleteRetentionPolicy: { enabled: true, days: backupDays }
  }
}

resource objects 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: containerName
  properties: { publicAccess: 'None' }
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: vaultName
  location: location
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    accessPolicies: []
    enablePurgeProtection: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enableRbacAuthorization: true
    publicNetworkAccess: 'Disabled'
  }
}

resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: databaseServerName
  location: location
  sku: { name: databaseSku, tier: 'GeneralPurpose' }
  properties: {
    createMode: 'Default'
    version: '16'
    administratorLogin: databaseAdmin
    administratorLoginPassword: databaseAdminPassword
    storage: { storageSizeGB: 128, autoGrow: 'Enabled' }
    network: {
      delegatedSubnetResourceId: databaseSubnetId
      privateDnsZoneArmResourceId: postgresDnsZoneId
      publicNetworkAccess: 'Disabled'
    }
    backup: { backupRetentionDays: backupDays, geoRedundantBackup: 'Disabled' }
    authConfig: { passwordAuth: 'Enabled', activeDirectoryAuth: 'Disabled' }
  }
}
resource studioDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: postgres
  name: 'studio'
  properties: { charset: 'UTF8', collation: 'en_US.utf8' }
}

var connections = [
  { id: storage.id, name: 'blob', zone: blobDnsZoneId }
  { id: vault.id, name: 'vault', zone: vaultDnsZoneId }
]

resource endpoints 'Microsoft.Network/privateEndpoints@2024-05-01' = [for link in connections: {
  name: '${databaseServerName}-${link.name}'
  location: location
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: link.name
        properties: {
          privateLinkServiceId: link.id
          groupIds: [link.name]
        }
      }
    ]
  }
}]
resource dns 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = [for (link, index) in connections: {
  parent: endpoints[index]
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: link.name, properties: { privateDnsZoneId: link.zone } }
    ]
  }
}]

resource blobAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(objects.id, controllerPrincipalId, 'controller-objects')
  scope: objects
  properties: {
    principalId: controllerPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
  }
}

resource secretAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, controllerPrincipalId, 'controller-secrets')
  scope: vault
  properties: {
    principalId: controllerPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
  }
}

output postgresHost string = postgres.properties.fullyQualifiedDomainName
output database string = studioDb.name
output vaultHost string = vault.properties.vaultUri
output defaultWorkspace object = { provider: 'azure', account: storage.name, bucket: objects.name }
