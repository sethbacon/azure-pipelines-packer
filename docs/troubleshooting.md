# Pipeline Tasks for Packer — Troubleshooting

## The extension stays on 1.8.0 or an earlier version

Version 1.8.0 and earlier asked for the Azure DevOps permission **Build (read)**. The tasks never used it, and later versions ask for no permissions. Azure DevOps does not install an update that changes the permissions by itself, not even one that only removes some. Your pipelines keep working on the old version, but they get no later version, security fixes included, until an administrator authorizes the change. This is needed once in each organization:

1. Open **Organization settings** > **Extensions**. The state of **Pipeline Tasks for Packer** is **Pending review**. Select the extension.

   ![The list of installed extensions. The state of Pipeline Tasks for Packer is Pending review.](images/authorize-1-pending-review.png)

2. Select **Review**. The page still shows the old version as installed, and **Build (read)** as its permission.

   ![The page of the extension with the message that it is requesting authorization of new scopes, and the Review button. Installed version 1.8.0, latest version 1.8.1.](images/authorize-2-review.png)

3. The message speaks of new scopes, but the dialog lists only **Build (read)** under **Removed**. Select **Authorize**.

   ![The dialog that asks to authorize Pipeline Tasks for Packer. It lists Build (read) under Removed.](images/authorize-3-dialog.png)

The new version is installed right away, and the page shows no permissions. If it still shows **Build (read)**, reload it.

![The page of the extension after the authorization. Installed version 1.8.1, marked as the latest, and no permissions.](images/authorize-4-installed.png)

## "Packer was not found on the agent"

The command task could not locate the `packer` binary on the `PATH`.

- Add a **Pipeline Packer tool installer** task before the command task, or
- Ensure a pre-installed Packer is on the agent's `PATH`.

The installer prepends the binary directory to `PATH` for subsequent tasks in the same job.

## Packer reports missing plugins

Packer 1.10 and later do not include the plugins for clouds and hypervisors. Declare them in the template's `required_plugins` block and run the `init` command in the same job before `validate` and `build`.

## Installer fails with "Only HTTPS URLs are allowed"

`registryUrl` and `mirrorBaseUrl` must use `https://`. Plain HTTP is rejected before any network access.

## Installer fails with "... host ... is private or link-local and was rejected"

The installer refuses to download the Packer binary from a host that is — or resolves to — a loopback, link-local/metadata (`169.254.0.0/16`), carrier-grade-NAT (`100.64.0.0/10`), or RFC1918/ULA private address. The check runs on the initial download URL and again on every redirect hop, so a public-looking mirror that redirects (or resolves) to an internal address is refused too.

If the host really is your private or air-gapped mirror, name it explicitly:

- `mirrorAllowedHosts` for `downloadSource: mirror`
- `registryAllowedHosts` for `downloadSource: registry`

Both accept a comma- or newline-separated list; a `*.` prefix matches subdomains only. Naming a host disables the baseline private-address refusal **for that host** and pins every hop to the list. See SECURITY.md → "Security-relevant toggles".

A companion message, "... host ... is not in mirrorAllowedHosts (...)", means an allowlist *is* configured and the download (or a redirect from it) landed on a host outside it — add that host, or investigate why the mirror is redirecting off-list.

## Installer fails with a SHA256 verification error

The downloaded archive's hash did not match the published `SHA256SUMS`. This is a hard failure (possible corruption or tampering). Re-run; if it persists, verify the mirror/registry is serving the correct files for the requested version and platform.

## Installer: GPG signature unavailable

For `hashicorp` and `mirror` sources the installer verifies the `SHA256SUMS.sig` against HashiCorp's release key. If the `.sig` is missing and `requireGpgSignature` is `true` (the default), the task fails. The same applies when a mirror publishes no `SHA256SUMS` at all: that file is what the `.sig` signs, so there is nothing left to verify and the task fails rather than installing with the toggle enabled but inert. Set `requireGpgSignature: false` only for mirrors that do not serve `.sig` files — you then rely on SHA256 alone.

A download whose checksum or signature fails verification is **deleted** rather than left in the agent's temp directory, so a rejected (possibly tampered) archive never lingers on a persistent self-hosted agent.

## Installer: "Could not re-verify cached Packer"

A cached version is downloaded again and compared when it was cached without a check, or with a weaker one than this job requires.

