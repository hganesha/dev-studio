# Kubernetes batch qualification

This opt-in command runs one non-interactive check in a temporary Linux Job. The default Studio scheduler keeps Kubernetes unavailable. Interactive harnesses, key forwarding, read-only source, GPU workloads, model egress, service containers and automatic node replacement remain outside this batch path.

## Prepare a dedicated environment

Review [batch-namespace.yaml](batch-namespace.yaml) with the cluster operator. It describes a dedicated namespace with restricted admission, one default-deny network policy and an aggregate quota. Use a separate namespace for each trust boundary. Disable automatic sidecar injection and credentials mounted by admission plugins. The namespace must contain only Studio batch workloads because the operator can exec into pods there.

Verify the cluster's network plugin actually rejects ingress and egress, including access to node and cloud metadata services. Check admission and namespace resource quotas separately. Studio reads the namespace label and sole NetworkPolicy before each exec. These checks cannot prove packet filtering or detect external policies that grant access. Leave `networkPolicyQualified` unset until the operator has tested these controls. Review the Kubernetes documentation on [network policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/) and [restricted pod security](https://kubernetes.io/docs/concepts/security/pod-security-standards/).

Use a trusted, preconfigured kubectl context. Scope its identity to get the chosen Namespace, list NetworkPolicies, get and list Pods, create Pod exec sessions, and create, list, get, watch and delete Jobs in that namespace. Keep namespace and policy management separate. The execution pod gets no service account token. Give nodes permission to pull the preapproved image. It must have a single-platform digest, support UID 10001 and contain sh, sleep, base64, sha256sum, Git and the tools under test. Runtimes that report a different image ID from the pinned digest fail closed.

## Run an approved batch

Create an operator-controlled JSON file outside the checkout. Replace the context, image digest and 40-character commit with approved values.

```json
{
  "context": "batch-sandbox",
  "namespace": "studio-batch",
  "architecture": "amd64",
  "networkPolicyQualified": true,
  "image": "registry.example.com/studio/ci@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "commit": "0000000000000000000000000000000000000000",
  "deadlineSeconds": 600,
  "cpu": 1,
  "memoryGB": 2,
  "diskGB": 4
}
```

Only the explicit command below submits work. Keep secrets out of the arguments and repository. The entire pinned Git history travels to the pod over the Kubernetes API. The checkout must be clean and its Git bundle must fit 16 MiB. The process receives no custom environment variables. The network is closed, so the image or checkout must contain all dependencies.

```sh
node --import tsx scripts/kubernetes-batch.ts --run /secure/batch.json /work/verified -- node --test
```

The adapter creates a bounded [Job](https://kubernetes.io/docs/concepts/workloads/controllers/job/), polls for its owned pod, confirms the image and isolation settings, verifies the bundle digest and checks out the expected commit. It runs the requested command using [kubectl exec](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_exec/). The CLI exit code reports the command outcome. The Job holds the temporary workspace during execution and checkpointing. Its status alone does not indicate whether the check passed.

The CLI prints buffered output and a JSON summary containing a local CAS reference to the resulting binary diff. The source checkout is unchanged. Treat output and patches as untrusted. Job deletion runs on success, failure and cancellation. A replaced or missing pod stops the attempt and may lose the unsaved patch. A failed deletion reports the generated Job name for operator cleanup. An active deadline and a five-minute TTL after completion limit abandoned resources.

Run the local contract tests with `node --import tsx --test tests/kubernetes-batch.test.ts`. They use a simulated Kubernetes API and a disposable Git checkout. Live admission, registry pulls, network isolation, eviction and cleanup still require a dedicated test cluster.
