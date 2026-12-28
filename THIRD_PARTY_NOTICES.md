# Third-Party Notices

This project incorporates the following third-party open-source software as
runtime dependencies bundled into the packaged `.vsix` (see
`scripts/copy-build.js`, which copies each task's pruned production
`node_modules` into the release build).

It lists the packages that the tasks depend on directly. Those packages bring others with them.
Their licence texts are in the packaged extension, in each package's own folder under
`node_modules`, and the `sbom-*.cdx.json` files of every GitHub Release list all of them.

---

## Task dependencies (shipped via each task's `node_modules`)

Which task ships which package, derived from each task's `package.json` `dependencies`.
`4cloudguru/shared-workflows`' `check-docs-claims` composite action — called by full commit SHA
from the `Check Shared Module Provenance` job in `.github/workflows/unit-test.yml`, not kept as a
script in this repository — checks this table against those manifests in both directions
on every pull request, so a package added to or dropped from a task without a matching
edit here fails CI (the sibling `azure-pipelines-terraform` audit #1115 found undici
under-attributed to 3 of 7 tasks there, with nothing to catch it). The sections below
carry each package's licence text and what it is used for.

| Package | Bundled into | License |
| --- | --- | --- |
| azure-pipelines-task-lib | PackerInstaller, PackerTask | MIT |
| azure-pipelines-tool-lib | PackerInstaller | MIT |
| azure-pipelines-tasks-securefiles-common | PackerTask | MIT |
| @4cloudguru/pipeline-task-ado | PackerInstaller, PackerTask | Apache-2.0 |
| @4cloudguru/pipeline-task-core | PackerInstaller, PackerTask | Apache-2.0 |
| openpgp | PackerInstaller | LGPL-3.0+ |
| undici | PackerInstaller, PackerTask | MIT |

---

## openpgp (OpenPGP.js)

**Repository:** https://github.com/openpgpjs/openpgpjs
**Used by:** `Tasks/PackerInstaller/PackerInstallerV1` (GPG signature verification of HashiCorp release checksums)
**License:** GNU Lesser General Public License v3.0 or later (LGPL-3.0+)

OpenPGP.js is used unmodified as a library dependency (no source changes). The
full LGPL-3.0 license text is available at
https://www.gnu.org/licenses/lgpl-3.0.txt and is also included verbatim in
`node_modules/openpgp/LICENSE` in the packaged extension. Per the LGPL, you
may obtain, inspect, and relink against a modified version of this library;
its corresponding source is published at the repository above.

---

## azure-pipelines-task-lib, azure-pipelines-tool-lib, azure-pipelines-tasks-securefiles-common

**Repository:** https://github.com/microsoft/azure-pipelines-task-lib
**Used by:** both tasks (`azure-pipelines-task-lib`), `PackerInstallerV1` (`azure-pipelines-tool-lib`), `PackerTaskV1` (`azure-pipelines-tasks-securefiles-common`)
**License:** MIT

```txt
The MIT License (MIT)

Copyright (c) Microsoft Corporation. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## @4cloudguru/pipeline-task-ado, @4cloudguru/pipeline-task-core

**Repository:** https://github.com/4cloudguru/pipeline-task-ado, https://github.com/4cloudguru/pipeline-task-core
**Used by:** both tasks (`Tasks/PackerInstaller/PackerInstallerV1`, `Tasks/PackerTask/PackerTaskV1`) — `pipeline-task-ado` provides shared ADO task primitives (env var tracking, secure temp files, OIDC token generation); `pipeline-task-core` provides shared crypto/HTTP/egress primitives (HTTP client, PEM normalization, verification typing)
**License:** Apache License 2.0 (Apache-2.0)

Both packages are used unmodified as library dependencies (no source changes). The full
Apache-2.0 license text is available at https://www.apache.org/licenses/LICENSE-2.0.txt and is
also included verbatim in `node_modules/@4cloudguru/pipeline-task-ado/LICENSE` and
`node_modules/@4cloudguru/pipeline-task-core/LICENSE` in each task's packaged extension output.

---

## undici

**Repository:** https://github.com/nodejs/undici
**Used by:** `Tasks/PackerInstaller/PackerInstallerV1` and `Tasks/PackerTask/PackerTaskV1` (`@4cloudguru/pipeline-task-ado` loads its `ProxyAgent` when the agent uses a proxy)
**License:** MIT

```txt
MIT License

Copyright (c) Matteo Collina and Undici contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Packer icon

**Source:** https://github.com/hashicorp/design-system/blob/main/packages/flight-icons/svg/packer-color-24.svg
**Used by:** `images/icon.png` and the `icon.png` of both tasks (converted to PNG, otherwise unchanged)
**License:** Mozilla Public License 2.0 (https://www.mozilla.org/MPL/2.0/)

The Packer logo is a trademark of HashiCorp. The license does not grant rights to the trademark.

---

## Architecture influences (no code copied)

This extension's task/handler architecture was modelled on its sibling
`azure-pipelines-terraform` extension (same publisher, same author), which in
turn credits the following projects for architectural patterns it studied.
Neither pattern applies to this Packer extension directly — it has no plan
tab, build attachment, or webpack-bundled extension UI — but they are
recorded here for provenance since the base handler dispatch architecture
(`ParentCommandHandler` → provider handler → command implementations)
originated from that lineage:

- [jason-johnson/azure-pipelines-tasks-terraform](https://github.com/jason-johnson/azure-pipelines-tasks-terraform) (MIT) — service-connection auth handler dispatch pattern.
- [JaydenMaalouf/azure-pipelines-terraform-output](https://github.com/JaydenMaalouf/azure-pipelines-terraform-output) (MIT) — not applicable to this extension (referenced a webpack/tab-UI pattern this repository does not use).
