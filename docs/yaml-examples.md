# Pipeline Tasks for Packer — YAML Examples

## Task reference

- [`PipelinePackerInstaller@1`](#pipelinepackerinstaller1) — install Packer
- [`PipelinePacker@1`](#pipelinepacker1) — run Packer commands
- [End-to-end image factory](#end-to-end-image-factory) — install → init → validate → build
- [HCP Packer](#build-with-hcp-packer) — [build and record](#build-with-hcp-packer), [sign in without a secret](#sign-in-without-a-stored-secret), [use the version later](#use-the-hcp-packer-version-in-later-steps), [rerun a failed build](#rerun-a-failed-build-into-the-same-hcp-packer-version), [start from an image in a channel](#start-from-an-image-in-a-channel), [release](#hcp_promote), [go back](#go-back-to-an-earlier-image)
- [End-to-end HCP Packer pipeline](#end-to-end-hcp-packer-pipeline) — build → test → approve → release
- [Chaining a built image into Terraform](#chaining-a-built-image-into-terraform)
- [Other inputs](#other-inputs)

---

## PipelinePackerInstaller@1

Install a specific version of Packer on the pipeline agent and prepend it to `PATH`.

### Install the latest Packer

```yaml
- task: PipelinePackerInstaller@1
  displayName: 'Install Packer (latest)'
  inputs:
    packerVersion: 'latest'
```

### Install a pinned version

```yaml
- task: PipelinePackerInstaller@1
  displayName: 'Install Packer 1.12.0'
  inputs:
    packerVersion: '1.12.0'
```

### Download from a custom mirror

The mirror must serve files at the same path structure as `releases.hashicorp.com/packer`.

```yaml
- task: PipelinePackerInstaller@1
  inputs:
    packerVersion: '1.12.0'
    downloadSource: 'mirror'
    mirrorBaseUrl: 'https://artifacts.example.com/hashicorp/packer'
    # Optional. Empty (the default) refuses any mirror host that is, or resolves
    # to, a loopback/link-local/metadata/CGNAT/private address -- on the initial
    # URL and on every redirect hop. Set it to pin a deliberately private or
    # air-gapped mirror; '*.' matches subdomains only. See SECURITY.md.
    mirrorAllowedHosts: 'artifacts.example.com'
    requireChecksum: true
```

### Download from a private registry backend

Points at a registry that mirrors the `packer` binary with the `terraform-registry-backend` API. The installer sends two requests, with `registryMirrorName` as `<name>`:

| Request | Answer |
| --- | --- |
| `GET <registryUrl>/terraform/binaries/<name>/versions/latest` | `version`. Only sent for `packerVersion: latest` |
| `GET <registryUrl>/terraform/binaries/<name>/versions/<version>/<os>/<arch>` | `download_url` (https) and `sha256` of the zip file |

```yaml
- task: PipelinePackerInstaller@1
  inputs:
    packerVersion: 'latest'
    downloadSource: 'registry'
    registryUrl: 'https://registry.example.com'
    registryMirrorName: 'packer'
    # Optional. Same shape as mirrorAllowedHosts, applied to the storage host the
    # registry hands the download off to (and to every redirect hop from it).
    # Add the registry's own host if it serves the files itself, or if it is on a
    # private address.
    registryAllowedHosts: '*.s3.amazonaws.com'
```

A pinned version that is already cached and verified on the agent is used without contacting the source, so it also works while the agent is offline. `latest` always needs the source.

After this task, `$(packerLocation)` holds the binary path and `$(packerDownloadedFrom)` records the source (`hashicorp`, `registry:<url>`, `mirror:<url>`, or `cache`).

---

## PipelinePacker@1

The examples show one step each. Packer 1.10 and later do not include the plugins for clouds and hypervisors, so run [`init`](#init) in the same job before `validate` and `build`.

### init

```yaml
- task: PipelinePacker@1
  displayName: 'packer init'
  inputs:
    command: 'init'
    templatePath: './images/ubuntu'
    upgradePlugins: true
    # Optional: avoid GitHub plugin-download rate limits
    # Preferred: the token lives in the service-connection store, not the
    # pipeline definition. Falls back to githubToken when unset.
    githubServiceConnection: 'my-github-connection'
    # githubToken: $(GITHUB_TOKEN)   # alternative; use a secret variable, never a literal
```

Plugin verification and source selection are performed by Packer, which checks each plugin against the checksum file in the same release but verifies no signature. Pin exact plugin versions and sources in the template's `required_plugins` block (it records versions, not hashes), and use `upgradePlugins` only when updating those dependencies intentionally. The task does not add a separate plugin allowlist or checksum policy; see [SECURITY.md](../SECURITY.md).

### validate

```yaml
- task: PipelinePacker@1
  displayName: 'packer validate'
  inputs:
    command: 'validate'
    provider: 'azurerm'
    environmentServiceNameAzureRM: 'my-azure-connection'
    templatePath: './images/ubuntu'
    variableFiles: |
      ./images/ubuntu/prod.pkrvars.hcl
```

### fmt (formatting gate)

`fmt` defaults to check mode (`-check -diff`); a formatting difference fails the task.

```yaml
- task: PipelinePacker@1
  displayName: 'packer fmt check'
  inputs:
    command: 'fmt'
    templatePath: '.'
    fmtRecursive: true
```

### build — Azure

`packer-plugin-azure`'s credential fields (`client_id`/`client_secret`/`client_jwt`/`tenant_id`/`subscription_id`) are HCL-only, not environment variables. The Azure connection is exposed to the template as `PKR_VAR_arm_*` variables (`PKR_VAR_arm_client_id`, `PKR_VAR_arm_subscription_id`, and either `PKR_VAR_arm_client_jwt` for Workload Identity Federation or `PKR_VAR_arm_client_secret` for a Service Principal). Declare matching variables in your template and wire them to the `azure-arm` source. One exception: the plugin does read the bare `ARM_METADATA_URL` environment variable directly (to select the Azure cloud endpoint) -- this task neutralizes any inherited value before each build so it can't redirect where credentials are exchanged.

```yaml
- task: PipelinePacker@1
  displayName: 'Build Azure managed image'
  inputs:
    command: 'build'
    provider: 'azurerm'
    environmentServiceNameAzureRM: 'my-azure-connection'   # WIF recommended
    templatePath: './images/ubuntu'
    packerVariables: |
      image_version=$(Build.BuildNumber)
    manifestFile: './images/ubuntu/manifest.json'
```

```hcl
# images/ubuntu/variables.pkr.hcl
variable "arm_client_id" {
  type    = string
  default = ""
}

variable "arm_subscription_id" {
  type    = string
  default = ""
}

variable "arm_tenant_id" {
  type    = string
  default = ""
}

variable "arm_client_jwt" {
  type      = string
  default   = ""
  sensitive = true
}

variable "arm_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}

source "azure-arm" "ubuntu" {
  client_id       = var.arm_client_id
  subscription_id = var.arm_subscription_id
  tenant_id       = var.arm_tenant_id
  client_jwt      = var.arm_client_jwt
  client_secret   = var.arm_client_secret
  # ... image/build settings
}
```

For a connection to **Azure Government or Azure China**, also declare `arm_cloud_environment_name` with `default = "Public"` and set `cloud_environment_name = var.arm_cloud_environment_name` in the source block. The task fills it in from the service connection. Without it the plugin signs in to public Azure and fails.

A **legacy JSON** template does not receive these as variables. Read each one through the `env` function, for example `"arm_client_jwt": "{{env `PKR_VAR_arm_client_jwt`}}"`; the task refuses a JSON template that never reads the credential.

For **Managed Identity**, the task injects only the subscription and cloud variables. Use the same template as above: declare `arm_tenant_id`/`arm_client_jwt`/`arm_client_secret` with `default = ""` **and wire them into the `azure-arm` source block**. While they are empty, `packer-plugin-azure` uses the VM's managed identity.

> **Declare the variables and wire them.** If the service connection is later changed to workload identity federation or a service principal, a template that does not use the injected credential signs in as the agent VM's managed identity instead of failing (#332). There are two ways to get there, and the task handles them differently:
>
> - **Not declared:** Packer silently ignores a `PKR_VAR_` for a variable the template never declared. The task refuses to run.
> - **Declared but never referenced:** Packer accepts this too. The task warns, but the build continues.
>
> The task cannot see every case. It does not check that the reference reaches the right argument, and it does not notice a value set in an `*.auto.pkrvars.hcl` file, `variableFiles` or a `-var` argument, all of which override `PKR_VAR_`. Do not set the `arm_*` credential variables in any of those, not even to an empty string.

ADO's MSI-scheme service connection does not expose a distinct client ID for a specific user-assigned identity, so only the VM's default identity is supported.

WIF requires a recent `packer-plugin-azure` version — older releases reject Azure DevOps-issued OIDC tokens with an "x5t header" error ([hashicorp/packer-plugin-azure#451](https://github.com/hashicorp/packer-plugin-azure/issues/451), fixed upstream).

### build — AWS (static keys)

```yaml
- task: PipelinePacker@1
  displayName: 'Build AMI'
  inputs:
    command: 'build'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-connection'
    environmentAuthSchemeAWS: 'ServiceConnection'
    awsRegion: 'us-east-1'
    templatePath: './images/amazon-linux'
    onlyBuilds: 'amazon-ebs.al2023'
```

### build — AWS (Workload Identity Federation)

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-oidc-connection'
    environmentAuthSchemeAWS: 'WorkloadIdentityFederation'
    awsRegion: 'us-east-1'
    awsRoleArn: 'arn:aws:iam::123456789012:role/packer-builder'
    templatePath: './images/amazon-linux'
```

### build — Google Cloud

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'gcp'
    environmentServiceNameGCP: 'my-gcp-connection'
    environmentAuthSchemeGCP: 'ServiceConnection'
    templatePath: './images/gce'
```

For WIF, set `environmentAuthSchemeGCP: 'WorkloadIdentityFederation'` and supply
`gcpProjectNumber`, `gcpWorkloadIdentityPoolId`, `gcpWorkloadIdentityProviderId`,
and `gcpServiceAccountEmail`.

### build — Oracle Cloud (OCI)

The OCI connection fields are exposed to the template as `PKR_VAR_oci_*` variables. Declare matching variables in your template and wire them to the `oracle-oci` source. With an API key, the task fails when the template does not declare `oci_key_file`, because the plugin would then sign in with the agent's own `~/.oci/config`. The other fields may be set in the template instead.

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'oci'
    environmentServiceNameOCI: 'my-oci-connection'
    templatePath: './images/oci'
```

```hcl
# images/oci/variables.pkr.hcl
variable "oci_tenancy_ocid" { type = string }
variable "oci_user_ocid" { type = string }
variable "oci_region" { type = string }
variable "oci_fingerprint" { type = string }
variable "oci_key_file" { type = string }

# Optional but recommended. The task pins this to a path that cannot resolve,
# which stops the plugin reading a stray ~/.oci/config on a self-hosted agent
# as a second credential provider. Declaring the variable is what activates
# that defense -- Packer silently ignores a PKR_VAR_ for a variable the
# template never declared, so a template without this line simply doesn't get
# it. Leave the default empty so the template still works outside the task.
variable "oci_access_cfg_file" {
  type    = string
  default = ""
}

source "oracle-oci" "instance" {
  tenancy_ocid    = var.oci_tenancy_ocid
  user_ocid       = var.oci_user_ocid
  region          = var.oci_region
  fingerprint     = var.oci_fingerprint
  key_file        = var.oci_key_file
  access_cfg_file = var.oci_access_cfg_file
  # ...
}
```

### build — Oracle Cloud (OCI) with Workload Identity Federation

No API key is stored: the task exchanges the pipeline's OIDC token for a short-lived OCI User Principal Session Token and writes a generated OCI config file referencing it. Setup steps are in [wif-setup.md](wif-setup.md#oracle-cloud-oci).

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'oci'
    environmentServiceNameOCI: 'my-oci-connection'
    environmentAuthSchemeOCI: 'WorkloadIdentityFederation'
    ociWifTenancyOcid: 'ocid1.tenancy.oc1..aaaa...'
    ociWifRegion: 'us-ashburn-1'
    ociWifIdentityDomainUrl: 'https://idcs-0123456789abcdef0123456789abcdef.identity.oraclecloud.com'
    ociWifClientId: 'abc123def456'
    templatePath: './images/oci'
```

The template must declare `oci_access_cfg_file` and wire it to `access_cfg_file`. The task passes it with `-var`, so a missing declaration is a hard Packer error rather than a silent fall-through to the agent's ambient OCI config.

```hcl
# images/oci/variables.pkr.hcl
variable "oci_access_cfg_file" {
  type    = string
  default = ""
}

source "oracle-oci" "instance" {
  access_cfg_file = var.oci_access_cfg_file
  # tenancy_ocid / user_ocid / fingerprint / key_file are deliberately absent.
  # They must stay unset so the plugin falls through to the config file above;
  # a value in any of them is resolved first and the session token is ignored.
  # ...
}
```

One template for both schemes: give every `oci_*` variable `default = ""` and set the API-key fields from their variables. Under WIF those resolve to `""`, the plugin's raw configuration provider errors per-field, and the chain falls through to `access_cfg_file`. Do not "fix" the empty defaults — they are what makes the fall-through work.

### build — VMware vSphere

The vSphere connection is exposed as `PKR_VAR_vsphere_*` variables.

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'vsphere'
    environmentServiceNameVSphere: 'my-vcenter-connection'
    vsphereInsecureConnection: true   # self-signed vCenter cert only -- see SECURITY.md; never use in production
    templatePath: './images/vsphere'
```

```hcl
variable "vsphere_server" {
  type = string
}

variable "vsphere_user" {
  type = string
}

variable "vsphere_password" {
  type      = string
  sensitive = true
}

variable "vsphere_insecure_connection" {
  type    = bool
  default = false
}

source "vsphere-iso" "ubuntu" {
  vcenter_server = var.vsphere_server
  username       = var.vsphere_user
  password       = var.vsphere_password

  # Required for the vsphereInsecureConnection input to have any effect.
  insecure_connection = var.vsphere_insecure_connection
  # ...
}
```

`vsphereInsecureConnection` only sets `PKR_VAR_vsphere_insecure_connection`. If the template does not declare that variable and wire it to `insecure_connection`, Packer ignores it silently and the build still fails on the self-signed certificate. Keep the `false` default so that certificates are verified whenever the input is off.

### build — local / hypervisor builders (Docker, QEMU, etc.)

Use `provider: 'none'` for builders that need no cloud credentials. Pass any builder-specific settings via `environmentVariables`.

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'none'
    templatePath: './images/docker'
    environmentVariables: |
      DOCKER_BUILDKIT=1
```

### build with HCP Packer

An HCP service connection lets Packer push build metadata to an [HCP Packer registry](https://developer.hashicorp.com/hcp/docs/packer). It is separate from `provider`, so it works next to any of them.

1. In HCP, create a service principal with the Contributor role on the project that holds the registry, and generate a key for it. To store no key, see [below](#sign-in-without-a-stored-secret).
2. In Azure DevOps, create a **Pipeline HCP for Packer** service connection with the key's client ID and client secret, and the ID of the HCP project.
3. Name the connection on the step:

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-service-connection'
    environmentServiceNameHCP: 'my-hcp-service-connection'
    templatePath: './images/ubuntu'
```

The bucket and its labels go in the template's [`hcp_packer_registry`](https://developer.hashicorp.com/packer/docs/templates/hcl_templates/blocks/build/hcp_packer_registry) block. Before Packer 1.12.1 it belongs inside the `build` block instead:

```hcl
hcp_packer_registry {
  bucket_name = "ubuntu"
  description = "Hardened Ubuntu base image"
}

build {
  sources = ["source.amazon-ebs.ubuntu"]
}
```

- **Packer 1.9.3 or later is required** for a service principal that belongs to one project. For one that belongs to the organization, 1.9.1 is enough; older versions ignore `HCP_PROJECT_ID`.
- `hcpProjectId` selects another project for one step, if the service principal has access to it.
- For an organization in HCP Europe, set the variable `HCP_GEOGRAPHY` to `eu`, on the pipeline or in `environmentVariables`. Packer and `hcp_promote` both read it. The addresses come from HashiCorp's source code; this has not been tested with a European organization.
- `build`, `validate`, `inspect`, `console` and `custom` get the credentials. `inspect` and `console` use them when the template reads from the registry, for example with the `hcp-packer-artifact` data source, but Packer does not report a failed sign-in for these two. `validate` uses them only with `-evaluate-datasources` in `commandOptions`.
- Packer saves its HCP access token in `~/.config/hcp/creds-cache.json`, in the home folder of the agent's user. The task removes that token after the command, so later jobs on a self-hosted agent cannot use it.
- The task passes the connection to Packer as `HCP_CLIENT_ID`, `HCP_CLIENT_SECRET` and `HCP_PROJECT_ID`, and removes them after the command. Without a connection it leaves these variables alone, so a pipeline that maps them with `env` on the step still works. When you map them yourself, always set `HCP_PROJECT_ID`: it is mandatory if the service principal belongs to one project, and otherwise Packer uses the oldest project it can see. Do not use the `environmentVariables` input, which is not meant for secrets.

#### Sign in without a stored secret

With Workload Identity Federation the service connection holds only the project ID, and HCP trusts the pipeline's own token. Set it up once with [the guide](wif-setup.md#hcp-packer-registry), then name the provider on the step. This needs Packer 1.14.2 or later.

```yaml
- task: PipelinePacker@1
  name: imageBuild
  inputs:
    command: 'build'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-service-connection'
    environmentServiceNameHCP: 'my-hcp-service-connection'
    environmentAuthSchemeHCP: 'WorkloadIdentityFederation'
    hcpWorkloadProviderResourceName: 'iam/project/<HCP_PROJECT_ID>/service-principal/azure-devops/workload-identity-provider/azure-devops'
    templatePath: './images/ubuntu'
```

The last two inputs work the same way on every command that takes an HCP connection, including `hcp_promote`.

#### Use the HCP Packer version in later steps

`build` reads what Packer reports about the registry and sets three output variables. Give the step a `name:` to read them:

| Variable | Value |
| --- | --- |
| `hcpPackerBucketName` | The bucket the build pushed metadata to |
| `hcpPackerVersionId` | The ID of the version in that bucket |
| `hcpPackerFingerprint` | The fingerprint of that version. It is also set when the build fails |

```yaml
- task: PipelinePacker@1
  name: imageBuild
  inputs:
    command: 'build'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-service-connection'
    environmentServiceNameHCP: 'my-hcp-service-connection'
    templatePath: './images/ubuntu'

- script: echo "Pushed version $(imageBuild.hcpPackerVersionId) to $(imageBuild.hcpPackerBucketName)"
```

They are read from another job or stage [in the same way as `artifactId`](#chaining-a-built-image-into-terraform). When a template builds several sources and some fail, all three are set as long as one source finished.

#### Rerun a failed build into the same HCP Packer version

A template with several sources can fail halfway, for example when one cloud has an outage. Packer gives every run a new fingerprint, so a rerun normally starts a new version and builds everything again. Set the fingerprint yourself, and the rerun continues the version it started: Packer skips the sources that are already done and builds only the rest.

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-service-connection'
    environmentServiceNameHCP: 'my-hcp-service-connection'
    templatePath: './images/ubuntu'
    environmentVariables: |
      HCP_PACKER_BUILD_FINGERPRINT=ado-$(Build.BuildId)
```

`$(Build.BuildId)` stays the same when you select **Rerun failed jobs**, and is different for every new run.

- **A completed version cannot be built again.** If a later step in the same job fails, a rerun starts the job from the beginning, and Packer stops because the version is complete. Put steps that can fail after the build in another job.
- **Use each fingerprint once per bucket.** If one run builds two templates into the same bucket, add something to tell them apart, such as `ado-$(Build.BuildId)-arm64`.

#### Start from an image in a channel

A template can use an image from HCP Packer as its base, so that every application image starts from the released base image. The template looks up the version in a channel and then the image for one cloud and region. These data sources need Packer 1.10.1 or later.

```hcl
data "hcp-packer-version" "base" {
  bucket_name  = "ubuntu"
  channel_name = "production"
}

data "hcp-packer-artifact" "base" {
  bucket_name         = "ubuntu"
  version_fingerprint = data.hcp-packer-version.base.fingerprint
  platform            = "aws"
  region              = "us-east-1"
}

source "amazon-ebs" "app" {
  source_ami = data.hcp-packer-artifact.base.external_identifier
  # ...
}
```

Name the HCP connection on every step that reads the template. `validate` looks up the image only with `-evaluate-datasources`; add it to find a missing channel or image before the build starts.

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'validate'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-service-connection'
    environmentServiceNameHCP: 'my-hcp-service-connection'
    templatePath: './images/app'
    commandOptions: '-evaluate-datasources'

- task: PipelinePacker@1
  inputs:
    command: 'build'
    provider: 'aws'
    environmentServiceNameAWS: 'my-aws-service-connection'
    environmentServiceNameHCP: 'my-hcp-service-connection'
    templatePath: './images/app'
```

### hcp_promote

Templates and Terraform configurations usually read an image through a [channel](https://developer.hashicorp.com/hcp/docs/packer/manage/channel) of its HCP Packer bucket, such as `production`. `hcp_promote` points a channel at a version, so a pipeline can release an image after it was tested.

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'hcp_promote'
    environmentServiceNameHCP: 'my-hcp-service-connection'
    hcpBucketName: '$(imageBuild.hcpPackerBucketName)'
    hcpChannelName: 'production'
    hcpVersionFingerprint: '$(imageBuild.hcpPackerFingerprint)'
```

This step runs in the same job as the build step named `imageBuild`. To test the image and ask for approval first, see [End-to-end HCP Packer pipeline](#end-to-end-hcp-packer-pipeline).

- It calls the HCP API itself, so the job does not need Packer or the template.
- The channel must exist. Create it once in HCP. `latest` is managed by HCP and cannot be set.
- The service principal needs the Contributor role on the project. Both ways to sign in work, including [Workload Identity Federation](wif-setup.md#hcp-packer-registry).

#### Go back to an earlier image

Point the channel at the version that worked before. Its fingerprint is on the version's page in HCP and in the log of the pipeline that released it. A small pipeline that asks for the fingerprint when it is started:

```yaml
trigger: none

parameters:
  - name: fingerprint
    displayName: 'Fingerprint of the version to go back to'
    type: string

steps:
  - task: PipelinePacker@1
    inputs:
      command: 'hcp_promote'
      environmentServiceNameHCP: 'my-hcp-service-connection'
      hcpBucketName: 'ubuntu'
      hcpChannelName: 'production'
      hcpVersionFingerprint: '${{ parameters.fingerprint }}'
```

### plugins

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'plugins'
    pluginsSubCommand: 'install'
    pluginSource: 'github.com/hashicorp/azure'
    pluginVersion: '2.3.0'
```

### inspect / console / fix / hcl2_upgrade / version

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'inspect'
    templatePath: './images/ubuntu'

- task: PipelinePacker@1
  inputs:
    command: 'console'
    templatePath: './images/ubuntu'
    consoleExpression: 'var.image_version'

- task: PipelinePacker@1
  inputs:
    command: 'fix'
    templatePath: './legacy/template.json'
    fixOutputFile: './legacy/template.fixed.json'   # without it, the result is only printed

- task: PipelinePacker@1
  inputs:
    command: 'hcl2_upgrade'
    templatePath: './legacy/template.json'
    hclOutputFile: './images/ubuntu/ubuntu.pkr.hcl'

- task: PipelinePacker@1
  inputs:
    command: 'version'
```

### custom

Escape hatch for any command or flag combination not surfaced as a dedicated input.

```yaml
- task: PipelinePacker@1
  inputs:
    command: 'custom'
    customCommand: 'fmt'
    commandOptions: '-check -recursive .'
```

---

## End-to-end image factory

```yaml
steps:
  - task: PipelinePackerInstaller@1
    displayName: 'Install Packer'
    inputs:
      packerVersion: 'latest'

  - task: PipelinePacker@1
    displayName: 'packer init'
    inputs:
      command: 'init'
      templatePath: './images/ubuntu'

  - task: PipelinePacker@1
    displayName: 'packer fmt (check)'
    inputs:
      command: 'fmt'
      templatePath: './images/ubuntu'

  - task: PipelinePacker@1
    displayName: 'packer validate'
    inputs:
      command: 'validate'
      provider: 'azurerm'
      environmentServiceNameAzureRM: 'my-azure-connection'
      templatePath: './images/ubuntu'

  - task: PipelinePacker@1
    displayName: 'packer build'
    inputs:
      command: 'build'
      provider: 'azurerm'
      environmentServiceNameAzureRM: 'my-azure-connection'
      templatePath: './images/ubuntu'
      manifestFile: './images/ubuntu/manifest.json'
```

---

## End-to-end HCP Packer pipeline

This pipeline builds an image and records it in HCP Packer, tests it, waits for an approval, and then points the `production` channel at it. It stores no HCP secret; with a client ID and secret in the connection, leave out the two Workload Identity Federation inputs.

Before the first run:

- Create the [service connection and the workload identity provider](wif-setup.md#hcp-packer-registry).
- Create the `production-images` [environment](https://learn.microsoft.com/azure/devops/pipelines/process/environments) in Azure DevOps and add an [approval](https://learn.microsoft.com/azure/devops/pipelines/process/approvals) to it.
- Add an [`hcp_packer_registry`](#build-with-hcp-packer) block and a [`manifest`](https://developer.hashicorp.com/packer/docs/post-processors/manifest) post-processor to the template. The test stage gets the image ID from the manifest.
- Create the `production` channel before the first release. A channel belongs to a bucket, and the first build creates the bucket, so you can add the channel while the `Release` stage waits for approval.

```yaml
trigger:
  branches:
    include: [main]

variables:
  hcpProvider: 'iam/project/<HCP_PROJECT_ID>/service-principal/azure-devops/workload-identity-provider/azure-devops'

stages:
  - stage: Build
    jobs:
      - job: image
        steps:
          - task: PipelinePackerInstaller@1
            displayName: 'Install Packer'
            inputs:
              packerVersion: 'latest'

          - task: PipelinePacker@1
            displayName: 'packer init'
            inputs:
              command: 'init'
              templatePath: './images/ubuntu'

          - task: PipelinePacker@1
            displayName: 'packer validate'
            inputs:
              command: 'validate'
              provider: 'aws'
              environmentServiceNameAWS: 'my-aws-service-connection'
              templatePath: './images/ubuntu'

          - task: PipelinePacker@1
            name: imageBuild
            displayName: 'packer build'
            inputs:
              command: 'build'
              provider: 'aws'
              environmentServiceNameAWS: 'my-aws-service-connection'
              environmentServiceNameHCP: 'my-hcp-service-connection'
              environmentAuthSchemeHCP: 'WorkloadIdentityFederation'
              hcpWorkloadProviderResourceName: '$(hcpProvider)'
              templatePath: './images/ubuntu'
              manifestFile: './images/ubuntu/manifest.json'

  - stage: Test
    dependsOn: Build
    jobs:
      - job: image
        variables:
          imageId: $[ stageDependencies.Build.image.outputs['imageBuild.artifactId'] ]
        steps:
          - bash: ./images/ubuntu/test-image.sh "$IMAGE_ID"   # your own test of the new image
            env:
              IMAGE_ID: $(imageId)

  - stage: Release
    dependsOn: [Build, Test]   # Build too, or its output variables cannot be read here
    jobs:
      - deployment: promote
        environment: 'production-images'
        variables:
          bucket: $[ stageDependencies.Build.image.outputs['imageBuild.hcpPackerBucketName'] ]
          fingerprint: $[ stageDependencies.Build.image.outputs['imageBuild.hcpPackerFingerprint'] ]
        strategy:
          runOnce:
            deploy:
              steps:
                - task: PipelinePacker@1
                  displayName: 'Release the image'
                  inputs:
                    command: 'hcp_promote'
                    environmentServiceNameHCP: 'my-hcp-service-connection'
                    environmentAuthSchemeHCP: 'WorkloadIdentityFederation'
                    hcpWorkloadProviderResourceName: '$(hcpProvider)'
                    hcpBucketName: '$(bucket)'
                    hcpChannelName: 'production'
                    hcpVersionFingerprint: '$(fingerprint)'
```

- The test is in its own stage, so when it fails you can rerun it without building the image again. For AWS, the image ID has the form `<region>:<AMI ID>`.
- If a template builds for several clouds, [set the fingerprint yourself](#rerun-a-failed-build-into-the-same-hcp-packer-version) so that a rerun builds only what is missing.
- To release to several channels one after the other, for example `staging` and then `production`, add a stage like `Release` for each, with its own environment.

---

## Chaining a built image into Terraform

When the `build` step has a `manifestFile`, the artifact id of the image is published as the output variable `artifactId`. An output variable is read through the **name of the step** that set it, so give the build step a `name:` and use `$(<step name>.artifactId)`. Pass it to a downstream Terraform task (e.g. the sibling [Pipeline Tasks for Terraform](https://github.com/sethbacon/azure-pipelines-terraform) extension):

```yaml
  - task: PipelinePacker@1
    name: imageBuild
    inputs:
      command: 'build'
      provider: 'azurerm'
      environmentServiceNameAzureRM: 'my-azure-connection'
      templatePath: './images/ubuntu'
      manifestFile: './images/ubuntu/manifest.json'

  - task: PipelineTerraformTask@5
    inputs:
      command: 'apply'
      provider: 'azurerm'
      environmentServiceNameAzureRM: 'my-azure-connection'
      commandOptions: '-var "image_id=$(imageBuild.artifactId)"'
```

**If the template builds several images**, use `artifactId_<build name>`, for example `$(imageBuild.artifactId_ubuntu)` for `source "azure-arm" "ubuntu"`. The build name is the second label of the `source` block, or the `name` that the `build` block gives it. `artifactId` is then the image that finished last. Builds run in parallel, so that can be another image on the next run, and the task warns about it. When two `build` blocks use the same source, give one of them its own `name`, or neither gets a variable.

`manifestFilePath` (from `build`) and `fixFilePath` (from `fix`) are output variables too and are read the same way, for example `$(imageBuild.manifestFilePath)`.

`artifactId` is limited to characters that are safe to substitute into a script; an id with spaces or shell characters is [not published](troubleshooting.md#artifactid-output-variable-is-empty). `manifestFilePath` and `fixFilePath` can contain spaces, so quote them.

To use the value in **another job**, map it into a variable there. The producing job needs an id (`buildImage` here) and the consuming job must depend on it:

```yaml
jobs:
  - job: deploy
    dependsOn: buildImage
    variables:
      imageId: $[ dependencies.buildImage.outputs['imageBuild.artifactId'] ]
```

In **another stage**, use `stageDependencies` and name the stage as well:

```yaml
stages:
  - stage: Deploy
    dependsOn: Build
    jobs:
      - job: deploy
        variables:
          imageId: $[ stageDependencies.Build.buildImage.outputs['imageBuild.artifactId'] ]
```

Then pass `$(imageId)` to the task. These forms are for ordinary jobs; [deployment jobs](https://learn.microsoft.com/azure/devops/pipelines/process/deployment-jobs#support-for-output-variables) add the lifecycle hook or job name to the output name.

### Read the released image from HCP Packer

With [HCP Packer](#build-with-hcp-packer), Terraform can look up the image in a channel instead of getting an ID from the pipeline. It then always uses the version that [`hcp_promote`](#hcp_promote) released last:

```hcl
provider "hcp" {
  project_id = "<HCP_PROJECT_ID>"
}

data "hcp_packer_artifact" "ubuntu" {
  bucket_name  = "ubuntu"
  channel_name = "production"
  platform     = "aws"
  region       = "us-east-1"
}

resource "aws_instance" "web" {
  ami           = data.hcp_packer_artifact.ubuntu.external_identifier
  instance_type = "t3.micro"
}
```

The HCP service connection belongs to this extension, and Terraform tasks cannot use it. Give Terraform's `hcp` provider the key of a service principal through secret pipeline variables:

```yaml
  - task: PipelineTerraformTask@5
    inputs:
      command: 'plan'
      provider: 'aws'
      environmentServiceNameAWS: 'my-aws-connection'
    env:
      HCP_CLIENT_ID: $(hcpClientId)
      HCP_CLIENT_SECRET: $(hcpClientSecret)   # secret pipeline variable
```

---

## Other inputs

These inputs of `PipelinePacker@1` are not in an example above:

| Input | Command or provider | What it does |
| --- | --- | --- |
| `workingDirectory` | all | Folder in which Packer runs. The default is the root of the repository |
| `syntaxOnly` | `validate` | Checks only the syntax (`-syntax-only`), including that of the variable files. Does not sign in, so it needs no service connection |
| `exceptBuilds` | `build` | Skips these builds (`-except`), the opposite of `onlyBuilds` |
| `parallelBuilds` | `build` | How many builds run at the same time (`-parallel-builds`) |
| `onError` | `build` | What Packer does when a build fails: `cleanup`, `abort` or `run-cleanup-provisioner` (`-on-error`) |
| `force` | `build` | Builds even if the result of an earlier build is in the way (`-force`) |
| `disableColor` | `build` | Output without colors (`-color=false`) |
| `fmtWrite` | `fmt` | Reformats the files instead of failing on a difference |
| `fixValidate` | `fix` | Set it to `false` to skip the validation of the result (`-validate=false`) |
| `withAnnotations` | `hcl2_upgrade` | Adds comments that explain the conversion (`-with-annotations`) |
| `secureVarsFile` | `build`, `validate`, `custom` | A variable file from the Secure Files library. Its values are hidden in the log; see [SECURITY.md](../SECURITY.md#credential-handling) for the limits |
| `environmentAzureRmOverrideSubscriptionID` | `azurerm` | Uses another subscription than the one in the connection |
| `awsSessionName` | `aws` | [Session name of the assumed role](wif-setup.md#role-session-name--per-run-by-default-and-pinning-it-in-the-trust-policy) |
| `hcpProjectId` | HCP connection | Uses another HCP project than the one in the connection |
