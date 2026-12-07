# Factory multi-repo runs — implementation plan

**Goal:** one plan phase can edit several repos (bisondesk + bisondesk-client + signing-page; bisondesk + websites-server +
websites) in one run, one VM, and open one PR per repo it changed.

## Brainstorm summary

- **claude-opus-5-5 (round 1):** per-repo runs ordered by the plan, plus read-only `--with` siblings. Phase boundary =
  SDK publish boundary. **Round 2:** switched to one run over N repos once told backend+consumer phases are common. Added
  the workspace that mirrors the host layout, workspace-relative paths as repo-qualified references, a prefixed combined
  diff, a HEAD per repo, and one unchanged bastion per repo.
- **gpt-6.1-sol (round 1):** one run, N worktrees, one PR per changed repo. "Repo boundaries decide git operations and
  local policy; the phase decides implementation and acceptance." Two proofs for SDK changes: development (consumer works
  against the new SDK) and delivery (the committed dependency resolves). **Round 2:** writable repos vs reference repos,
  verification recorded apart from delivery blockers, a race in decision ids, labels resolved through a host mapping.

**Caveat:** Opus switched designs on an answer the coordinator supplied ("backend+consumer phases are common"), not one
the user gave. See unresolved question 1.

**Convergence**
- Unit = one phase = one run = one VM = N repo worktrees = one PR per changed repo. Single repo is N = 1, not a second path.
- Repo membership is decided on the host before the VM exists. Plan text never supplies a path.
- The bastion keeps its one-repo, one-branch authorization: one instance per repo, routed by a host-side mapping.
- SDK publish (`make publish`) and deploys stay human. A consumer PR that needs an unpublished SDK opens as a draft that
  names the blocker.
- Mocked backend evidence first (the existing `vendor-mock` recipe). A real backend from source comes later.
- The plan's decision store moves off the repo, so the phases of one plan share it whatever repo they run in.

**Synthesis**
- Take Opus's workspace layout: `/work/<slug>/<name>/` mirrors the host. `../bisondesk` resolves as it does on the Mac,
  and `bisondesk/packages/...` names both the repo and the file, with no new type.
- Take GPT's per-stage split: per-repo stages for gates, rules and conventions; shared stages for implement, review,
  evidence and verify. Also its delivery-blocker block and its recovery across all repos.
- `--with` read-only reference repos are deferred. Writable repos cover the asked-for cases.

---

## Shape

```
/work/<slug>/                     run.workspace (no git repo here)
  .factory/                       run.dir (contents unchanged)
  bisondesk/                      worktree, branch factory/<slug>
  bisondesk-client/               worktree, branch factory/<slug>
/work/repos/<name>/               clones the worktrees hang off
```

```ts
type Repo = { name: string; host: string; base: string; branch: string }; // name: path relative to the repos' common ancestor
type RunOptions = { workspace: string; repos: Repo[]; /* repo, worktree, branch, base removed */ input: string; slug: string; ... };
```

| Stage | Scope |
|---|---|
| commands, review-rules, conventions, gates.* | per repo. Artifact `{ [name]: today's shape }`. Recipes run in `<workspace>/<name>`. Fix-gate runs from the workspace and is told which repo is red. |
| extract, preflight, implement, simplify, classify, review, fix, evidence, verify-done, demo, plan-update | once, `cwd = workspace`. Diff = each repo's diff with `<name>/` prefixes, concatenated. |
| local-stack | one harness per run, from the repo the agent picks (usually the consumer). `local-stack.json` gains `repo`. |
| pr | one per repo whose branch differs from base. Then `gh pr edit` cross-links them and adds the merge/deploy order. |

---

### Task 1: Plan store and run state in `~/.factory/` (independent, ship first)

**Files:** Modify `factory/src/state.ts` `planStore` (lines 78-85) and `record` (lines 205-214), `factory/src/vm.ts`
`createVm` (`/host/plans` mount), `factory/vm/enter.sh` (`ln -sfn /host/plans`).

