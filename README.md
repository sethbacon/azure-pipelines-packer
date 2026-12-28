# Pipeline Tasks for Packer

An Azure DevOps extension that installs [HashiCorp Packer](https://www.packer.io/) and runs Packer commands against every cloud Packer officially supports (Azure, AWS, GCP, OCI, vSphere) plus local/hypervisor builders.

This extension is modelled on, and a sibling of, [azure-pipelines-terraform](https://github.com/sethbacon/azure-pipelines-terraform). It shares that project's architecture: a flexible tool installer (HashiCorp / private registry / custom mirror) and a command task with per-provider authentication handlers.

> **Trademark.** "Packer" and the Packer logo are trademarks of HashiCorp. This is an independent, community-built extension. The name "Pipeline Tasks for Packer" describes the extension's function (nominative fair use) and does not imply official HashiCorp affiliation.

## Tasks

| Task | Name in the editor | Purpose |
| --- | --- | --- |
| `PipelinePackerInstaller@1` | Pipeline Packer tool installer | Install Packer from HashiCorp releases, a private registry, or a custom mirror |
| `PipelinePacker@1` | Pipeline Packer | Run any Packer command with cloud service-connection auth, and release images in an HCP Packer registry |

The tasks run on Node 24, which needs Azure Pipelines agent 4.265.1 or later.

## Repository layout

```txt
azure-pipelines-packer/
├── Tasks/
│   ├── PackerInstaller/
│   │   └── PackerInstallerV1/      # Installer task
│   └── PackerTask/
│       └── PackerTaskV1/           # Command task
├── configs/                        # Extension manifest publisher overrides
├── docs/                           # Initiative plans and guides
├── scripts/                        # Build + version-check helpers
└── .github/workflows/              # CI
```

## Development

```bash
# Installer task
cd Tasks/PackerInstaller/PackerInstallerV1
npm install --include=dev
npm test

# Command task
cd Tasks/PackerTask/PackerTaskV1
npm install --include=dev
npm test

# Full build + package (.vsix) from repo root
npm install --include=dev
npm run build:release
npm run package:dev
```

## Documentation

- [YAML examples](docs/yaml-examples.md) — installer + every command/provider, end-to-end pipelines, [HCP Packer](docs/yaml-examples.md#end-to-end-hcp-packer-pipeline)
- [Workload Identity Federation setup](docs/wif-setup.md) — Azure/AWS/GCP/OCI and the HCP Packer registry, least-privilege trust policies
- [Troubleshooting](docs/troubleshooting.md)
- [Contributing](CONTRIBUTING.md) — dev workflow, testing, release process
- [Security policy](SECURITY.md)
- Plans: [the extension](docs/initiatives/initiative-1-packer-extension.md), [HCP Packer registry support](docs/initiatives/initiative-2-hcp-packer-registry-support.md)

## Service connections

Azure builds use the built-in **Azure Resource Manager** service connection. AWS, GCP, OCI, and vSphere builds use service-connection types defined by this extension (`Pipeline AWS for Packer`, `Pipeline GCP for Packer`, `Pipeline OCI for Packer`, `Pipeline vSphere for Packer`). A `Pipeline HCP for Packer` connection can be added to any of them, so that Packer pushes build metadata to an [HCP Packer registry](docs/yaml-examples.md#build-with-hcp-packer). The extension is fully standalone and does not depend on the Terraform extension.

## License

See [LICENSE](LICENSE). This project retains the original Microsoft copyright notice from the upstream azure-pipelines-terraform fork lineage; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
