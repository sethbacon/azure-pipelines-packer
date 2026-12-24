import tasks = require('azure-pipelines-task-lib/task');
import crypto = require('crypto');
import fs = require('fs');
import path = require('path');
import { isWithinWorkingDirectory } from './path-containment';

/**
 * The output-variable boundary: everything template- or build-influenced passes
 * through here before it becomes a pipeline variable. Extracted from
 * BasePackerCommandHandler (#113).
 *
 * These are free functions rather than a class because nothing here holds state
 * and no subclass overrides any of it — `setBuildOutputs` takes the working
 * directory it needs as a parameter instead of reaching for `this`.
 */

/** Upper bound on a template-controlled value before it becomes a pipeline output variable. */
export const OUTPUT_VAR_MAX_LENGTH = 1024;

/**
 * Upper bound on the manifest file itself before it is read into memory and
 * JSON.parse'd (#101). The manifest post-processor's output is
 * build-template-controlled: a template that appends unbounded post-processor
 * entries (or simply points manifestFile at a large artifact) would otherwise
 * be buffered whole and parsed. A real manifest is a few KB per build.
 */
export const MANIFEST_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Caps length and requires printable-ASCII content before a template- or
 * build-influenced value becomes a pipeline output variable. Returns null when
 * the value must not be exported.
 *
 * OutputBoundaryClassL0 asserts on Windows -- where the behavioural test cannot
 * run, because NTFS cannot hold '\n' in a directory name -- that every
 * setVariable of a resolved path is fed from this function. Keep the call sites
 * in the shape `const safe<X> = sanitizeOutputVariableValue(resolved);`
 * immediately followed by the matching setVariable, or that structural
 * substitute stops proving anything.
 */
export function sanitizeOutputVariableValue(value: string): string | null {
    if (!value || value.length > OUTPUT_VAR_MAX_LENGTH) return null;
    return /^[\x20-\x7E]+$/.test(value) ? value : null;
}

/**
 * Whether a manifest's `artifact_id` may be published. Stricter than the file-path
 * outputs, because the template writes this value and later steps paste
 * `$(artifactId)` into scripts and argument strings, where the agent substitutes it
 * as text: a space adds an argument, and quotes, `;`, `|`, `$` or parentheses
 * (which PowerShell evaluates) can run a command (#101).
 *
 * Covers the ids the builders produce: `region:ami-1,region:ami-2`, Azure resource
 * ids, OCIDs, image names, URLs without a query, and `name@sha256:...` digests. The
 * first character cannot be `-`, or the value could be read as a flag. An id that
 * is really a display name, such as a vSphere VM name with a space, is refused.
 */
export function isSafeArtifactId(value: string): boolean {
    return value.length <= OUTPUT_VAR_MAX_LENGTH && /^[A-Za-z0-9/][A-Za-z0-9._:/,@+-]*$/.test(value);
}

/** What `manifestFile` looked like before packer ran; see captureManifestState(). */
export interface ManifestState {
    /** SHA256 of the file's bytes, or null when there was no readable manifest. */
    digest: string | null;
}

/** Resolves `manifestFile`, or returns null when it is unset or outside the working directory. */
function resolveManifestPath(workingDirectory: string): string | null {
    const manifestFile = tasks.getInput("manifestFile", false);
    if (!manifestFile) return null;
    const resolved = path.resolve(workingDirectory, manifestFile);
    return isWithinWorkingDirectory(resolved, workingDirectory) ? resolved : null;
}

/**
 * Records the manifest that is already on disk BEFORE packer runs, so that
 * setBuildOutputs() can tell this build's manifest from one left by an earlier
 * run or committed to the repository (#572). Packer leaves the file untouched
 * when a build produces no artifact, so without this a failed build publishes
 * the previous good image's id -- to exactly the cleanup step that would delete
 * it. Never throws: an unreadable file is reported after the build.
 */
export function captureManifestState(workingDirectory: string): ManifestState {
    const resolved = resolveManifestPath(workingDirectory);
    if (!resolved) return { digest: null };
    try {
        if (fs.statSync(resolved).size > MANIFEST_MAX_BYTES) {
            // Too large to publish from anyway; setBuildOutputs() warns about the size.
            return { digest: null };
        }
        return { digest: digestOf(fs.readFileSync(resolved)) };
    } catch {
        return { digest: null };
    }
}

