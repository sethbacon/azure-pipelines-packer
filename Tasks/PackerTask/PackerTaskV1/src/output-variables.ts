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

interface ManifestBuild { name?: unknown; artifact_id?: unknown }

/** Build names that can be part of a variable name. A legacy JSON template can use any text. */
const BUILD_NAME_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Publishes `artifactId_<build name>` for each build, because builds run in parallel and the
 * manifest lists them as they finish: with several, the last one can be another on every run.
 *
 * Azure DevOps ignores case in variable names, so names that differ only in case are one
 * here. A name with several ids gets none, because nothing says which one is meant: two
 * `build` blocks that use the same source, for example.
 */
function setArtifactIdPerBuild(builds: ManifestBuild[], manifestPath: string): void {
    const byName = new Map<string, { name: string; ids: Set<unknown> }>();
    for (const { name, artifact_id } of builds.filter(build => typeof build?.name === 'string')) {
        const key = String(name).toLowerCase();
        const entry = byName.get(key) ?? { name: String(name), ids: new Set() };
        entry.ids.add(artifact_id);
        byName.set(key, entry);
    }
    const skipped: string[] = [];
    for (const { name, ids } of byName.values()) {
        const [id] = ids;
        const usable = ids.size === 1 && BUILD_NAME_PATTERN.test(name) && (typeof id === 'string' || typeof id === 'number') && isSafeArtifactId(String(id));
        const safeId = usable ? String(id) : null;
        if (safeId) {
            tasks.setVariable(`artifactId_${name}`, safeId, false, true);
        } else {
            skipped.push(name);
        }
    }
    if (byName.size < 2) return;
    const list = (names: string[]) => names.map(name => JSON.stringify(name.slice(0, 100))).join(', ');
    tasks.warning(`This run recorded ${byName.size} builds. The output variable artifactId is the id of the one that finished last, which can be another one on the next run. Use artifactId_<build name> instead.`);
    if (skipped.length > 0) {
        tasks.warning(`No artifactId_<build name> for: ${list(skipped)}. The name or the id contains characters that are not allowed, or the name has several ids. The ids are in ${manifestPath}.`);
    }
}

/**
 * The builds this run recorded. Packer APPENDS to an existing manifest and stamps
 * each entry with `packer_run_uuid`, naming the newest run in `last_run_uuid`. A
 * manifest without those fields cannot be narrowed, so all entries are kept.
 */
function buildsOfLastRun(manifest: { builds?: unknown; last_run_uuid?: unknown }): ManifestBuild[] {
    if (!Array.isArray(manifest.builds)) return [];
    const runId = manifest.last_run_uuid;
    if (typeof runId !== 'string' || !runId) return manifest.builds;
    return manifest.builds.filter((build) => build?.packer_run_uuid === runId);
}

/**
 * If a `manifestFile` input is set, reads the Packer `manifest` post-processor
 * output and exposes the last build's artifact id, that of each build by name, and
 * the manifest path as pipeline output variables. No-op when the manifest is absent or unparseable, or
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
            setArtifactIdPerBuild(builds, resolved);
        }
    } catch (err) {
        // Explicitly configured by the user -- a parse failure means the
        // manifest post-processor produced corrupt/unexpected JSON, which
        // should be diagnosable from this step's own log, not debug-only (#106).
        tasks.warning(`Could not parse Packer manifest for build outputs: ${err}`);
    }
}
