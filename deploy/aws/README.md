# AWS managed pilot

Use a dedicated account and a hosted controller with a separate persistent disk, TLS, backups and access policy. The AWS stack supplies a zero-capacity EC2 Auto Scaling group, CodeBuild project, private ECR, separate worker and build roles, recipe bucket, KMS-encrypted workspace bucket and Secrets Manager key reference. Supply the optional private database subnet group and security group together to create encrypted RDS PostgreSQL. Enable budget alarms before the pilot and limit the maximum capacity to the controller policy.

The template expects an existing controller IAM role, private subnets, restricted worker security group, controller HTTPS origin and pinned Linux amd64 AMI. Bake Node, Docker, Git, Cosign 2, the ECR Docker credential helper, a production Studio tree at `/opt/dev-studio`, the trusted public key at `/etc/devstudio/image.pub`, and the supplied systemd unit. Set up the `studio` user, Docker group and per-registry credential helper. Use encrypted, delete-on-termination scratch storage. Block metadata from job networks. Give the build and worker roles read access to the approved dependency mirrors. The CodeBuild project accepts only a generated Dockerfile with a checked recipe SHA-256. A private build network requires VPC configuration and the corresponding endpoints or controlled outbound access.

Validate `main.yaml` locally with `cfn-lint --regions us-east-1 --template deploy/aws/main.yaml`. Review a CloudFormation change set including IAM resources before deployment. The pilot controller uses the AWS CLI, crane, the ECR credential helper and Cosign, with credentials from the controller role. Configure a separate KMS signing key and minimum signing grants, or mount an approved key under `/run/secrets`. Use the hosted settings and pinned mirror map from the [Azure pilot](../azure/README.md), replacing the provider, pool and build sections in `DEVSTUDIO_MANAGED_CONFIG` with the following entries. Use stack output values and a matching region, account and AMI.

```json
{
  "provider": "aws",
  "pool": {
    "region": "us-east-1", "account": "123456789012", "group": "PoolName",
    "role": "WorkerRoleName", "imageId": "ami-0123456789abcdef0"
  },
  "build": {
    "region": "us-east-1", "account": "123456789012", "repository": "Repository",
    "project": "BuildProject", "recipeBucket": "RecipeBucket",
    "publicKey": "/etc/devstudio/image.pub", "signingKey": "/run/secrets/image.key"
  }
}
```

Provision a canonical base64-encoded 32-byte profile key in the empty `ProfileSecret` and pin its version. For S2, use the `ObjectsBucket`, `KmsKey`, `ProfileSecret` outputs and AWS region in `DEVSTUDIO_CLOUD_STORE_FILE`. The stack scopes object permissions to the default workspace. Set up the PostgreSQL schema and a least-privilege runtime account through the persistence migration before switching to RDS. Verify TLS with the regional RDS certificate chain.

The daemon obtains an IMDSv2 role session and signs a nonce-bound regional STS GetCallerIdentity request. The controller accepts only the configured account, worker role, current Auto Scaling group membership, pinned AMI, protected metadata options and fresh heartbeat. Worker session secrets stay on the host. The ECR build tag is immutable. A retry uses the same CodeBuild idempotency token, and the controller verifies the exported manifest digest, platform, signature and provenance before dispatch.

Run `node --import tsx --test tests/aws-managed-runtime.test.ts tests/managed-runtime.test.ts` for local doubles. For live acceptance follow the hosted cold/warm and recovery sequence, including a fresh EC2 pull, restart and object restore. Before removing a disposable stack, drain the worker group, stop the reconciler and build jobs, archive the evidence, and empty the disposable ECR and recipe bucket. Inventory retained KMS, Secrets Manager, S3 and RDS snapshots separately. Confirm no remaining instances, scratch volumes or worker interfaces. This template leaves durable recovery resources retained.