1. Input can be a plan file anywhere, a plan in a home (Task 3c), or a plain prompt. A home is optional.
   - Store: `~/.factory/plans/<plan>-<hash of path>/` (FACTORY_HOME). A prompt run gets `~/.factory/prompts/<slug>/`.
     VM outboxes go to `~/.factory/vms/<vm>/`. All are Mac-wide, independent of any repo, mounted rw. No repo's
     `.factory/` and no git ignores to manage.
   - The plan's folder is no longer mounted rw. The plan is copied in read-only. plan-update leaves its proposal in the
     outbox, and the launcher applies it to the plan file on your yes (`deliver.ts:164` moves to the host). This also
     keeps a plan in `~/Documents/TheTruckCompany` from exposing the checkouts and the `.pem` keys.
   - The store records the run's repos (`repos.json`), so later phases of the same plan default to them.
   - On first use, copy any legacy `<repo>/.factory/plans/<same>` store.
2. `record`: take a lock (`mkdir` lock dir, retry) around read, count, append. Two runs of one plan can otherwise both
   allocate `p1.d1`.

### Task 2: The N = 1 refactor, no behaviour change

**Files:** `src/state.ts` (RunOptions, openDir, createRun), `src/shell.ts` (add `heads`, `changed`, `diff`, `commitAll`),
`src/factory.ts` (startRun, resumeRun, cutShort), `src/flow.ts` (every `run.worktree` / `head()` call),
`src/guard.ts` `roots`, `src/harness.ts` (CODE_DIR = `<workspace>/<harness repo>`), `src/deliver.ts`, `src/review.ts`,
`src/implement.ts`, `vm/enter.sh`, `src/serve.ts` (reads run.json).

1. `worktree` becomes `workspace` + `repos: [one]`. The repo's worktree is at `<workspace>/<name>`.
2. Stage start events record `heads: Record<name, sha>`. Resume resets each repo to its own entry.
3. `roots(run)` returns every repo's worktree and main checkout, so PROTECTED and PROTECTED_DIRS hold in every repo.
4. `enter.sh` resume reads `/work/*/.factory/run.json`; it no longer picks the first worktree with `ls … | head -1`.
5. Agent prompts get each repo's `CLAUDE.md` / `AGENTS.md` inlined. Codex won't find `AGENTS.md` from a cwd that is not a
   git repo.
6. Prove it with one live single-repo VM run (`--yes --no-pr`) and a resume.

```ts
export function heads({ run }: { run: Run }): Record<string, string> {
  return Object.fromEntries(run.repos.map((r) => [r.name, head({ cwd: join(run.workspace, r.name) })]));
}
export function diff({ run, from }: { run: Run; from: Record<string, string> }): string {
  return run.repos
    .map((r) => git({ args: [...DIFF_ARGS, `--src-prefix=a/${r.name}/`, `--dst-prefix=b/${r.name}/`, from[r.name], "HEAD"], cwd: join(run.workspace, r.name) }))
    .filter(Boolean).join("\n");
}
```

### Task 3: Repos picked on the Mac before the VM; N repos in the VM

**Files:** `src/vm.ts` (runInVm, createVm, enter, deliver), new `src/repos.ts`, `agents/repos.md`, `vm/enter.sh`,
`vm/gh`, `src/bastion.ts` (`startBastion` gains `dir`).

1. **Catalog (code): the projects folder**, `~/factory/projects/` (FACTORY_PROJECTS). The folder is the list:
   finding repos means listing it. There is no registry file.
   - **Modeled on Orca.**
     - Orca's project = a GitHub identity (`github:owner/repo`). A "setup" puts it at a path in one of two ways:
       `cloned` (into a destination, e.g. `~/orca/signing-page`) or `imported-existing-folder` (any path).
     - Worktrees go to `~/orca/workspaces/<repo>/<name>`. `~/orca/projects/` holds created projects, such as `e-sign`
       (its own repo with plans/, spikes/, history/).
     - Orca's registry is internal state, read through `orca project list`, not a readable folder.
   - **Entries.** Each entry is `<name>` = a git repo with a GitHub origin. It is a real clone (Add → GitHub URL) or a
     symlink to a checkout that already exists (Add → existing folder). Code checks an entry is a git repo with a
     GitHub origin, and one entry per origin.
   - **Why not scan folders:** Orca's 23 repos are spread over `Documents/TheTruckCompany`, `Documents/Development`,
     `~/orca/projects` and `~/projects`. `signing-page` exists twice (`~/orca/signing-page` and
     `TheTruckCompany/signing-page`).
   - **Progress page:** a Projects view, as in Orca's sidebar. Add (clone a URL, or link an existing folder), remove
     (removes a link; a clone is removed only on an explicit confirm), rename. CLI: `just project add <url|path>`,
     `just project ls`.
   - The agent gets each entry's name, origin, and the first lines of its README / CLAUDE.md.
   - A run started from inside a repo that is not in the folder offers to link it.
   - Every host path the run uses comes from resolving these entries on the Mac (`realpath`).
