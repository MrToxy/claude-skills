import type { Aws } from "./config.ts";

export type AwsPlan =
  | { ok: false; why: string }
  | { ok: true; args: string[]; download?: { destination: string; name: string }; upload?: { target: string; version: string } };

const VALUE_FLAGS = ["--query", "--output", "--region", "--profile", "--bucket", "--prefix", "--key", "--body", "--if-none-match", "--content-type", "--metadata"];
const refuse = (why: string): AwsPlan => ({ ok: false, why });

export const planAws = ({ argv, aws }: { argv: string[]; aws?: Aws }): AwsPlan => {
  if (aws == null) return refuse("aws is not set up in the config on the Mac");
  const words: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i].split(/=(.*)/s);
    if (!name.startsWith("--")) words.push(argv[i]);
    else if (name === "--only-show-errors") continue;
    else if (VALUE_FLAGS.includes(name)) flags[name] = inline ?? argv[++i] ?? "";
    else return refuse(`${name} is not allowed`);
  }
  const profile = flags["--profile"] ?? aws.profile;
  const profiles = [aws.profile, ...(aws.publish?.profiles ?? [])];
  if (!profiles.includes(profile)) return refuse(`the profile must be ${profiles.join(" or ")}`);
  if ((flags["--region"] ?? aws.region) !== aws.region) return refuse(`the region must be ${aws.region}`);
  const login = ["--profile", profile, "--region", aws.region];
  const command = words.join(" ");
  if (command === "sts get-caller-identity" && flags["--query"] === "Account") {
    return { ok: true, args: ["sts", "get-caller-identity", "--query", "Account", "--output", "text", ...login] };
  }
  if (command === "s3api list-objects-v2") return planList({ flags, aws, login });
  if (command === "s3api put-object") return planUpload({ flags, aws, login });
  if (words[0] === "s3" && words[1] === "cp" && words.length === 4) return planDownload({ source: words[2], destination: words[3], aws, profile, login });
  return refuse(`aws ${words.slice(0, 2).join(" ")} is not allowed`);
};

type Flags = Record<string, string>;

const planList = ({ flags, aws, login }: { flags: Flags; aws: Aws; login: string[] }): AwsPlan => {
  const { "--bucket": bucket = "", "--prefix": prefix = "", "--query": query } = flags;
  const isPublished = aws.publish?.uploads.some((pattern) => {
    const [, bucketPattern, folder] = /^s3:\/\/([^/]+)\/([^*]*\/)/.exec(pattern) ?? [];
    return bucketPattern != null && checkIsMatch({ source: bucket, pattern: bucketPattern }) && prefix.startsWith(folder) && /^[\w./-]+$/.test(prefix);
  });
  if (!isPublished || query !== "Contents[].Key") return refuse("only the names of published packages can be listed");
  return { ok: true, args: ["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix, "--query", query, "--output", "json", ...login] };
};

const planUpload = ({ flags, aws, login }: { flags: Flags; aws: Aws; login: string[] }): AwsPlan => {
  const { "--bucket": bucket = "", "--key": key = "", "--content-type": type = "application/gzip", "--metadata": metadata = "" } = flags;
  const target = `s3://${bucket}/${key}`;
  const version = /\/(\d+\.\d+\.\d+)\.tgz$/.exec(key)?.[1];
  if (version == null || !checkIsAllowed({ source: target, patterns: aws.publish?.uploads ?? [] })) return refuse(`${target} is not an upload the config allows`);
  if (flags["--if-none-match"] !== "*") return refuse("an upload needs --if-none-match '*', so that it never replaces a version");
  if (!/^[\w/+.-]+$/.test(type) || !/^[\w=,.-]*$/.test(metadata)) return refuse("the content type or metadata has characters that are not allowed");
  const args = ["s3api", "put-object", "--bucket", bucket, "--key", key, "--if-none-match", "*", "--content-type", type, ...(metadata === "" ? [] : ["--metadata", metadata]), ...login];
  return { ok: true, args, upload: { target, version } };
};

const planDownload = ({ source, destination, aws, profile, login }: { source: string; destination: string; aws: Aws; profile: string; login: string[] }): AwsPlan => {
  if (profile !== aws.profile) return refuse(`downloads use the profile ${aws.profile}`);
  if (destination === "-" || destination.startsWith("s3:")) return refuse("only downloads to a local file");
  if (!checkIsAllowed({ source, patterns: aws.downloads })) return refuse(`${source} is not a download the config allows`);
  return { ok: true, args: ["s3", "cp", "--only-show-errors", source, ...login], download: { destination, name: source.split("/").at(-1)! } };
};

const checkIsAllowed = ({ source, patterns }: { source: string; patterns: string[] }) =>
  patterns.some((pattern) => checkIsMatch({ source, pattern })) && !source.split("/").some((part) => /^\.+$/.test(part));

const checkIsMatch = ({ source, pattern }: { source: string; pattern: string }) =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\w.@-]+")}$`).test(source);
