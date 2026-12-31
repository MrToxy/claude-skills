import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planAws } from "../src/aws.ts";

const aws = {
  profile: "dev",
  region: "eu-west-1",
  downloads: ["s3://packages-*/sdks/*/*.tgz"],
  publish: { profiles: ["dev", "prod"], uploads: ["s3://packages-*/sdks/*/*.tgz"] },
};
const put = "s3api put-object --bucket packages-1 --key sdks/core/1.2.3.tgz --body ./x.tgz";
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
  it("lists published names", () => assert.ok(plan("s3api list-objects-v2 --bucket packages-1 --prefix sdks/ --query Contents[].Key --output json --profile prod").ok));
  it("uploads a new version, without the path the VM named", () => {
    const result = plan(`${put} --if-none-match * --metadata git-commit=abc,uncommitted-changes=false --profile prod`);
    assert.ok(result.ok);
    assert.deepEqual(result.upload, { target: "s3://packages-1/sdks/core/1.2.3.tgz", version: "1.2.3" });
    assert.ok(!result.args.includes("./x.tgz") && result.args.includes("prod"));
  });
  it("refuses uploads when the config has no publish", () => assert.equal(planAws({ argv: `${put} --if-none-match *`.split(" "), aws: { ...aws, publish: undefined } }).ok, false));
  for (const line of [
    "s3 cp ./x s3://packages-123/sdks/core/1.tgz", "s3 cp s3://other/sdks/core/1.tgz x", "s3 cp s3://packages-1/sdks/../1.tgz x", "s3 cp s3://packages-1/sdks/core/1.tgz -",
    "s3 cp s3://packages-1/sdks/core/1.tgz x --profile prod", "s3 cp s3://packages-1/sdks/core/1.tgz x --endpoint-url http://evil", "s3 ls",
    put, `${put} --if-none-match abc`, `${put} --if-none-match * --metadata file:///etc/passwd`, `${put} --if-none-match * --content-type file:///etc/passwd`, `${put} --if-none-match * --profile other`,
    `${put} --if-none-match * --acl public-read`, `${put.replace("packages-1", "other")} --if-none-match *`, `${put.replace("core/1.2.3", "../1.2.3")} --if-none-match *`, `${put.replace("1.2.3", "latest")} --if-none-match *`,
    "s3api list-objects-v2 --bucket packages-1 --prefix other/ --query Contents[].Key", "s3api list-objects-v2 --bucket other --prefix sdks/ --query Contents[].Key", "s3api list-objects-v2 --bucket packages-1 --prefix sdks/",
    "s3api delete-object --bucket packages-1 --key sdks/core/1.2.3.tgz", "sts get-caller-identity", "secretsmanager list-secrets",
  ])
    it(`refuses ${line}`, () => assert.equal(plan(line).ok, false));
  it("refuses everything without a config", () => assert.equal(planAws({ argv: ["s3", "ls"] }).ok, false));
});
