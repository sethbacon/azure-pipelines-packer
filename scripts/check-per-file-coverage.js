#!/usr/bin/env node
// Per-file coverage floors for one task (#141).
//
// Each task's .nycrc.json sets thresholds for the task as a whole, so one weak file can hide
// behind well-covered ones. Here every instrumented file must reach a floor of its own, and
// the files in SECURITY_FILES, which handle credentials or decide what is trusted, a higher one.
//
// Runs as each task's `posttest:coverage` script, so right after `npm run test:coverage`, in
// the task's folder. Reads coverage/coverage-summary.json (nyc's json-summary reporter).
// scripts/test-check-per-file-coverage.js proves that it fails when it should.
//
// The sibling azure-pipelines-terraform has a script of the same name with its own floors.

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');

// Measured on 2026-12-27. Lowest values then: 93.75 lines, 87.5 functions and 60 branches
// (PackerInstallerV1 index.js) overall; 93.75, 96.15 and 77.77 among SECURITY_FILES.
const FLOORS = { lines: 85, functions: 80, branches: 60 };
const SECURITY_FLOORS = { lines: 90, functions: 95, branches: 75 };

const SECURITY_FILES = [
    'Tasks/PackerInstaller/PackerInstallerV1/src/fetch-errors.js',
    'Tasks/PackerInstaller/PackerInstallerV1/src/gpg-verifier.js',
    'Tasks/PackerInstaller/PackerInstallerV1/src/http-client.js',
    'Tasks/PackerInstaller/PackerInstallerV1/src/packer-installer.js',
    'Tasks/PackerTask/PackerTaskV1/src/aws-packer-command-handler.js',
    'Tasks/PackerTask/PackerTaskV1/src/azure-packer-command-handler.js',
    'Tasks/PackerTask/PackerTaskV1/src/base-packer-command-handler.js',
    'Tasks/PackerTask/PackerTaskV1/src/credential-guards.js',
    'Tasks/PackerTask/PackerTaskV1/src/environment-variable-policy.js',
    'Tasks/PackerTask/PackerTaskV1/src/gcp-packer-command-handler.js',
    'Tasks/PackerTask/PackerTaskV1/src/hcp-build-output.js',
    'Tasks/PackerTask/PackerTaskV1/src/hcp-channel.js',
    'Tasks/PackerTask/PackerTaskV1/src/hcp-registry-credentials.js',
    'Tasks/PackerTask/PackerTaskV1/src/oci-packer-command-handler.js',
    'Tasks/PackerTask/PackerTaskV1/src/output-variables.js',
    'Tasks/PackerTask/PackerTaskV1/src/path-containment.js',
    'Tasks/PackerTask/PackerTaskV1/src/positional-arguments.js',
    'Tasks/PackerTask/PackerTaskV1/src/secure-file-loader.js',
    'Tasks/PackerTask/PackerTaskV1/src/secure-var-file-masking.js',
    'Tasks/PackerTask/PackerTaskV1/src/temp-secret-file-manager.js',
    'Tasks/PackerTask/PackerTaskV1/src/vsphere-packer-command-handler.js',
];

/**
 * The problems in one task's coverage summary, as messages. `files` maps the path of each
 * file, relative to the repository, to nyc's metrics for it.
 */
function findProblems(taskDir, files, securityFiles = SECURITY_FILES) {
    const names = Object.keys(files);
    if (names.length === 0) return [`${taskDir}: the coverage summary lists no files.`];
    const problems = [];
    for (const name of names) {
        const isSecurity = securityFiles.includes(name);
        for (const [metric, floor] of Object.entries(isSecurity ? SECURITY_FLOORS : FLOORS)) {
            const { pct, covered, total } = files[name][metric];
            // nyc reports 100 for a file that has nothing to count.
            if (!(pct >= floor)) {
                problems.push(`${name}: ${metric} ${pct}% (${covered}/${total}) is below the ${isSecurity ? 'security ' : ''}floor of ${floor}%. Add tests for what is not covered.`);
            }
        }
    }
    // A renamed file would otherwise drop to the general floor unnoticed.
    for (const name of securityFiles) {
        if (name.startsWith(`${taskDir}/`) && !names.includes(name)) {
            problems.push(`${name}: listed in SECURITY_FILES but not measured. Update the list in scripts/check-per-file-coverage.js.`);
        }
    }
    return problems;
}

function toRepoPath(file) {
    return path.relative(repoRoot, file).split(path.sep).join('/');
}

function main() {
    const taskDir = toRepoPath(process.cwd());
    const { total: _total, ...byFile } = JSON.parse(fs.readFileSync(path.join('coverage', 'coverage-summary.json'), 'utf8'));
    const files = Object.fromEntries(Object.entries(byFile).map(([file, metrics]) => [toRepoPath(file), metrics]));
    const problems = findProblems(taskDir, files);
    if (problems.length > 0) {
        console.error(`Per-file coverage check failed for ${taskDir}:\n  ${problems.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`Per-file coverage: all ${Object.keys(files).length} files in ${taskDir} reach their floors.`);
}

module.exports = { findProblems, FLOORS, SECURITY_FLOORS, SECURITY_FILES };

if (require.main === module) main();