function digestOf(content: Buffer): string {
    return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * The builds this run recorded. Packer APPENDS to an existing manifest and stamps
 * each entry with `packer_run_uuid`, naming the newest run in `last_run_uuid`. A
 * manifest without those fields cannot be narrowed, so all entries are kept.
 */
function buildsOfLastRun(manifest: { builds?: unknown; last_run_uuid?: unknown }): Array<{ artifact_id?: unknown }> {
    if (!Array.isArray(manifest.builds)) return [];
    const runId = manifest.last_run_uuid;
    if (typeof runId !== 'string' || !runId) return manifest.builds;
    return manifest.builds.filter((build) => build?.packer_run_uuid === runId);
}

/**
 * If a `manifestFile` input is set, reads the Packer `manifest` post-processor
 * output and exposes the last build's artifact id and the manifest path as
 * pipeline output variables. No-op when the manifest is absent or unparseable, or
 * unchanged since `before`, i.e. not written by this build (#572).
 */
export function setBuildOutputs(workingDirectory: string, before: ManifestState): void {
    const manifestFile = tasks.getInput("manifestFile", false);
    if (!manifestFile) return;

    const resolved = path.resolve(workingDirectory, manifestFile);
    if (!isWithinWorkingDirectory(resolved, workingDirectory)) {
        tasks.warning(`manifestFile '${manifestFile}' resolves outside the working directory (${resolved}); skipping build output variables.`);
        return;
    }
    if (!fs.existsSync(resolved)) {
        // Explicitly configured by the user -- a missing manifest usually means
        // the template's manifest post-processor block is missing/misconfigured,
        // which should be diagnosable from this step's own log, not debug-only (#106).
        tasks.warning(`Manifest file not found at ${resolved}; skipping build output variables.`);
        return;
    }
    try {
        const size = fs.statSync(resolved).size;
        if (size > MANIFEST_MAX_BYTES) {
            tasks.warning(`Manifest file ${resolved} is ${size} bytes, above the ${MANIFEST_MAX_BYTES}-byte cap; skipping build output variables.`);
            return;
        }
        const content = fs.readFileSync(resolved);
        if (digestOf(content) === before.digest) {
            tasks.warning(`Manifest file ${resolved} was not written by this build: it is unchanged since before packer ran, so it describes an earlier run. Skipping build output variables. If the build succeeded, check that the template has a manifest post-processor writing to this path.`);
            return;
        }
        const manifest = JSON.parse(content.toString('utf8'));
        const safeManifestPath = sanitizeOutputVariableValue(resolved);
        if (safeManifestPath) {
            tasks.setVariable('manifestFilePath', safeManifestPath, false, true);
        } else {
            tasks.warning(`manifestFilePath '${resolved}' failed output-variable validation (length/printable-ASCII); skipping manifestFilePath output variable.`);
        }

        const builds = buildsOfLastRun(manifest);
        if (builds.length > 0) {
            const last = builds[builds.length - 1];
            const artifactId = last?.artifact_id;
            if (typeof artifactId === 'string' || typeof artifactId === 'number') {
                const safeArtifactId = String(artifactId);
                if (isSafeArtifactId(safeArtifactId)) {
                    tasks.setVariable('artifactId', safeArtifactId, false, true);
                    tasks.debug(`Set artifactId output variable: ${safeArtifactId}`);
                } else {
                    tasks.warning(`Manifest artifact_id failed output-variable validation; skipping artifactId output variable. It may be up to ${OUTPUT_VAR_MAX_LENGTH} characters of letters, digits and . _ : / , @ + - and must start with a letter, digit or '/', because later steps substitute it into scripts as text. The original value is in ${resolved}.`);
                }
            } else if (artifactId !== undefined) {
                tasks.debug(`Manifest artifact_id is not a string or number (${typeof artifactId}); skipping artifactId output variable.`);
            }
        }
    } catch (err) {
        // Explicitly configured by the user -- a parse failure means the
        // manifest post-processor produced corrupt/unexpected JSON, which
        // should be diagnosable from this step's own log, not debug-only (#106).
        tasks.warning(`Could not parse Packer manifest for build outputs: ${err}`);
    }
}
