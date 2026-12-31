import type { Aws } from "./config.ts";

export type AwsPlan = { ok: false; why: string } | { ok: true; args: string[]; download?: { destination: string; name: string } };

const VALUE_FLAGS = ["--query", "--output", "--region", "--profile"];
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
  if ((flags["--profile"] ?? aws.profile) !== aws.profile) return refuse(`the profile must be ${aws.profile}`);
  if ((flags["--region"] ?? aws.region) !== aws.region) return refuse(`the region must be ${aws.region}`);
  const login = ["--profile", aws.profile, "--region", aws.region];
  if (words.join(" ") === "sts get-caller-identity" && flags["--query"] === "Account") {
    return { ok: true, args: ["sts", "get-caller-identity", "--query", "Account", "--output", "text", ...login] };
  }
  const [service, action, source = "", destination = ""] = words;
  if (service !== "s3" || action !== "cp" || words.length !== 4) return refuse(`aws ${words.slice(0, 2).join(" ")} is not allowed`);
  if (destination === "-" || destination.startsWith("s3:")) return refuse("only downloads to a local file");
  if (!aws.downloads.some((pattern) => checkIsMatch({ source, pattern })) || source.split("/").some((part) => /^\.+$/.test(part))) return refuse(`${source} is not a download the config allows`);
  return { ok: true, args: ["s3", "cp", "--only-show-errors", source, ...login], download: { destination, name: source.split("/").at(-1)! } };
};

const checkIsMatch = ({ source, pattern }: { source: string; pattern: string }) =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\w.@-]+")}$`).test(source);