2. **Pick (agent proposes):** a no-tools agent on the Mac reads the plan or prompt (plus the phase name) and the
   catalog. It returns `{ repo, why }[]`. It sees only text: no file access, no secrets.
3. **Check (code disposes):** every pick must be in the catalog. The launcher shows the list as an approval
   ("bisondesk: SDK + endpoint; bisondesk-client: page. Apply? [y/N]"). Any text edits the list. `--yes` takes it.
   - `--repo <path>` (repeatable) skips the pick.
   - A later phase of the same plan defaults to the store's `repos.json` and only asks when the pick differs.
   - The phase-extract check (Task 4) still stops a run whose phase names a repo outside the list.
4. `name` = path relative to the repos' common ancestor (`websites/server`).
5. **Base per repo** (João, 2026-12-07). Each repo's default base is the branch the previous phase of the same plan left
   in that repo (`repos.json` in the store records `{ name, branch }` per phase), else `main`. The approval shows each
   base: "bisondesk ← factory/phase-1-…; signing-page ← main". Override with `--base name=branch` (repeatable). A plain
   `--base x` applies to every repo that has `x`, and the others fall back to `main`.
5. Mount each at `/host/repos/<name>:ro`. Outbox `~/.factory/vms/<vm>/git/<name>.git` and `bastion/<name>/`.
6. `enter.sh` loops: clone each into `/work/repos/<name>`, set its push remote to its own bare repo, copy its untracked
   rules and harness. On exit it pushes `factory/*` per repo.
7. `vm/gh` writes to `bastion/<name>/`, using the toplevel of the cwd it was called from. The launcher starts one
   `startBastion({ repo: host, outbox, dir })` per repo. `allow()` and `answer()` are untouched.
8. `deliver` loops: fetch each bare repo into its host repo, and copy rules and harness back per repo.

### Task 3b: `aws` bastion

**Files:** create `factory/vm/aws` (shim, from `vm/gh`). Modify `factory/src/bastion.ts`: an `aws` allowlist beside
`COMMANDS`, and an answer that writes a download to `<id>.out`. Modify `factory/vm/Dockerfile` so `vm/aws` comes before
any real `aws` on PATH. Tests in `factory/src/bastion.test.ts`: allowed get-caller-identity; allowed tgz download; refused
upload, `sync`, another bucket, another prefix, another profile, another service.

### Task 3c: Homes

A home is a feature's working folder, e.g. `~/orca/projects/e-sign`: `plans/`, `history/`, `docs/`, `spikes/`,
`conventions/`, `.claude/skills/esign-implement`. It is a peer of the repos: no PR is ever opened on it, and it may be a
local-only git repo (e-sign: 1219 commits, no remote) or a plain folder.

**Files:** `src/projects.ts` (homes list beside the projects folder), `src/factory.ts` (`--home`), `src/vm.ts`
`createVm` (ro mount), `vm/enter.sh`, `src/deliver.ts` (history note), `ui/index.html` (Homes list, New run).

1. Homes live in `~/factory/homes/<name>`: a link to an existing folder, or a folder the factory creates (`git init`, no
   GitHub). Listed on the progress page next to Projects.
2. A run started from a home: its plan is picked from `<home>/plans/`. The repos still come from Projects (Task 3).
3. The home is mounted read-only in the VM at `/host/home`.
4. The home's `.claude/skills/*` join the repos' skills in `<workspace>/.claude/skills/` (Task 2's mechanism, same
   name-clash stop). The home's `CLAUDE.md` / `AGENTS.md` are inlined into every agent prompt like a repo's.
5. The home's conventions go to every repo's review: review-rules gets `<home>/conventions/rules.md` on top of each
   repo's own.
6. On delivery the launcher writes the run's report to `<home>/history/<date>-<slug>.md` on the Mac. Plan updates are
   applied to the plan file in the home, as in Task 1.

