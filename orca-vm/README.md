# orca-vm

Every Orca workspace in its own microsandbox VM on this Mac. The agent in it runs without prompts; what it can reach is limited by the VM and by a broker on the Mac.

An Orca plugin adds a **microsandbox VM** choice under "Run on", for every repo. Nothing is added to the repos. Whatever runs in the workspace, `/implement` and its workers included, runs in that one VM and needs no change.

## Once

Needs Node 24+, `gh` signed in, and microsandbox (`brew install superradcompany/tap/microsandbox`).

```sh
ln -s "$PWD/bin/orca-vm" ~/.local/bin/orca-vm       # from this folder
claude setup-token                                  # then store what it prints; skip if Factory already did
security add-generic-password -U -s factory-claude -a factory -w
orca plugin install "$PWD"                          # shows a fingerprint; run it again with --approve <fingerprint>
```

In Orca: Settings → Experimental → Cloud VM. The first workspace builds the VM image inside a microsandbox VM, about 5 minutes, and so does the first one after each Orca update. Each build removes the older `orca-vm` images that no VM uses.

## What is in the VM

| | |
| --- | --- |
| Repos | Cloned from GitHub at the same path as on the Mac. Commits that exist only on the Mac are not there: push them first. |
| `.implement/`, `.conventions/` | Copied from each checkout (`carry` in the config). If the folder is its own git repo, what it ignores stays behind. |
| `~/.claude` rules, agents and skills, `~/.conventions` | Copied. Of `settings.json` only the model, style, `deny` rules and `CLAUDE_CODE_*` settings; no hooks or plugins. |
| Never copied | `.env*`, `secrets`, `credentials*`, links inside carried folders, `~/brain`, any login. |
| Tools | Claude Code, Codex, Orca, Docker, Chromium, `agent-browser`, pnpm through Corepack, just, ripgrep, ffmpeg, ImageMagick, Python with Pillow and NumPy, `consult-llm` with your config minus any keys: its `codex-cli` and `claude-cli` backends work, API-key ones do not. |

## What it can reach

- **Claude, ChatGPT, npm:** the VM holds placeholders. microsandbox puts the real token in on requests to that token's own host.
- **Network:** the public internet, and one port on the Mac, the broker's. No other port on the Mac, no LAN. Names are looked up at 1.1.1.1, through a cache in the VM.
- **git:** `origin` stays `https://github.com/…`. Fetches and pushes go through the broker, over HTTP, for the VM's repos only.
- **Pushes:** a VM may push, rewrite and delete branches it created itself. Any other branch, a protected or default branch, and tags are refused. To hand one over: `orca-vm allow <vm> <branch>`.
- **gh:** reads in the VM's repos; create, edit, comment on, stack and attach to pull requests of its own branches; reply to review comments; rerun its own checks. GraphQL only to read one pull request or issue of those repos, which Orca's own panel needs. Never merge, close, approve or another repo.
- **aws:** the account id and the downloads the config lists.
- **Publishing:** refused until you run `orca-vm allow-publish <vm>` on the Mac. That covers one version of the packages under `aws.publish.uploads`, for 30 minutes, with every login in `aws.publish.profiles`. A version that exists is never replaced. The log keeps each package's checksum. The VM builds the package, so review the code first.

**Docker** runs inside the VM, with Compose and BuildKit. microsandbox re-signs HTTPS to put the tokens in, so `vm/runc` gives every container and build step its certificate, through a mount under `/dev` and variables for OpenSSL, curl, Python, Node, git, apt and Java. Images are not changed. A program in a container that reads none of those still fails on HTTPS.

Do not put secrets in Orca's Project Settings → Secrets & environment for these workspaces: Orca hands them to the agent as plain variables.

What this does not stop: the agent can send code it can read to the internet, and a pushed branch runs the repo's CI with the repo's secrets.

## Config

`~/.config/orca-vm/config.json`, all optional:

```json
{
  "cpus": 6, "memory": "10G", "disk": "60G", "dockerDisk": "40G",
  "carry": [".implement", ".conventions"],
  "protectedBranches": ["main", "master", "develop"],
  "repos": { "acme/server": { "with": ["/Users/me/code/web"], "account": "me" } },
  "aws": { "profile": "dev", "region": "eu-west-1", "downloads": ["s3://packages-*/sdks/*/*.tgz"],
           "publish": { "profiles": ["dev", "prod"], "uploads": ["s3://packages-*/sdks/*/*.tgz"] } }
}
```

`with` names checkouts that come along when a workspace of that repo opens. For a folder that is not on GitHub, the key is its path, see below. Without `account`, the first `gh` login that can push is used.

## Folders that live only on this Mac

A project without a GitHub remote, such as a folder of plans and notes that belongs to several repos, is copied into the VM when the workspace opens. It needs no config unless repos come along or something is too big:

```json
"repos": { "/Users/me/notes": { "with": ["/Users/me/code/server", "/Users/me/code/web"], "skip": ["history/**/*.png"] } }
```

- **Copied:** everything but what a `.gitignore` or `skip` names and what is never copied anyway. Files hidden only by `.git/info/exclude` do go in. Over 1 GB it stops and asks for `skip`.
- **Brought back** on suspend, on destroy, and with `orca-vm pull <vm>`: new and changed files of every worktree and branch, into the same folder. You commit them there.
- **Held for review** in `~/.orca-vm/kept/<vm>-review`, with a notification: files that also changed on the Mac, and changes to dot files, existing scripts, `package.json`, `CLAUDE.md` and `AGENTS.md`, because those steer or run on the Mac.
- **Deleted in the VM:** stays on the Mac and is named in the output.

## Day to day

```sh
orca-vm ls              # VMs, their repos, the branches each may push
orca-vm log <vm>        # every git, gh and aws call, with what was refused and why
orca-vm pull <vm>       # bring changed notes back now, see above
orca-vm allow-publish <vm>  # one publish, see above
orca-vm broker <vm>     # start the broker again if the VM says it does not answer
```

Suspend stops the VM and keeps its disk. Destroy first saves what is not on GitHub to `~/.orca-vm/kept/<date>-<vm>.tar`: per repo a git bundle of unpushed commits, with uncommitted work under `uncommitted/<worktree>`, and the files changed in the carried folders. If that fails, nothing is destroyed. To take work back:

```sh
tar -xf <file>.tar && git fetch ./<repo>.bundle '+refs/heads/*:refs/heads/from-vm/*'
```

## Tests

`npm test`: the gh and aws rules, and fetches and pushes against a local stand-in for GitHub, and folders going in and coming back.

`npm run test:provider`: starts a real VM and checks what `src/provider.ts` asks of every provider: commands, hidden secrets, Docker, reachability, sleep, removal.

## Another provider

Where the VM runs is behind `Provider` in `src/provider.ts`. The only one so far is `src/providers/microsandbox-local.ts`. To add one, implement the type, list it in `PROVIDERS`, and run `PROVIDER=<name> npm run test:provider`.
