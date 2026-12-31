import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";

const { token, brokerPort } = JSON.parse(readFileSync("/host/vm.json", "utf8"));
const [what, ...argv] = process.argv.slice(2);

const main = async () => {
  if (what === "gh") return gh();
  if (what === "aws") return aws();
  if (what === "fetch") return finish(await call({ route: "/fetch", headers: { "x-repo": argv[0], ...nameCall(argv[0]) } }));
  if (what === "push") {
    const updates = readFileSync(argv[1], "utf8");
    return finish(await call({ route: "/push", headers: { "x-repo": argv[0], "x-updates": toBase64(updates), ...nameCall(`${argv[0]} ${JSON.parse(updates).map(({ ref }) => ref)}`) }, body: readFileSync(argv[2]) }));
  }
};

const gh = async () => {
  const [first, second] = argv;
  if (first === "--version" || first === "version") return console.log("gh version 2.80.0 (orca-vm broker)");
  if (first === "auth" && second === "token") return console.log("held-by-the-orca-vm-broker");
  if (first === "auth" && second === "status") return console.log("github.com\n  ✓ Logged in to github.com through the orca-vm broker on the Mac");
  if (first === "auth" && second === "setup-git") return;
  if (first === "extension" && second === "list") return console.log("gh pr-artifact\tgithub/gh-pr-artifact\ngh stack\tgithub/gh-stack");
  const { rest, query } = takeQuery(argv);
  const url = git("config", "--get", "remote.origin.url");
  const body = { argv: rest, repo: /github\.com[:/](.+?\/.+?)(\.git)?\/?$/.exec(url)?.[1] ?? null, branch: git("symbolic-ref", "--short", "-q", "HEAD") || null, cwd: process.cwd(), files: readFiles(rest) };
  const answer = await call({ route: "/gh", headers: nameCall(rest.join(" ")), body: JSON.stringify(body) });
  if (query == null || answer.code !== 0) return finish(answer);
  const { status, stdout, stderr } = spawnSync("jq", ["-rc", query], { input: answer.stdout, encoding: "utf8", maxBuffer: 1 << 30 });
  finish({ code: status ?? 1, stdout, stderr });
};

const takeQuery = (args) => {
  const rest = [];
  let query;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--jq" || args[i] === "-q") query = args[++i];
    else if (args[i].startsWith("--jq=")) query = args[i].slice(5);
    else rest.push(args[i]);
  }
  return { rest, query };
};

const readFiles = (args) => {
  const files = {};
  args.forEach((arg, i) => {
    const [, inline] = /^(?:--body-file|--attach)=(.*)$/s.exec(arg) ?? [];
    const value = inline ?? (["--body-file", "-F", "--attach"].includes(arg) && args[0] !== "api" ? args[i + 1] : undefined);
    if (value == null) return;
    const path = value === "-" ? value : value.split("#")[0];
    if (path === "-") files[path] = readFileSync(0).toString("base64");
    else if (existsSync(path)) files[path] = readFileSync(path).toString("base64");
  });
  return files;
};

const aws = async () => {
  const path = argv[argv.indexOf("--body") + 1];
  const body = argv.includes("--body") && existsSync(path) ? readFileSync(path).toString("base64") : undefined;
  const answer = await call({ route: "/aws", headers: nameCall(argv.join(" ")), body: JSON.stringify({ argv, body }) });
  if (answer.file != null) {
    const words = argv.filter((arg, i) => !arg.startsWith("--") && !["--region", "--profile", "--query", "--output"].includes(argv[i - 1]));
    const [, , source, destination] = words;
    const isFolder = destination.endsWith("/") || (existsSync(destination) && statSync(destination).isDirectory());
    const path = resolve(isFolder ? join(destination, source.split("/").at(-1)) : destination);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(answer.file, "base64"));
  }
  finish(answer);
};

const call = ({ route, headers = {}, body = "" }) =>
  new Promise((done) => {
    const fail = (why) => done({ code: 1, stdout: "", stderr: `orca-vm: the broker on the Mac does not answer (${why}). On the Mac: orca-vm broker <vm>\n` });
    const sent = request({ host: "host.microsandbox.internal", port: brokerPort, path: route, method: "POST", headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(body), ...headers } }, (response) => {
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("error", (error) => fail(error.message));
      response.on("end", () => (response.statusCode === 200 ? done(JSON.parse(Buffer.concat(parts).toString())) : fail(response.statusCode)));
    });
    sent.on("error", (error) => fail(error.message));
    sent.end(body);
  });

const finish = ({ code, stdout, stderr }) => {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
};

const nameCall = (text) => ({ "x-what": toBase64(text.slice(0, 300)) });
const toBase64 = (text) => Buffer.from(text).toString("base64");
const git = (...args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

await main();
