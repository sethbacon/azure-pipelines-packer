# Azure Pipelines Packer Extension - Project Instructions

## Overview

Azure DevOps extension providing HashiCorp Packer integration for Azure Pipelines. Modelled on the sibling `azure-pipelines-terraform` extension and sharing its architecture. Two tasks:

- **PackerInstallerV1** — install Packer from HashiCorp releases, a private `terraform-registry-backend` mirror, or a custom mirror, with GPG/SHA256 verification.
- **PackerTaskV1** — run any Packer CLI command with per-provider service-connection auth (Azure, AWS, GCP, OCI, vSphere, none).

**Repo:** `https://github.com/sethbacon/azure-pipelines-packer`

**VS Marketplace publisher:** `sethbacon`
**Extension ID:** `pipeline-tasks-packer`
**Extension name:** `Pipeline Tasks for Packer`

## Branch Strategy

- `main` — production-ready; tagged releases only; never force-pushed
- `feature/<description>`, `fix/<description>` — branched from `main`, deleted after merge

**Never commit directly to `main`.** Use PRs with conventional-commit titles (`feat`, `fix`, `chore`, `docs`, `test`, `refactor`, `ci`, `deps`, `security`, `perf`).

## Workflow Per Change

1. Branch from `main`.
2. Make changes.
3. Local quality gate: `npm run compile` and `npm test` in the affected task directory.
4. PR to `main` with a conventional-commit title; CI runs version check → shared-module provenance check → build/test (Ubuntu + Windows) → actionlint → zizmor, plus PR-title/dependency-review checks and CodeQL.
5. Squash-merge when green.

**One merged commit announces exactly ONE breaking change.** This repo squashes with
`squash_merge_commit_message=COMMIT_MESSAGES`, so every commit body in a PR is concatenated into
one merge commit — and release-please keeps only the **first** `BREAKING CHANGE:` footer, reading a
`!` marker only from the header. A second declaration anywhere in the PR ships with no changelog
entry and no notice (terraform-registry-backend v4.0.0 shipped two that way). Moving the footers
into separate commits does not help; the squash concatenates them back. Open one PR per breaking
change, or combine them into a single footer and write each one up in the upgrade guide. A footer
plus a `!` header in the *same* commit is one declaration, not two. The `Breaking-change footers
survive the squash` job in `pr-checks.yml` counts them across the PR;
`4cloudguru/shared-workflows' tests/test-breaking-change-footers.js` extracts that script from the workflow and proves it
still rejects, in the required `Lint GitHub Actions` job.

