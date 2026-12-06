import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { sha256 } from "../packages/common/canonical.ts";
import { CodeBuildBuilder } from "../adapters/cloud-aws/build.ts";
import { AutoScalingPool } from "../adapters/cloud-aws/pool.ts";
import { awsInstanceProof, verifyAwsProof } from "../adapters/cloud-aws/identity.ts";
import { Builds } from "../packages/managed-runtime/builds.ts";

const account = "123456789012", region = "us-east-1", role = "StudioWorker";
const config = { account, region, role, group: "pilot", imageId: "ami-0123456789abcdef0" };
const id = "i-0123456789abcdef0";
const result = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });

test("EC2 enrollment binds a nonce to a regional STS request and checks the instance profile, account and timestamp", async () => {
  const now = new Date("2026-01-01T01:02:03Z");
  const imds: typeof fetch = async (input, opts) => {
    const url = String(input);
    assert.ok(url.startsWith("http://169.254.169.254/latest/"));
    if (url.endsWith("api/token")) {
      assert.equal(opts?.method, "PUT");
      return new Response("metadata-ticket");
    }
    assert.equal(new Headers(opts?.headers).get("X-aws-ec2-metadata-token"), "metadata-ticket");
    if (url.endsWith("credentials/")) return new Response(role);
    return Response.json({ Code: "Success", SecretAccessKey: "synthetic-worker-secret", AccessKeyId: "ASIA0123456789ABCD01", Token: "syntheticSession" });
  };
  const nonce = "1234567890";
  const proof = await awsInstanceProof(region, nonce, imds, now);
  assert.ok(!proof.includes("synthetic-worker-secret"));
  assert.notEqual(JSON.parse(proof).signature, JSON.parse(await awsInstanceProof(region, "1234567891", imds, now)).signature);
  const sts: typeof fetch = async (input, opts) => {
    assert.equal(input, "https://sts.us-east-1.amazonaws.com/");
    const headers = new Headers(opts?.headers);
    assert.equal(headers.get("x-devstudio-nonce"), nonce);
    assert.match(headers.get("authorization")!, /SignedHeaders=host;x-amz-date;x-amz-security-token;x-devstudio-nonce/);
    assert.equal(opts?.body, "Action=GetCallerIdentity&Version=2011-06-15");
    return new Response("<Arn>arn:aws:sts::" + account + ":assumed-role/" + role + "/" + id + "</Arn>");
  };
  assert.equal((await verifyAwsProof(config, proof, nonce, sts, now.getTime()))?.vmId, id);
  assert.equal(await verifyAwsProof({ ...config, role: "Different" }, proof, nonce, sts, now.getTime()), undefined);
  assert.equal(await verifyAwsProof({ ...config, account: "000000000000" }, proof, nonce, sts, now.getTime()), undefined);
  assert.equal(await verifyAwsProof(config, proof, nonce, sts, now.getTime() + 90_000), undefined);
});

test("Auto Scaling checks the actual AMI and IMDSv2 controls before accepting a running instance", async () => {
  let hopLimit = 1;
  const operations: string[][] = [];
  const driver = new AutoScalingPool(config, async (_, args) => {
    operations.push(args);
    if (args[1] === "describe-auto-scaling-groups") return result({ AutoScalingGroups: [{
      AutoScalingGroupARN: "arn:aws:autoscaling:us-east-1:" + account + ":autoScalingGroup:group",
      DesiredCapacity: 1, Instances: [{ InstanceId: id, LifecycleState: "InService", HealthStatus: "Healthy" }],
    }] });
    if (args[1] === "describe-instances") return result({ Reservations: [{ Instances: [{ InstanceId: id,
      ImageId: config.imageId, State: { Name: "running" }, LaunchTime: new Date().toISOString(),
      MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: hopLimit },
    }] }] });
    return result({});
  });
  await driver.scale(1);
  assert.equal((await driver.observe()).instances[0].state, "ready");
  hopLimit = 2;
  assert.equal((await driver.observe()).instances[0].state, "failed");
  await driver.remove([id]);
  assert.ok(operations.at(-1)!.includes("--should-decrement-desired-capacity"));
  assert.ok(operations.at(-1)!.includes(id));
});

test("CodeBuild retries a lost submission with the same token, and ECR admission checks signed provenance and digest", async () => {
  const recipe = "FROM approved.example/base@sha256:" + "3".repeat(64);
  const request = { key: "a".repeat(64), environmentDigest: "sha256:" + "b".repeat(64), recipe, recipeDigest: "sha256:" + sha256(recipe),
    platform: { os: "linux", architecture: "amd64" } as const };
  const digest = "sha256:" + "d".repeat(64), buildId = "project:0001", logRef = "https://logs.example/build";
  let submitted = false, signed = false, mismatch = false, path = "", stopped = false;
  const start: string[][] = [];
  const driver = new CodeBuildBuilder({ account, region, project: "project", recipeBucket: "recipes", repository: "env",
    signingKey: "private", publicKey: "public" }, async (cmd, args) => {
    if (cmd === "crane") return result(request.platform);
    if (cmd === "cosign") {
      if (args[0] === "sign") {
        signed = true;
        assert.ok(args.includes("recipe=" + request.recipeDigest));
        assert.ok(args.includes("buildId=" + buildId));
        return result({});
      }
      return { ...result([{ optional: { buildId, logRef } }]), code: signed ? 0 : 1 };
    }
    if (args[1] === "put-object") {
      path = args[args.indexOf("--body") + 1];
      assert.equal(readFileSync(path, "utf8"), recipe);
      return result({});
    }
    if (args[1] === "start-build") {
      start.push(args);
      if (start.length === 1) return { code: 1, stdout: "", stderr: "response lost" };
      submitted = true;
      return result({ build: { id: buildId } });
    }
    if (args[1] === "batch-get-builds") return result({ builds: [{ id: buildId, projectName: "project", buildStatus: "SUCCEEDED",
      startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-01T00:10:00Z", logs: { deepLink: logRef },
      exportedEnvironmentVariables: [{ name: "IMAGE_DIGEST", value: mismatch ? "incorrect" : digest }] }] });
    if (args[1] === "describe-images") return submitted ? result({ imageDetails: [{ imageTags: [request.key], imageDigest: digest,
      imageManifestMediaType: "application/vnd.oci.image.manifest.v1+json", imagePushedAt: new Date().toISOString() }] }) :
      { code: 1, stdout: "", stderr: "ImageNotFoundException" };
    if (args[1] === "stop-build") { stopped = true; return result({}); }
    throw new Error("unexpected provider operation");
  });
  const builds = new Builds(driver);
  const image = await builds.get(request);
  assert.equal(image.reference, account + ".dkr.ecr.us-east-1.amazonaws.com/env@" + digest);
  assert.equal(image.durationMs, 600000);
  assert.deepEqual(start[0], start[1]);
  assert.equal(start[0][start[0].indexOf("--idempotency-token") + 1], request.key);
  assert.ok(!existsSync(path));
  assert.equal((await builds.get(request)).buildId, buildId);
  assert.equal(start.length, 2);
  mismatch = true;
  await assert.rejects(driver.status(buildId, request), /mismatch/);
  signed = false;
  await assert.rejects(builds.get(request), /signature/);
  await driver.cancel(buildId);
  assert.equal(stopped, true);
});
