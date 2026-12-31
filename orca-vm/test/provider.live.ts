// What every provider must do, against the real one: PROVIDER=<provider> npm run test:provider
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { after, before, it } from "node:test";
import { findFreePort, ORCA_PORT } from "../src/config.ts";
import { PROVIDERS, type ProviderName } from "../src/provider.ts";

const providerName = (process.env.PROVIDER ?? "microsandbox-local") as ProviderName;
const provider = PROVIDERS[providerName];
const name = `orca-vm-test-${process.pid}`;
const value = randomBytes(12).toString("hex");
const secrets = [{ env: "PROBE_TOKEN", host: "postman-echo.com", value }];
let orcaUrl: string;

const sh = async ({ script, user = "root", input }: { script: string; user?: string; input?: Readable }) => {
  const { code, stdout, stderr } = await provider.exec({ name, user, command: ["bash", "-c", script], input });
  assert.equal(code, 0, stderr);
  return stdout.trim();
};
const serve = `setsid node -e 'require("http").createServer((q, r) => r.end("from the VM")).listen(${ORCA_PORT}, "0.0.0.0")' >/dev/null 2>&1 </dev/null &`;
const readFromMac = async () => (await fetch(orcaUrl.replace(/^ws/, "http"))).text();

before(async () => {
  const image = await provider.prepareImage();
  ({ orcaUrl } = await provider.create({ name, image, cpus: 2, memory: "2G", disk: "5G", dockerDisk: "5G", secrets, brokerPort: await findFreePort() }));
});
after(() => provider.remove(name));

it(`${providerName}: runs commands as the asked user, with input and its exit code`, async () => {
  const sent = randomBytes(5_000_000);
  assert.equal(await sh({ script: "wc -c", input: Readable.from([sent]) }), String(sent.length));
  assert.equal(await sh({ script: "whoami", user: "node" }), "node");
  assert.equal((await provider.exec({ name, user: "root", command: ["bash", "-c", "exit 7"] })).code, 7);
});
it(`${providerName}: hides a secret, and puts it only in requests to its host`, async () => {
  assert.match(await sh({ script: "echo $PROBE_TOKEN" }), /^\$MSB_/);
  const ask = (host: string) => sh({ script: `curl -s -m 20 -H "X-Probe: $PROBE_TOKEN" https://${host}/get | grep -c ${value} || true` });
  assert.equal(await ask("postman-echo.com"), "1");
  assert.equal(await ask("httpbin.org"), "0");
});
it(`${providerName}: runs Docker`, async () => {
  const script = "ln -sf runc.real /usr/sbin/runc; setsid dockerd >/dev/null 2>&1 </dev/null & for _ in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 0.5; done; docker run --rm hello-world | grep -c 'Hello from Docker'";
  assert.equal(await sh({ script }), "1");
});
it(`${providerName}: is reachable from the Mac, before and after sleeping, and keeps its disk`, async () => {
  await sh({ script: `echo kept > /root/file; ${serve} sleep 1` });
  assert.equal(await readFromMac(), "from the VM");
  await provider.stop(name);
  await assert.rejects(readFromMac());
  await provider.start({ name, secrets });
  assert.equal(await sh({ script: `${serve} sleep 1; cat /root/file` }), "kept");
  assert.equal(await readFromMac(), "from the VM");
});
it(`${providerName}: is gone once removed, and removing again is fine`, async () => {
  assert.equal(await provider.checkExists(name), true);
  await provider.remove(name);
  assert.equal(await provider.checkExists(name), false);
  await provider.remove(name);
});