### Task 4: Per-repo stages and the phase's repos check

**Files:** `src/flow.ts` (commands, review-rules, conventions, gates), `src/gates.ts`, `src/classify.ts` (prefix each
repo's rule globs with `<name>/`), `src/phase.ts` (extraction gains `repos: string[]`), `src/artifacts.ts`.

1. Per-repo stages loop over `run.repos`, in `--repo` order (producers first). After any change, gates rerun for every
   repo.
2. Check: every repo the extracted phase names must be a run repo. Missing → exit before the VM does work, naming the
   `--repo` flag to add.
3. Repos with no changes get no commit, no push and no PR.

### Task 5: PRs and delivery blockers

**Files:** `src/deliver.ts` / pr stage in `src/flow.ts`, `src/artifacts.ts` (`pr.json` → `{ prs: { repo, url }[] }`).

1. Open the PRs one at a time, saving each in `pr.json` as it opens, so a resume skips the ones already open.
2. Then `gh pr edit` each body to add: siblings, merge/deploy order (from the phase), "verified against" heads.
3. Code check: the diff touches `bisondesk/packages/*-sdk/**` and a run repo imports that SDK → the consumer's PR is a
   draft, with the attention line "needs SDK publish + re-pin before merge".

### Task 5b: Progress page (`ui/index.html`)

The agreed design is `factory/ui/prototype.html` (mock data; settled with João in impeccable live mode, 2026-12-07).
Port it to `ui/index.html` and wire it to `serve.ts`.

1. **Sidebar:** Projects and Homes nav rows with counts. Then three run sections:
   - **Now:** waiting and running runs, flat, each with its repos' initials and the stage track.
   - **Homes:** one row per home with an active/done count; opens the home page.
   - **Projects:** one foldable row per repo with "N active · N done" and an amber/orange dot; open, it lists
     the repo's finished runs.
2. **Projects page:** the repos list grouped by GitHub owner, rename, remove, relink a moved folder.
   - Add project offers three tiles: Browse folder (the Mac opens the Finder picker), Enter a path, Clone from GitHub
     into `~/factory/projects`.
   - The checks refuse a home's folder ("add it under Homes") and a second checkout of the same repo.
3. **Homes page:** each home's path, local git or plain folder, plan count, and what it loads into its runs.
   - Add home: Browse folder, Enter a path, or Create new (`~/factory/homes/<name>` with `plans/` and `history/`,
     `git init`, no GitHub).
   - The checks refuse a checkout of a GitHub repo ("add it under Projects").
4. **Home page** (`#home/<name>`), where work on a feature starts:
   - Plans from `plans/`, each with its last run's status and a Start run button.
   - The runs started from this home.
   - What every run from here loads: skills, `conventions/rules.md`, `CLAUDE.md`.
   - The latest files in `history/`.
5. **New run:** a "Start from" home picker (default: no home).
   - A home lists its plans as buttons; the chosen one fills the plan path.
   - It also says what the run loads and where its history goes.
   - The repos pick and the agent overrides are as before.
6. **Run page:** the runs sidebar on the left, results in the middle, chat on the right (360px). The details panel
   and its toggle go.
   - Middle tabs:
     - Results: per-repo files and +/- lines, gates, proof, PRs, home and plan, review findings.
     - Log: today's ledger.
     - Stages.
   - Chat is one thread built from what a run already has:
     - stage events as dividers;
     - questions (`pending/`) and your answers (`answers/`), with the decision each one recorded;
     - steer messages (`POST …/steer`, `agents.ts` `steer`), with `@agent` addressing one agent;
     - the agents' replies.
   - On a phone the chat stacks under the results.

### Task 6: Live proof

1. Run a real bisondesk + signing-page phase that needs no SDK publish, with mocked evidence.
2. Kill the run after the first PR opens. Resume, and check that the second PR opens and the first is not duplicated.
3. Run a bisondesk + bisondesk-client SDK phase and check the consumer PR is a draft.

---

## Probes (2026-12-07)

Fixture: a non-git folder holding two git repos, `alpha` and `beta`, each with a `CLAUDE.md` codeword and a
`.claude/skills/` skill; `beta` also has an `AGENTS.md`. Agent SDK 0.3.310 with the factory's options
(`settingSources: ["user","project"]`, hooks off, strict MCP).

| Question | Result |
|---|---|
| Claude, cwd = workspace: repo `CLAUDE.md` up front? | No. Asked before reading any file → NONE. |
| Claude: repo `CLAUDE.md` once it reads a file in that repo? | Yes: ALPHA and BETA appeared after reading `alpha/src/a.ts` and `beta/src/b.ts`. |
| Claude: repo `.claude/skills/`? | No: 0 of 2 listed. |
| Claude: skills linked into `<workspace>/.claude/skills/` (one symlink, one copy)? | Yes: both listed and both ran. |
| Codex `--skip-git-repo-check`, cwd = workspace: repo `AGENTS.md`? | No → NONE. Control with cwd = `beta`: GAMMA found. |
| bisondesk-client `pnpm install --frozen-lockfile`, no AWS credentials | Fails, exit 255. `.pnpmfile.cjs` preResolution → `scripts/fetch-sdks.mjs` → "AWS credentials are missing or expired". |

Changes to the plan from this:
- Task 2: `<workspace>/.claude/skills/<skill>` = a link to each repo's skills. Two repos with the same skill name stop
  the run; nothing is renamed silently.
- Task 2: every agent prompt gets each run repo's `CLAUDE.md` and `AGENTS.md` inlined. Codex needs it; Claude would
  otherwise see a repo's rules only after it happens to read a file there.
- Task 3: the client's SDK tarballs must reach the VM without AWS credentials (open question 8).
- `tsconfig.tscheck.json` needs a built `../bisondesk/packages/*/lib`, so bisondesk's `setup` must run `build-sdks` first.

## Unresolved questions

1. ~~Design fork~~: resolved 2026-12-07. João: backend and client usually change together, because they are tested
   together. One run over N repos.
2. ~~Stacked phases~~: resolved 2026-12-07: a base per repo (Task 3 step 5).
3. ~~Consumer waiting on an SDK publish~~: resolved 2026-12-07: a draft PR, red in CI until `make publish`, is accepted.
4. ~~Mocked backend~~: resolved 2026-12-07: mocked first. The real backend from the run's branch is a follow-up
   (Deferred).
5. ~~Plan store~~: resolved: `~/.factory/plans/` (Task 1). A home is optional (Task 3c).
9. ~~Homes~~: resolved 2026-12-07: a home (e.g. `~/orca/projects/e-sign`) is a peer of the repos, not inside one. A run
   that starts from a home loads its skills and conventions into the agents (Task 3c).
6. ~~Repo roots~~: resolved 2026-12-07: a projects folder, managed from the progress page as in Orca (Task 3 step 1).
7. ~~Existing checkouts~~: resolved 2026-12-07: link the checkout João works in. Clone only for repos he has no
   checkout of.
8. ~~The client's SDK tarballs need AWS (S3)~~: resolved 2026-12-07: an `aws` bastion, the same shape as the `gh` one.
   - The VM's `aws` is a shim (`vm/aws`, like `vm/gh`). It writes each call to `<outbox>/bastion/aws/<id>.req`.
   - The Mac runs an allowed call with its own AWS login. A download lands in `<id>.out`, and the shim moves it to the
     path the VM asked for. No AWS credential enters the VM.
   - Allowlist, deny by default. These are exactly the calls `scripts/fetch-sdks.mjs` makes:
     - `sts get-caller-identity --query Account --output text`
     - `s3 cp s3://npm-packages-*-eu-west-1-an/bisondesk-sdks/<sdk>/<version>.tgz <local path>`, download only
     - flags: `--region eu-west-1`, `--only-show-errors`, and `--profile ttc-dev`, which is the only profile allowed
   - An upload (publish) is refused by construction: no local→S3 copy, no `sync`, no other service.
   - The lockfile's integrity hashes still check the downloaded bytes.
   - `fetch-sdks.mjs` and `.pnpmfile.cjs` run unchanged in the VM, and the client repo needs no recipe.
   - It covers the `aws` CLI only. App code that uses the AWS JS SDK doesn't go through it.

## Deferred

- `--with` read-only reference repos, pinned by SHA (context only, no PR).
- Real backend from source in the harness (`$CODE_DIR/../bisondesk`).
- Running a whole plan's phases in order.
- The four-site fan-out across websites: `cross-site-replicator` covers it.
