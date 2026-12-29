# Pipeline Tasks for Packer

Install [HashiCorp Packer](https://www.packer.io/) and run Packer commands to build machine images in your Azure Pipelines build and release pipelines.

## Tasks

### Pipeline Packer tool installer

Finds in cache or downloads a specific version of Packer and prepends it to the `PATH`. Download from:

- **HashiCorp official releases** (`releases.hashicorp.com`) — GPG-verified
- **Private registry** — a registry that serves a `packer` binary mirror ([the requests it must answer](https://github.com/sethbacon/azure-pipelines-packer/blob/main/docs/yaml-examples.md#download-from-a-private-registry-backend))
- **Custom mirror URL** — any HTTPS server mirroring the HashiCorp releases directory structure

### Pipeline Packer

Runs any Packer CLI command — `init`, `validate`, `build`, `fmt`, `inspect`, `console`, `fix`, `hcl2_upgrade`, `plugins`, `version`, and a `custom` escape hatch — with first-class service-connection authentication for every cloud Packer officially supports:

| Provider | Authentication |
| --- | --- |
| `azurerm` | Azure Resource Manager service connection (Workload Identity Federation / Managed Identity / Service Principal) |
| `aws` | AWS service connection (static keys or Workload Identity Federation) |
| `gcp` | GCP service connection (service account key or Workload Identity Federation) |
| `oci` | OCI service connection (API key, or Workload Identity Federation via OIDC-to-UPST) |
| `vsphere` | vSphere/vCenter service connection (username + password) |
| `none` | No cloud credentials — for Docker, QEMU, VirtualBox, VMware, Hyper-V, and Vagrant builders |

### HCP Packer registry

With any provider, an optional HCP service connection (client ID and secret, or Workload Identity Federation) lets Packer push build metadata to an HCP Packer registry and read images from it. The bucket, version and fingerprint are available to later steps as output variables, and the `hcp_promote` command points a channel at a tested version. See the [complete pipeline](https://github.com/sethbacon/azure-pipelines-packer/blob/main/docs/yaml-examples.md#end-to-end-hcp-packer-pipeline) that builds, tests, waits for approval and releases.

## Requirements

- Azure Pipelines agent 4.265.1 or later. The tasks run on Node 24.
- For the HCP Packer registry, Packer 1.9.3 or later, or 1.14.2 or later with Workload Identity Federation.

The extension asks for no Azure DevOps permissions. Version 1.8.0 and earlier asked for **Build (read)**, which the tasks never used. An organization that has one of those versions gets later versions, security fixes included, only after an administrator [authorizes the change once](https://github.com/sethbacon/azure-pipelines-packer/blob/main/docs/troubleshooting.md#the-extension-stays-on-180-or-an-earlier-version).

## Example

```yaml
steps:
  - task: PipelinePackerInstaller@1
    inputs:
      packerVersion: latest

  - task: PipelinePacker@1
    displayName: Download the plugins of the template
    inputs:
      command: init
      templatePath: ./images/ubuntu

  - task: PipelinePacker@1
    displayName: Build Azure image
    inputs:
      command: build
      provider: azurerm
      environmentServiceNameAzureRM: my-azure-connection
      templatePath: ./images/ubuntu
```

See the [YAML examples](https://github.com/sethbacon/azure-pipelines-packer/blob/main/docs/yaml-examples.md) for every command and provider, and the [GitHub repository](https://github.com/sethbacon/azure-pipelines-packer) for full documentation.

## Trademarks

"Packer" and the Packer logo are trademarks of HashiCorp. This extension is an independent, community-built extension and is not affiliated with, endorsed by, or sponsored by HashiCorp. Amazon Web Services, Google Cloud, Oracle Cloud Infrastructure, and VMware vSphere are trademarks of their respective owners; this project is not affiliated with, endorsed by, or sponsored by any of them. Product names are used under nominative fair use solely to describe compatibility.