- **As a warning**, it means the source could not be reached, and the cached version was used. With `requireOnlineReverification` or `forceOnlineReverification` the task fails instead.
- **"does not match the freshly downloaded, verified release"** means the cached copy is not the official release. Delete that version from the agent's tool cache, find out what changed it, and run the job again.
- **If the task fails with an HTTP or checksum error instead**, the source did answer, but with something that cannot be used: a sign-in page, a malformed checksum, or HTTP 403 or 404. Correct the URL or the access to the source.
- **"held files that are not part of Packer"** means an earlier version of the task had cached a whole archive, and the extra files were deleted from the tool cache. Check where they came from if you do not recognize the names.

A pinned version that is cached and verified is used without contacting the source, so it also works while the agent is offline. A version that was cached by release 1.7.1 or earlier of this extension is downloaded and compared once more, so let the agent reach the source once after the update.

## Installer: "is not the file that was installed there"

The cached Packer no longer matches the checksum that was recorded when it was installed. The task does not use it, and fails on that agent until the folder it names is deleted. Find out first what changed the file. A disk error or an interrupted copy is harmless; another job that writes to the tool cache is not.

## `latest` resolves to an unexpected version

- For `hashicorp`/`mirror`, `latest` is resolved via the HashiCorp checkpoint API. If it is unreachable the installer **fails the task** — it does not fall back to a pinned version (#78). Someone who asked for `latest` often did so precisely for security currency, so a selective outage of the version endpoint must not silently hand them a since-superseded release. Pin an explicit `packerVersion` for reproducible builds, and to be unaffected by a checkpoint outage at all.
- `latest` carries no rollback protection on any source: nothing compares the resolved version against anything previously installed, so a checkpoint or registry pointer that moves *backwards* resolves to that older version. On `hashicorp`/`mirror` the artifact is still GPG-verified against the embedded HashiCorp key, so the residual is a genuine, signed, **older** release rather than a forged one; the `registry` source has no signature chain, only a checksum from the same host. Pinning `packerVersion` is the supported mitigation.
- For `registry`, `latest` is whatever the registry's `packer` mirror reports as latest.

## Build fails with cloud authentication errors

Confirm the **provider** input matches the service connection you supplied and that the connection has the required permissions:

| Provider  | Env injected | Common cause of failure |
| --------- | ------------ | ----------------------- |
| `azurerm` | `PKR_VAR_arm_*` | Template does not declare/wire the `arm_*` variables (see below); for WIF, the federated credential subject must match the pipeline |
| `aws`     | `AWS_*` | Wrong region, missing role trust policy (WIF), or expired keys |
| `gcp`     | `GOOGLE_APPLICATION_CREDENTIALS` | Service account lacks Compute permissions; WIF pool/provider IDs incorrect |
| `oci`     | `PKR_VAR_oci_*` | Template does not declare/use the `oci_*` variables (see below) |
| `vsphere` | `PKR_VAR_vsphere_*` | Template does not declare/use the `vsphere_*` variables, or TLS verification fails |

## HCP Packer: the build stops, or metadata goes to the wrong project

- **The build stops before any image is built.** When the template has an `hcp_packer_registry` block, Packer signs in to HCP first and stops if it cannot. Check that `environmentServiceNameHCP` is set, that the service principal key has not been deleted, and that the principal has the Contributor role on the project.
- **"is not a valid HCP project ID"** means the connection or `hcpProjectId` holds the project's name. Use its ID, which is a UUID.
- **Metadata is in another project.** Packer older than 1.9.1 ignores the project ID, and a service principal that belongs to one project needs 1.9.3. Install 1.9.3 or later.
- **"Cleared the inherited environment variable 'HCP_…'"** means the agent sets an HCP variable that would redirect the credentials of the connection or replace them. Remove it from the agent.
- **"The version associated to the fingerprint … is complete"** means `HCP_PACKER_BUILD_FINGERPRINT` has a value that an earlier build of the bucket finished with. [Use a new value for every run](yaml-examples.md#rerun-a-failed-build-into-the-same-hcp-packer-version).
- **`hcpPackerVersionId` is empty.** Packer reports the bucket and the version only for a source that finished. When every source failed, only `hcpPackerFingerprint` is set. All three are empty when the template has no `hcp_packer_registry` block, when `HCP_PACKER_REGISTRY` is `off`, and with `-machine-readable` in `commandOptions`.
- **"requires both HCP_CLIENT_ID and HCP_CLIENT_SECRET"** with Workload Identity Federation means Packer is older than 1.14.2.
- **"exchange token status code …"** means HCP refused the pipeline's token. Compare the issuer, the audience and the `--conditional-access` statement of the workload identity provider with [the setup guide](wif-setup.md#hcp-packer-registry). The names in the statement must match the organization, project and service connection exactly.
- **"HCP did not accept PATCH … HTTP 404"** from `hcp_promote` means the bucket, the channel or the version does not exist in the project of the connection. The task does not create channels.
- **"hcpVersionFingerprint '$(…)' is not a valid URL path segment"** means the variable was never set. Check the name of the build step, and [how to read it from another stage](yaml-examples.md#end-to-end-hcp-packer-pipeline). A stage can only read the output variables of stages that are in its `dependsOn`.

## Azure / OCI / vSphere: credentials seem to be ignored

`packer-plugin-azure`, `packer-plugin-oracle`, and `packer-plugin-vsphere` do not read plugin-native environment variables for credentials — all three handlers expose the connection as **Packer variables** (`PKR_VAR_arm_*`, `PKR_VAR_oci_*`, `PKR_VAR_vsphere_*`) instead. Your template must declare matching `variable` blocks and wire them to the builder `source`. See the [YAML examples](yaml-examples.md#build--azure) for the exact variable names and a sample source block for each provider.

**"does not declare 'variable "…"'"** (Azure and OCI) means the template has no variable for the credential. Packer ignores a value for a variable that is not declared, and the plugin would then sign in as the agent itself: through its managed identity, or its `~/.oci/config`. Declare the variable and use it in the source block. If the build is meant to use the agent's own OCI configuration, set `provider` to `none`.

## Azure Workload Identity Federation token issues

WIF token generation requires the pipeline to allow OAuth token access and the service connection to be configured for federation. The Azure handler injects `PKR_VAR_arm_client_id`, `PKR_VAR_arm_tenant_id`, and `PKR_VAR_arm_client_jwt` — your template's `azure-arm` source block must reference `var.arm_client_jwt` as `client_jwt` (see [YAML examples](yaml-examples.md#build--azure)). If `packer-plugin-azure` reports an authentication error: verify the federated credential on the app registration trusts your pipeline's subject; verify the template actually references the injected variables (a template written for the Terraform extension's `ARM_*` env-var convention will NOT pick up Azure credentials here); and use a plugin version that includes the fix for [hashicorp/packer-plugin-azure#451](https://github.com/hashicorp/packer-plugin-azure/issues/451) (older versions reject Azure DevOps-issued OIDC tokens with an "x5t header" error). See [docs/wif-setup.md](wif-setup.md) for least-privilege federated-credential setup across all four WIF-capable providers (Azure/AWS/GCP/OCI).

## Build fails partway through with `AADSTS700024` or another mid-build auth error

The Azure DevOps token used for Workload Identity Federation is valid for minutes, and the cloud session exchanged from it is time-limited too.

- **Azure**: the plugin takes the token as a fixed value, so it cannot be renewed. A build that outlasts the first session fails with `AADSTS700024: Client assertion is not within its valid time range`. This is not a misconfiguration. For long builds, switch to a connection that uses a Managed Identity.
- **AWS, GCP and OCI**: the task renews the token while Packer runs. If the step log has the warning `Could not renew the sign-in token of the service connection`, the reason is in that line. Without the warning, check that the clock of the agent is synchronized. Up to version 1.8.1 these tokens were not renewed, so a long build failed after about an hour: update the extension.

See [Long-running builds and WIF token lifetime](wif-setup.md#long-running-builds-and-wif-token-lifetime).

## Resources are left behind after a build is cancelled

When a run is cancelled, the task tells Packer to stop and waits while it deletes the temporary VMs, disks and resource groups it created. The agent limits that wait: by default it sends a second signal after 7.5 seconds and kills the process 2.5 seconds later, which is often too short for a cloud provider to delete a VM.

To allow more time, set the `PROCESS_SIGINT_TIMEOUT` pipeline variable to a number of milliseconds, for example `240000` for four minutes. Keep it below the job's `cancelTimeoutInMinutes` (five minutes by default) and raise that too if you need longer. The task itself stops waiting after five minutes.

If the log says that Packer had not finished stopping, look for resources with a `packer` or `pkr` prefix in the cloud account.

## A logging command printed by a script in the template has no effect

The agent acts on any `##vso[...]` text in a task's output, including text that comes from the machine being built. To stop that text from setting this task's output variables, the task changes the marker to `##_vso[...]` in everything Packer prints, so the agent shows it as ordinary text. Only `##vso[task.setsecret]` still works, so that a script can mask a value. To log an issue or set a variable, use a later script step.

## `artifactId` output variable is empty

`artifactId` is only set when `manifestFile` points at the output of a [`manifest` post-processor](https://developer.hashicorp.com/packer/docs/post-processors/manifest) in your template. Add the post-processor and set `manifestFile` to its `output` path.

It is also left empty, with a warning, when the manifest was not written by this build: the build failed before producing an artifact, or the file was left by an earlier run or is committed to the repository.

It is empty, with a warning, when the id contains anything other than letters, digits and `. _ : / , @ + -`, or starts with a character other than a letter, digit or `/`. The template writes this value, and `$(artifactId)` is pasted into later scripts as text, so spaces, quotes and other shell characters could add arguments or run commands. Ids from the usual cloud builders fit. Two that may not are a vSphere VM name with spaces, because the vSphere builders use the VM name as the id, and an Azure resource group with parentheses in its name. Rename them, or read the value from the file at `$(<step name>.manifestFilePath)` with a JSON parser.

`artifactId_<build name>` follows the same rules. It is also not set when the build name contains anything other than letters, digits, `_` and `-`, or when one name has several ids. If the template builds several images, a warning lists the names without a variable.

## `fmt` fails the build

`fmt` defaults to check mode (`-check -diff`). A non-zero exit means files are not canonically formatted — run `packer fmt` locally, or set `fmtWrite: true` to reformat in place. With `fmtWrite: true` the task shows the differences and writes them, and does not fail because of them, whatever `fmtCheck` says. With both `fmtCheck: false` and `fmtWrite: false`, it lists the files that are not formatted and changes nothing; versions up to 1.7.2 rewrote them.

## Plugin download is rate-limited

`packer init` and `packer plugins install` download plugins from GitHub, which is rate-limited for anonymous requests. Either input on those commands supplies a token, passed as `PACKER_GITHUB_API_TOKEN`:

- **`githubServiceConnection`** — a GitHub service connection. Preferred: the credential lives in the organization's service-connection store and is rotated there, never appearing in the pipeline definition. Takes precedence when both are set. If the connection is named but supplies no token the task fails rather than falling back, so a misconfigured connection is not mistaken for an unauthenticated download.
- **`githubToken`** — a password-typed field. Reference a pipeline secret variable (`$(GITHUB_TOKEN)`) rather than pasting a literal: a literal is stored in the pipeline definition.

During `init` and the `plugins` commands Packer checks each plugin against the `SHA256SUMS` file published in the same release. It does not verify a signature, and `required_plugins` pins versions, not hashes. The task adds no plugin allowlist or checksum policy of its own. Pin exact plugin versions and sources in the template's `required_plugins` block, and see [SECURITY.md](../SECURITY.md) for what that does and does not protect against.

## Behind a proxy

The installer honours the agent's proxy configuration (`tasks.getHttpProxyConfiguration()`). Ensure the agent's proxy is configured so it can reach `releases.hashicorp.com`, `checkpoint-api.hashicorp.com`, and your registry/mirror.

The default `hashicorp` source does not need the agent to resolve public names itself. The `registry` and `mirror` sources do, because the installer refuses a host that resolves to a private address. If the agent cannot resolve the host ("getaddrinfo ENOTFOUND"), name it in `registryAllowedHosts` or `mirrorAllowedHosts`; a named host is not looked up. A pinned version that is already cached and verified needs neither.

### Downloading `secureVarsFile` fails with a certificate error

**Symptom:** On a self-hosted agent with a proxy, a step with `secureVarsFile` fails with `self-signed certificate in certificate chain` or `unable to get local issuer certificate`.

**Cause:** On an agent with a proxy, the download from Azure DevOps used to accept any certificate. It is now verified as on every other agent. A proxy that inspects TLS traffic presents certificates of its own authority, which the agent has to trust.

**Fix:** Set the environment variable `NODE_EXTRA_CA_CERTS` to the path of the authority's certificate (PEM) for the agent process, for example in the agent's `.env` file, and restart the agent. An agent that was configured with `--sslcacert` or `--sslskipcertvalidation` keeps that setting.
