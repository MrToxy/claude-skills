import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planAws } from "../src/aws.ts";

const aws = { profile: "dev", region: "eu-west-1", downloads: ["s3://packages-*/sdks/*/*.tgz"] };
const plan = (line: string) => planAws({ argv: line.split(" "), aws });

describe("aws calls", () => {
  it("downloads what the config allows, always as the configured profile", () => {
    assert.deepEqual(plan("s3 cp s3://packages-123/sdks/core/1.2.3.tgz ./x.tgz --only-show-errors"), {
      ok: true,
      args: ["s3", "cp", "--only-show-errors", "s3://packages-123/sdks/core/1.2.3.tgz", "--profile", "dev", "--region", "eu-west-1"],
      download: { destination: "./x.tgz", name: "1.2.3.tgz" },
    });
  });
  it("tells the account id", () => assert.ok(plan("sts get-caller-identity --query Account --output text").ok));
  for (const line of [
    "s3 cp ./x s3://packages-123/sdks/core/1.tgz", "s3 cp s3://other/sdks/core/1.tgz x", "s3 cp s3://packages-1/sdks/../1.tgz x", "s3 cp s3://packages-1/sdks/core/1.tgz -",
    "s3 cp s3://packages-1/sdks/core/1.tgz x --profile prod", "s3 cp s3://packages-1/sdks/core/1.tgz x --endpoint-url http://evil", "s3 ls", "sts get-caller-identity", "secretsmanager list-secrets",
  ])
    it(`refuses ${line}`, () => assert.equal(plan(line).ok, false));
  it("refuses everything without a config", () => assert.equal(planAws({ argv: ["s3", "ls"] }).ok, false));
});