Every task whose `src/` or `task.json` changed, or whose PRODUCTION dependency surface changed
(`package.json`'s `dependencies`, or a non-dev-only `package-lock.json` entry — #264), since the
last release must have its `task.json` `Minor` bumped — ADO caches tasks by `Major.Minor`, so an
un-bumped fix reaches the Marketplace but never a running agent. A `devDependencies`-only edit is
exempt: it never changes what `npm ci --omit=dev` bundles into the `.vsix`. This is **no longer a
manual step**: it is applied and enforced in three layers (#192), matching the sibling
`azure-pipelines-terraform` repo —

1. the `auto-bump` job in `release-please.yml` applies the bumps to the release-please Release PR
   after every push to `main` (`scripts/bump-minor-versions.js`, idempotent — never hand-edit a `Minor`, and never bump an
   already-bumped task again),
2. the `Release PR Minor Bumps` merge gate in `pr-checks.yml` fails a Release PR that is still
   missing them, and
3. release.yml's tag-time `Verify per-task Minor bumps` guard (`scripts/check-minor-bumps.js`) is
   the last line, before anything is built or signed.

The `release-automation` environment holds `RELEASE_DISPATCH_APP_KEY`, the key of the App that opens
the Release PR and pushes the bumps. Its deployment rule must allow the branch `main` and nothing
else, and the repository must not have a repository secret of the same name: any workflow on any
branch can read one of those. A job that needs the key names the environment and runs on `push`,
`schedule` or `workflow_dispatch`, never on `pull_request`. `weekly-security.yml` verifies both
conditions. `SUITE_READ_APP_KEY` stays a repository secret, as an accepted risk: `replay / replay`
reads it and is required on every pull request, so an environment limited to `main` would block them
all. That App is set up to read only. Revisit before giving write access to anyone else.

## Trademark

"Packer" is a HashiCorp trademark. The name "Pipeline Tasks for Packer" is nominative fair use describing compatibility. Never use "Packer" as a standalone product name. The `LICENSE` retains the upstream Microsoft copyright; the README notes the lineage.

## Branch Protection: Required status check provenance

`main`'s branch protection requires a status check context named `release-guard/link-regrade`,
whose producer could not be read off `release-pr-guard.yml` by eye (sethbacon/azure-pipelines-terraform#1120)
— this section is the short doc this repository was missing for it, not a full restatement of every
required check.

`release-guard/link-regrade`'s `<suite>/<run>` shape looks like a GitHub App check suite. It is not:
neither of `release-pr-guard.yml`'s two jobs is named `link-regrade`, and the job whose *key* is
`link-regrade` doesn't run on `pull_request` at all — the provenance below was read from the shared
action's source, not guessed from this repository's own workflow file.

| Field | Value |
| --- | --- |
| Workflow file | `.github/workflows/release-pr-guard.yml` |
| Jobs that post it | `closing-keywords` (display name `Release PR closes only what it completes`) on every `pull_request` (`opened`, `edited`, `synchronize`, `reopened`); `link-regrade` (display name `Re-grade open release PRs against the live link graph`) on `schedule (*/5 * * * *)` and `workflow_dispatch` |
| Action | `4cloudguru/shared-workflows/.github/actions/release-pr-closing-keywords`, pinned by full commit SHA in that workflow |
| How it posts | Neither job overrides the action's `status-context` input, so both inherit its default — literally `release-guard/link-regrade` in the action's `action.yml` — and post it as a **commit status** (`POST /repos/<repo>/statuses/<head-sha>` with an explicit `context=` field), not a check run. That is why it matches neither job's `name:`: a commit-status context is chosen by the caller at call time, independent of the job that calls it. The two jobs sharing one context is deliberate — it lets the scheduled re-grade overwrite the pull-request-time verdict on the same SHA. |
| Token | this workflow's own `${{ secrets.GITHUB_TOKEN }}`, scoped `statuses: write` in both jobs' `permissions:` block — not a GitHub App |
| Availability consequence | If `4cloudguru/shared-workflows` removes or breaks `release-pr-closing-keywords`, or this workflow file is removed or renamed, the context stops posting entirely and `main` blocks every pull request here — and, because the workflow is byte-identical, in `azure-pipelines-terraform` and `azure-pipelines-release-docs` too. |
| Preserve on any protection PUT | Yes. `PUT /repos/<owner>/<repo>/branches/main/protection` replaces `required_status_checks.contexts` wholesale, so a payload assembled without reading this table silently drops the context rather than erroring. |

Machine-checked by the shared `check-docs-claims` composite action
(`4cloudguru/shared-workflows/.github/actions/check-docs-claims`, pinned by SHA on the
`Validate documented claims against the code` step of CI's `Check Shared Module Provenance` job in
`.github/workflows/unit-test.yml`) — a workflow named here that cannot actually post the context
fails the build:

<!-- required-checks:begin -->
| Context | Workflow |
| --- | --- |
| `release-guard/link-regrade` | `.github/workflows/release-pr-guard.yml` |
<!-- required-checks:end -->

**Should it remain required? Yes.** It is the only re-grade of the closing-keyword class after the
PR's last push — an issue linked through the Development panel fires no webhook `connected` event,
so the scheduled job is the only thing that ever looks again before merge. Removing it from required
checks would leave that window unguarded rather than shrink it.

## Repository Structure

```txt
azure-pipelines-packer/
├── Tasks/
│   ├── PackerInstaller/PackerInstallerV1/   # Installer task
│   └── PackerTask/PackerTaskV1/             # Command task (active development target)
├── configs/{dev,release,self}.json          # Manifest publisher overrides (self.json gitignored)
├── docs/initiatives/                        # Initiative plans
├── scripts/
│   ├── check-versions.js                    # CI: validates version fields exist + are well-formed
│   ├── check-minor-bumps.js                 # CI: fails if a changed task's Minor was NOT bumped
│   ├── bump-minor-versions.js               # CI: applies those bumps on the Release PR (idempotent)
│   ├── check-shared-modules.js              # CI: enforces the @shared-module provenance header
│   │                                         #     on files copied from azure-pipelines-terraform
│   ├── check-package-composition.js         # CI: would the .vsix compose correctly, without building one
│   ├── lib/task-dirs.js                     # Shared task discovery: check-versions.js,
│   │                                         #     check-minor-bumps.js, check-package-composition.js
│   │                                         #     and copy-build.js all import it, which is why it
│   │                                         #     stays here even though check-enforced-disciplines.js
│   │                                         #     left. It does not go uncompared: the
│   │                                         #     check-enforced-disciplines action cmp's it against
│   │                                         #     its own copy at the pinned SHA.
│   ├── lib/proxy-parity.data.json            # This repository's own shared-package floors, read by
│   │                                         #     the check-proxy-parity gate from the tree it is
│   │                                         #     analysing. Bump it in the change that bumps the
│   │                                         #     packages; see below.
│   ├── smoke-compiled-task.js               # CI: the smoke step -- runs a task's compiled
│   │                                         #     entry point and fails a run that ended outside
│   │                                         #     the task's own error handling, even at exit 0
│   ├── check-per-file-coverage.js           # CI: after each task's coverage run, the floors that
│   │                                         #     every single file must reach
│   ├── test-check-minor-bumps.js            # CI self-tests for the four guards that carry one
│   ├── test-bump-minor-versions.js          #     in this repository; the five class gates'
│   ├── test-smoke-compiled-task.js          #     self-tests run in shared-workflows' own CI
│   ├── test-check-per-file-coverage.js
│   └── copy-build.js                        # Build: copies compiled tasks + assets into build/
│                                            # NOT here: check-docs-claims, check-shared-module-pins,
│                                            # check-enforced-disciplines, check-proxy-parity,
│                                            # check-artifact-trust, auth-parity-matrix and
│                                            # check-egress-authorization. All seven are shared
│                                            # composite actions in 4cloudguru/shared-workflows,
│                                            # called by full commit SHA from unit-test.yml (the last
│                                            # four also from the Build and Test jobs, which is how the
│                                            # L0 suites that spawn them find the pinned bytes);
│                                            # their self-tests run in that repository's CI.
└── .github/workflows/
    ├── unit-test.yml         # CI: version/provenance/discipline checks, build/test (Node 24 + a
    │                         #     compiled-task smoke per task), actionlint, zizmor
    ├── pr-checks.yml         # PR title convention, dependency review, Release PR Minor Bumps gate,
    │                         #     and the two release-parsing guards (release-please can parse the
    │                         #     squash; at most ONE breaking-change declaration across its commits)
    ├── release.yml           # Tag-triggered: build, sign, attest, publish, draft/undraft release
    ├── release-please.yml    # main-triggered: version-bump PR automation, then the per-task Minor
    │                         #     bumps on that PR
    ├── release-pr-guard.yml  # Posts release-guard/link-regrade; see Branch Protection above
    ├── codeql.yml            # CodeQL analysis (PR, push to main, weekly)
    ├── workflow-hardening.yml # SHA pins, --ignore-scripts, timeouts and egress policy of every workflow
    ├── signature-replay.yml  # Replays the defect-class signatures of security-orchestration
    ├── dependabot-ci-health.yml # Daily check that Dependabot PRs get a working CI run
    └── weekly-security.yml   # OSV scan, GPG key freshness, protection of the marketplace and
                              #     release-automation environments, stale-Dependabot check
```

### Where the class gates live

`check-enforced-disciplines`, `check-proxy-parity`, `check-artifact-trust`, `auth-parity-matrix` and
`check-egress-authorization` are no longer scripts in this repository. Each is a composite action in
`4cloudguru/shared-workflows/.github/actions/`, pinned by full commit SHA from
`.github/workflows/unit-test.yml` — the same shape `check-docs-claims` and
`check-shared-module-pins` already had. A composite runs as a STEP inside the caller's own job, so
`Check Shared Module Provenance` keeps its name and stays the required status context it already is;
a reusable workflow would have reported as `<job-id> / <called-job-name>` and renamed the check.

Four of them are also SPAWNED under `npm test`: `ProxyParityL0.ts` and
`CredentialFailClosedMatrixL0.ts` in PackerTaskV1, `ArtifactTrustL0.ts` and
`EgressAuthorizationL0.ts` in PackerInstallerV1 each run the gate and assert its whole enumerated
set. On a runner the composite writes its own `github.action_path` into `$GITHUB_ENV`
(`SHARED_GATE_CHECK_PROXY_PARITY` and siblings) and
`Tests/shared-gate.ts` reads it, so the bytes a suite spawns are the bytes the `uses:` pin names.
That is why the two `Build and Test` jobs carry the composites too, before their test step. Locally
the resolver falls back to a sibling `../shared-workflows` checkout, and when it finds neither it
THROWS with the command to fix it — it never skips, because a class assertion that could not run
must never read like one that ran clean.

Six of the seven take MEASURED floor inputs (`min-sites`, `min-scanned`, `min-cells`, `min-claims`)
because these gates exit 0 over a repository they enumerated nothing in; the floor is what tells
"looked and found none" apart from "looked nowhere". `check-enforced-disciplines` is the exception —
it enumerates no population to put a floor under. `min-claims` and `min-scanned` became REQUIRED in
v1.28.0, which is why rolling that pin and declaring those two floors had to be one change. The
values live beside the `uses:` line with the date and the command that produced them.

`scripts/lib/task-dirs.js` stays in this repository even though `check-enforced-disciplines.js`
left, because `copy-build.js` and three other non-gate scripts import it — and it does not go
uncompared: the `check-enforced-disciplines` action `cmp`s it against its own copy at the pinned SHA.

`scripts/lib/proxy-parity.data.json` is the other file that stays behind when a gate leaves, and for
the opposite reason: it is not gate logic at all, it is **this repository's own fact**. It declares
the version of each shared `@4cloudguru` package that every task here has passed, and the
`check-proxy-parity` gate reads it from the tree it is analysing rather than from beside itself, so
one upstream copy of the gate can hold three repositories to three different fleets. The enforced
floor is the **highest** of three terms — the release a capability first shipped in, the estate-wide
ratchet in the gate, and this file — so a repository can only ever raise its own bar, never lower it.

**Bump it in the same change that bumps the packages.** When a task's `@4cloudguru/pipeline-task-ado`
or `@4cloudguru/pipeline-task-core` range moves and this file does not, the gate's `staleFloors()`
check fails naming both numbers: the point is that a floor every task passed long ago cannot fire, so
the bar has to move with the fleet rather than being raised by hand years later.

## PackerInstallerV1

Source: `Tasks/PackerInstaller/PackerInstallerV1/src/`

| File                   | Role                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`             | Entry point — installs Packer, prepends PATH, verifies                                                                                                  |
| `packer-installer.ts`  | Download strategies (hashicorp / registry / mirror), version resolution, SHA256 verify                                                                  |
| `http-client.ts`       | Constructs the shared HTTP client and injects what the package will not own: proxy dispatch, secret masking, localized message text                     |
| `fetch-errors.ts`      | Turns a failed request into one message with its underlying cause and the URL without credentials (#580) |
| `gpg-verifier.ts`      | Fetches SHA256SUMS.sig and delegates the cryptographic decision, keeping the trust root, the 404-vs-transient rule and the `VerificationFailure` typing |
| `hashicorp-gpg-key.ts` | Embedded HashiCorp release-signing public key                                                                                                           |

**Eight defences no longer live in this repo.** They moved to `@4cloudguru/pipeline-task-core`,
which this task consumes:

| Was                                                       | Now                              | What it does                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registry-allowlist.ts`                                   | `src/egress/`                    | The mirror/registry download path's SSRF defense — host allowlist plus numeric private/link-local/reserved address classification, applied by `assertEgressHostAllowed()` to the initial URL *and* every redirect hop, with DNS resolution                                                                                 |
| `url-path-segment.ts`                                     | `src/url/path-segment.ts`        | Validates operator input before it is interpolated into a URL path segment (rejects traversal, separators, percent-encoded separators)                                                                                                                                                                                     |
| `url-secret-redaction.ts`                                 | `src/url/redaction.ts`           | Strips/masks `user:password@` userinfo and pre-signed query tokens from a URL before either can reach the build log                                                                                                                                                                                                        |
| `verification-failure.ts`                                 | `src/verification/`              | Typed marker separating "material failed a required verification" (fail closed) from "the source could not be reached" (degrade)                                                                                                                                                                                           |
| `artifact-discard.ts`                                     | `src/verification/`              | Deletes a freshly downloaded artifact whose checksum/signature verification failed, instead of leaving it on the agent                                                                                                                                                                                                     |
| the openpgp call in `gpg-verifier.ts`                     | `./gpg` (`verifyDetached`)       | Verifies a detached signature against a key set, reporting `reasons` on failure so a key-rotation miss reads differently from a tampered file. A separate entry point so a task that never verifies does not vendor `openpgp`                                                                                              |
| the client in `http-client.ts`                            | `src/http/` (`createHttpClient`) | HTTPS-pinned fetch with per-hop redirect re-authorization, bounded in-memory bodies, 429/Retry-After, and a retry-safe streaming download. The union of this repo's copy and terraform's three — the task gained `MAX_RESPONSE_BYTES`, 429 handling and deterministic non-JSON classification, none of which this copy had |
| the resolution in `proxy-config.ts` / `buildFetchOptions` | `src/proxy/` (`resolveProxy`)    | Turns the agent's proxy settings into a dispatcher-ready URL plus every spelling of the credential that must be masked. A superset of what both copies did: it also masks userinfo embedded directly in `Agent.ProxyUrl`, which both missed because they only masked when `Agent.ProxyUsername` was separately set         |

Change any of those in the package, not here and not in a caller.
The `check-egress-authorization` composite action now treats an address-classification
re-implementation anywhere in this repo as a suspect, since there is no longer a sanctioned in-repo
home for one.
`discardArtifactOnFailure` takes its debug sink as a parameter (the package does not import the
ADO task lib), so call sites pass one — and they must keep calling it by that name, because
the `check-artifact-trust` gate recognises the discard by call-site name. The same injection
rule applies to the HTTP client: the package imports neither `azure-pipelines-task-lib` nor
`undici`, so `http-client.ts` supplies `fetchOptions` (the undici `ProxyAgent` dispatcher plus
masking of both the raw and percent-encoded proxy password), `debug`, and the `tasks.loc`
message text. Dropping the `fetchOptions` injection fails two L0 tests, so that wiring is
enforced rather than assumed.

- Downloads `packer_{version}_{os}_{arch}.zip`. `latest` resolves via the HashiCorp checkpoint API (`v1/check/packer`) and **fails closed** if that lookup fails — it never silently installs a pinned stale version (#78); registry source resolves via `/terraform/binaries/{name}/versions/latest`.
- A cache hit is re-verified: offline against the `<binary>.sha256` integrity record written after a verified download, and — when no usable record exists, or `<binary>.trust.json` shows it was verified under weaker rules than this job requires — by re-downloading the release through the same source and requiring a byte match (only an unreachable source, `isSourceUnreachable` in `src/fetch-errors.ts`, degrades to the cached binary with a warning, and `requireOnlineReverification` turns that into a hard failure; any other error fails the task). A malformed/truncated record counts as *unverifiable*, not tampering.
- The private registry path needs no backend changes — `terraform-registry-backend` already supports a `packer` binary-mirror tool type.
- Output variables: `packerLocation`, `packerDownloadedFrom`.

## PackerTaskV1

Source: `Tasks/PackerTask/PackerTaskV1/src/`. Same dispatch architecture as TerraformTaskV5:

`index.ts` → `ParentCommandHandler` (selects provider handler) → `BasePackerCommandHandler` (command implementations) → per-provider handlers inject auth env vars. Packer has no backend concept, so handlers implement only `handleProvider()`.

| File                                | Role                                                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`                          | Entry point — reads `provider`/`command`, registers cleanup signals                                                                                                                                          |
| `parent-handler.ts`                 | Routes `provider` to a handler, runs command, clears tracked env in `finally`                                                                                                                                |
| `base-packer-command-handler.ts`    | Abstract base with all command implementations                                                                                                                                                               |
| `packer.ts`                         | `PackerToolHandler` — locates `packer` binary, builds `ToolRunner`                                                                                                                                           |
| `packer-commands.ts`                | `PackerBaseCommandInitializer`, `PackerAuthorizationCommandInitializer`                                                                                                                                      |
| `azure-packer-command-handler.ts`   | AzureRM auth (WIF / MSI / Service Principal) → `PKR_VAR_arm_*`                                                                                                                                               |
| `aws-packer-command-handler.ts`     | AWS auth (static keys / WIF web-identity) → `AWS_*` env                                                                                                                                                      |
| `gcp-packer-command-handler.ts`     | GCP auth (SA key / WIF) → `GOOGLE_APPLICATION_CREDENTIALS`                                                                                                                                                   |
| `oci-packer-command-handler.ts`     | OCI auth: API key → `PKR_VAR_oci_*` env + temp key file; or WIF → OIDC-to-UPST exchange, then a generated OCI config passed as `-var oci_access_cfg_file` (#344)                                              |
| `vsphere-packer-command-handler.ts` | vSphere auth → `PKR_VAR_vsphere_*` env                                                                                                                                                                       |
| `none-packer-command-handler.ts`    | No cloud creds (local/hypervisor builders)                                                                                                                                                                   |
| `credential-guards.ts`              | Fail-closed credential guards: clears inherited identity-selecting env vars before a handler applies its own, and derives the per-run AWS role session name (`resolveRoleSessionName`)                       |
| `hcp-registry-credentials.ts` | HCP Packer registry sign-in, independent of `provider` (#584): static keys → `HCP_CLIENT_ID`/`HCP_CLIENT_SECRET`, or WIF → `HCP_CRED_FILE` and a renewed token file. Also removes the access token that the HCP SDK saves in the agent user's home folder |
| `hcp-build-output.ts` | Reads the HCP Packer fingerprint, bucket and version from the output of `packer build`, line by line, and sets the `hcpPacker*` output variables (#584) |
| `hcp-channel.ts` | The `hcp_promote` command: signs in to the HCP API and points a channel at a version (#584) |
| `secure-file-loader.ts`             | Downloads a secure file from the ADO Secure Files library and tightens its permissions to 0600                                                                                                               |
| `secure-var-file-masking.ts`        | Registers the values inside a downloaded secure var file as secrets, line-wise, before packer can echo them                                                                                                  |
| `path-containment.ts`               | Symlink-aware `isWithinWorkingDirectory` guard, extracted from the base handler (#113). A copy of the sibling extensions' module, carrying a provenance header and registered in `PROVENANCE` — apply containment fixes to both repositories |
| `template-references.ts` | Text scan for `var.<name>` in the template, used to warn when an injected credential variable is declared but never used (#332) |
| `temp-secret-file-manager.ts`       | Owns the credential temp-file lifecycle — 0600 writes, tracking, scrub-then-unlink, and the secure var file; `writeRenewed()` keeps a WIF token file (AWS, GCP, OCI, HCP) current while Packer runs, through `writeRenewedSecretFile` of `@4cloudguru/pipeline-task-ado` — extracted from the base handler (#113). The handler composes it and keeps `cleanupTempFiles()`/`writeTrackedSecretFile()` as delegates, because those are the names ParentCommandHandler and six provider handlers already call |
| `output-variables.ts`               | The output-variable boundary — length/printable-ASCII sanitization and the Packer manifest read that sets `artifactId`/`manifestFilePath` — extracted from the base handler (#113). `OutputBoundaryClassL0` scans this file structurally on Windows, where the behavioural test cannot run |
| `positional-arguments.ts`           | Grammar checks for inputs Packer receives as positional arguments, so none can become an option (#580) |
| `fix-output.ts`                     | Decides whether `packer fix` printed a template, and replaces `fixOutputFile` in one step (#580) |
| `environment-variable-policy.ts`    | The `environmentVariables` passthrough policy — rejects names that SELECT a cloud identity, warns on names this task manages, masks secret-shaped values — extracted from the base handler (#113). Runs before `handleProvider()`, which is why a name that selects an identity fails the task rather than being warned about |

**Six modules no longer live in this repo** (#46, #380, #337). Four moved to `@4cloudguru/pipeline-task-ado`,
two (crypto/proxy-shaped) to `@4cloudguru/pipeline-task-core`:

| Was                        | Now                                                           | What it does                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `environment-variables.ts` | `@4cloudguru/pipeline-task-ado` (`EnvironmentVariableHelper`) | Tracked env var helper with `finally`-block cleanup. Gained `registerSecret`/`getTrackedSecretValues` for exact-match secret redaction on build attachments, which this repo's copy was missing.                         |
| `secure-temp.ts`           | `@4cloudguru/pipeline-task-ado`                               | Restrictive temp-file primitives. Gained Windows DACL hardening and `scrubFile` (overwrite-before-unlink), plus `replaceSecretFile` (symlink-refusing overwrite) — this repo's copy had none of the three.               |
| `id-token-generator.ts`    | `@4cloudguru/pipeline-task-ado` (`generateIdToken`)           | Requests the ADO OIDC ID token used by every WIF provider. Gained `SYSTEM_OIDCREQUESTURI` hostname allowlisting — this repo's copy only checked the URL scheme — and routes through the package's own proxy-aware fetch. |
| `endpoint-data-secret.ts`  | `@4cloudguru/pipeline-task-ado` (`readSecretEndpointDataParameter`, `maskSecretLines`) | Reads `ENDPOINT_DATA_*` service-connection parameters without the task-lib read path that logs the value (`ENDPOINT_DATA_*` is not vaulted). Was already byte-for-byte functionally identical to the shared version — this repo's copy already used `registerSecret`, not the buggy `setSecret` (#349 fixed that half locally before the migration).                        |
| `pem-normalizer.ts`        | `@4cloudguru/pipeline-task-core` (`normalizePem`)             | Normalizes and validates a PEM-encoded private key (GCP service-account, OCI API key) regardless of its on-disk line-wrapping. Was already byte-identical to the terraform copy.                                         |
| `proxy-config.ts`          | `@4cloudguru/pipeline-task-ado`/`@4cloudguru/pipeline-task-core` (`generateIdToken`, `createAdoHttpClient`) | Built `fetch()` options routing outbound HTTPS through the agent's proxy. Its only remaining callers (the WIF token exchange, the installer's HTTP client) both already delegated their own proxy dispatch to the package -- confirmed dead via the `check-proxy-parity` gate reporting zero local callers, deleted rather than migrated (#337). |

Change any of those in the package, not here. The `check-proxy-parity` gate treats `generateIdToken`
as a package-delegated sink (like `createAdoHttpClient`): it verifies the declared
`@4cloudguru/pipeline-task-ado` floor and that it resolves a single `@4cloudguru/pipeline-task-core`
copy, rather than reading a local `fetchOptions` spread that no longer exists here.

### Commands

`init`, `validate`, `build`, `fmt`, `inspect`, `console`, `fix`, `hcl2_upgrade`, `plugins`, `version`, `custom`, and `hcp_promote`, which is not a Packer command. Commands that need cloud credentials (`build`, optionally `validate`/`console`/`custom`) call `handleProvider()`; the rest skip auth. Those four and `inspect` also call `hcpRegistry.apply()`, before `handleProvider()`, because the Azure WIF branch runs `packer inspect` on the template and that evaluates HCP data sources.

- `build` injects provider auth, supports `-only`/`-except`/`-parallel-builds`/`-on-error`/`-force`, and (when `manifestFile` is set) reads the Packer `manifest` post-processor output to set the `artifactId` and `manifestFilePath` output variables. When the template has an `hcp_packer_registry` block it also sets `hcpPackerFingerprint`, `hcpPackerBucketName` and `hcpPackerVersionId`; the fingerprint is set even when the build fails, because a rerun needs it.
- `fix` only writes a file and sets the `fixFilePath` output variable when `fixOutputFile` is explicitly set; otherwise the fixed template goes to stdout only.
- `hcp_promote` points an HCP Packer channel at a version by calling the HCP API (`src/hcp-channel.ts`). It never starts Packer, so it must not depend on Packer being installed or on a template.
- `fmt` defaults to check mode (`-check -diff`); a formatting diff fails the task.
- Credentials are injected as environment variables (never CLI args) and cleared via `EnvironmentVariableHelper.clearTrackedVariables()` in the `finally` block after every command.
  - **One ratified exception, for credential PATHS only (#344).** The OCI WIF branch passes its generated config file's *path* with `-var`, because Packer **silently skips** a `PKR_VAR_` naming a variable the template never declared — a template missing the declaration would ignore the credential and fall through to the agent's ambient OCI config. `-var` makes Packer refuse the run instead (`hcl.DiagError`, verified against packer 1.14.1). The secret is the 0600 file's contents, which never reach argv; only its path does. Extend this to a secret VALUE and the exception no longer applies — argv is visible in `ps` and echoed into the build log.

### Provider auth env conventions

`azurerm`, `oci`, and `vsphere` follow the `PKR_VAR_*` convention: the handler injects connection fields as Packer variables (`PKR_VAR_arm_*`, `PKR_VAR_oci_*`, `PKR_VAR_vsphere_*`); templates declare matching `variable` blocks and wire them to the builder source. This mirrors the Terraform extension's OCI `TF_VAR_` approach. AWS and GCP are the exception: their SDKs read well-known environment variables natively (`AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`), so no template wiring is required for those two.

> **Resolved (was: Spike S1).** `packer-plugin-azure` does **not** read `ARM_*` environment variables — auth fields (`client_id`/`client_secret`/`client_jwt`/`tenant_id`/`subscription_id`/`use_azure_cli_auth`) are HCL-only (confirmed against `builder/azure/common/client/config.go`). The Azure handler injects `PKR_VAR_arm_client_id`/`PKR_VAR_arm_subscription_id`/`PKR_VAR_arm_tenant_id` plus either `PKR_VAR_arm_client_jwt` (WIF) or `PKR_VAR_arm_client_secret` (Service Principal); the template's `azure-arm` source block must reference them (see `docs/yaml-examples.md`). For Managed Identity, the handler deliberately injects **only** `subscription_id` — `packer-plugin-azure` falls back to MSI automatically when `tenant_id`/`client_secret`/`client_jwt`/`client_cert_path`/the OIDC fields are all unset, so the template must not set those either. ADO's MSI-scheme service connection does not expose a distinct client ID for a specific user-assigned identity, so only the VM's default identity is supported. The historical `client_jwt` "x5t header" rejection of Azure DevOps-issued OIDC tokens (`hashicorp/packer-plugin-azure#451`) is fixed upstream; use a recent plugin version.

The HCP Packer registry is not a provider: `environmentServiceNameHCP` is optional next to any of them. The project ID is required, because without it Packer silently uses the oldest project. `HCP_AUTH_URL`, `HCP_AUTH_TLS`, `HCP_API_*` and `HCP_CRED_FILE` are cleared when a connection is named, and all but the last are refused in `environmentVariables`, because they decide where the client secret is sent. Under WIF the task writes a credential file and Packer exchanges the ADO token itself. Packer reads the token file again when its HCP token ends, and ADO tokens last only minutes, so `HcpRegistryCredentials` renews the file until `cleanupTempFiles()`. See `docs/initiatives/initiative-2-hcp-packer-registry-support.md`.

## Node 24 only

Every `task.json` declares only the `Node24` execution handler. `minimumAgentVersion` is 4.265.1, the
first agent with Node 24, and Microsoft removes Node 20 from the agent on February 1, 2027. After the
unit tests, each task's CI leg runs the compiled `src/index.js` through `scripts/smoke-compiled-task.js`:
the suites mock most dependencies, so only this step notices one that does not load. The exit code alone
cannot show it, because `azure-pipelines-task-lib` records an uncaught load error and lets the process
exit 0. `scripts/test-smoke-compiled-task.js` proves the check.

## Testing

Mock-runner L0 pattern (copied from the Terraform extension). Test pairs: `<Name>.ts` (mock-run setup) + `<Name>L0.ts` (the actual run), driven by `Tests/L0.ts` via `MockTestRunner`. Run with `npm test` in each task directory.

The mock-runner entry must be the task's **real** `src/index.ts`, never a re-implementation of it:
`PackerTaskV1/Tests/RunCommand.ts` now just `import '../src/index'`, and the installer's
`EntryPointInstallSuccess`/`EntryPointVerifyFail` scenarios point `TaskMockRunner` straight at
`../src/index.js`. `src/index.js` is included in each task's coverage metric (#189), and
the `check-enforced-disciplines` gate fails CI if either property regresses.

`npm run test:coverage` checks two things: the task-wide thresholds in `.nycrc.json`, and a floor for
every single file in `scripts/check-per-file-coverage.js` (#141). Files that handle credentials or
decide what is trusted are listed there and have a higher floor; add a new file of that kind to the list.

## Key Dependencies

| Package                                    | Purpose                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `azure-pipelines-task-lib`                 | ADO task SDK                                                                               |
| `azure-pipelines-tool-lib`                 | Tool download/cache (installer)                                                            |
| `azure-pipelines-tasks-securefiles-common` | Secure file download (command task)                                                        |
| `@4cloudguru/pipeline-task-ado`            | Shared ADO task primitives — env var tracking, secure temp files, OIDC token generation    |
| `@4cloudguru/pipeline-task-core`           | Shared crypto/HTTP/egress primitives — HTTP client, PEM normalization, verification typing |
| `openpgp`                                  | GPG signature verification (installer)                                                     |
| `undici`                                   | The `ProxyAgent` that `@4cloudguru/pipeline-task-ado` hands Node's built-in `fetch` as its dispatcher, in both tasks. Stays on **6.x**: Node 24's `fetch` rejects 8.x's `ProxyAgent` (`invalid onRequestStart method`). `Tests/ProxyDispatcherL0.ts` runs the real pair through a loopback proxy |
| `mocha` + `ts-node`                        | Test framework                                                                             |

## Initiatives

- [Initiative 1: Pipeline Tasks for Packer extension](docs/initiatives/initiative-1-packer-extension.md)
- [Initiative 2: HCP Packer registry support](docs/initiatives/initiative-2-hcp-packer-registry-support.md)
