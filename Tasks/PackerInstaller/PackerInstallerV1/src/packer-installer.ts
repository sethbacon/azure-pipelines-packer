import tasks = require('azure-pipelines-task-lib/task');
import tools = require('azure-pipelines-tool-lib/tool');
import path = require('path');
import os = require('os');
import fs = require('fs');
import crypto = require('crypto');

import { randomUUID as uuidV4 } from 'crypto';
import { fetchJson, fetchText, fetchTextAllow404, downloadToFile, DOWNLOAD_TIMEOUT_MS } from './http-client';
import { verifyGpgSignature } from './gpg-verifier';
import { describeError, fetchFailure, isSourceUnreachable, reworded } from './fetch-errors';
import { parseAllowedHosts, assertEgressHostAllowed, isHostAllowed, EgressHostMessages } from '@4cloudguru/pipeline-task-core';
import { validateUrlPathSegment, assertPlainUrlBase } from '@4cloudguru/pipeline-task-core';
import {
    VerificationFailure,
    discardArtifactOnFailure,
    extractUrlTokenSecrets,
    extractUrlUserInfoSecrets,
    redactUrl,
    redactUrlUserInfo,
    scrubSecretsFromMessage,
} from '@4cloudguru/pipeline-task-core';
import { getBoolInputDefaultTrue, readUrlInput } from '@4cloudguru/pipeline-task-ado';

// The package takes the debug sink as a parameter rather than importing the ADO
// task lib itself; passing it keeps the discard visible in the build log.
const discardLog = { debug: (message: string) => tasks.debug(message) };

// Re-exported for backward compatibility: Tests/L0.ts imports redactUrl from this
// module. The implementation now lives in @4cloudguru/pipeline-task-core.
export { redactUrl } from '@4cloudguru/pipeline-task-core';

const packerToolName = "packer";
const HASHICORP_RELEASES_HOST = 'releases.hashicorp.com';
const isWindows = os.type().match(/^Win/);

const DOWNLOAD_SOURCES: readonly string[] = ['hashicorp', 'registry', 'mirror'];

const SHA256_HEX_PATTERN = /^[a-fA-F0-9]{64}$/;

/**
 * A downloaded zip plus whether it ACTUALLY passed an integrity check. The mirror
 * and registry sources can legitimately return an unverified artifact when the
 * operator opted out (requireChecksum=false), and the caller must not record a
 * cache-integrity hash for one of those.
 *
 * `signed` is true only when a GPG signature by the pinned HashiCorp key covered the
 * checksum. A checksum alone is the source's own word for the file.
 */
type DownloadedZip = { zipPath: string; verified: boolean; signed: boolean };

/**
 * How a cached binary was verified, stored beside its hash (#136). `sources` lists the
 * sources whose checksum it has matched; it only matters when `signed` is false.
 */
type CacheTrust = { sha256: string; signed: boolean; sources: string[] };

/** Far above any real trust record. A larger file is not one, and is not read. */
const CACHE_TRUST_MAX_BYTES = 64 * 1024;

/**
 * A downloaded artifact's hash did not match the expected checksum. Always fatal —
 * never downgradable. A VerificationFailure, so the cache-hit re-verification path
 * fails closed on it rather than degrading to the cached binary.
 */
class ChecksumMismatchError extends VerificationFailure {
    constructor(message: string) { super(message); this.name = 'ChecksumMismatchError'; }
}
/**
 * No usable checksum was published for the artifact (SUMS file absent, or the file
 * not listed in it). A VerificationFailure: downgradable at the point a caller
 * explicitly catches THIS type and branches on requireChecksum (the mirror/registry
 * fresh-install paths do exactly that) -- but otherwise fail-closed like any other
 * VerificationFailure. The cache-hit re-verification path (reverifyUnmarkedCacheEntry)
 * has no such catch, so there a withheld checksum fails the task (#334).
 */
class ChecksumUnavailableError extends VerificationFailure {
    constructor(message: string) { super(message); this.name = 'ChecksumUnavailableError'; }
}

/**
 * setSecret() any basic-auth userinfo embedded in an operator-supplied
 * registry/mirror URL, so the agent masks it everywhere the URL — or any URL
 * derived from it (infoUrl, latestUrl, sha256SumsUrl, downloadUrl) — might be
 * echoed: pipeline variables, console output, error and warning messages.
 * Idempotent; call at the earliest use of each operator URL, BEFORE the first
 * emission. Pair with redactUrlUserInfo() to structurally strip the credential
 * from any value that is stored or displayed (setSecret only masks logs, it does
 * not sanitize a persisted pipeline variable's value). Mirrors
 * azure-pipelines-terraform's registry-version-resolver.ts helper of the same
 * name.
 */
function maskOperatorUrlCredentials(url: string): void {
    for (const secret of extractUrlUserInfoSecrets(url)) {
        tasks.setSecret(secret);
    }
}

/**
 * Reads a boolean input that must fail closed even if task.json's default is not
 * injected (e.g. headless/mock invocations).
 *
 * Now the shared `getBoolInputDefaultTrue` from @4cloudguru/pipeline-task-ado
 * rather than a local copy. The former local copy compared against the lowercase
 * literal `'true'`, so the capitalized form YAML produces for an unquoted
 * `requireChecksum: true` read as FALSE and silently disabled verification (#331).
 * The two tasks in this extension no longer "share no module" — both depend on
 * pipeline-task-ado — so the duplication that let this drift is gone with it.
 */

/**
 * Reads registryMirrorName and validates it as a single URL path segment before
 * it is interpolated into the registry API path. Delegates to the shared
 * validateUrlPathSegment() so the traversal rejection can never drift between
 * this task and the sibling terraform installers (#200) — the previous local
 * charset pattern allowed the literal `..` despite its comment claiming
 * otherwise.
 */
function getValidatedMirrorName(): string {
    // registryMirrorName is required=true with task.json defaultValue "packer", so
    // getInput() here always returns a non-empty string or throws first; the old
    // `|| "packer"` fallback was unreachable dead code.
    return validateUrlPathSegment('registryMirrorName', tasks.getInput("registryMirrorName", true)!);
}

/**
 * Localized rejection text for the mirror download source's egress authorization.
 * Both keys are declared in task.json's `messages` map (which is what task-lib
 * actually iterates when loading resources) as well as in the resjson — a key
 * present only in the resjson is never loaded and renders as its raw key name
 * (#201), which would have degraded exactly these two guards' diagnostics.
 */
const MIRROR_EGRESS_MESSAGES: EgressHostMessages = {
    notAllowed: (hostname, allowedHosts) => tasks.loc('MirrorDownloadHostNotAllowed', hostname, allowedHosts),
    isPrivate: (hostname) => tasks.loc('MirrorDownloadHostIsPrivate', hostname),
};

/** Localized rejection text for the private-registry download source's egress authorization. */
const REGISTRY_EGRESS_MESSAGES: EgressHostMessages = {
    notAllowed: (hostname, allowedHosts) => tasks.loc('RegistryDownloadHostNotAllowed', hostname, allowedHosts),
    isPrivate: (hostname) => tasks.loc('RegistryDownloadHostIsPrivate', hostname),
};

/**
 * Localized rejection text for the default HashiCorp download source's egress
 * authorization. There is no operator-configurable allowlist input for this
 * source -- the initial host is always releases.hashicorp.com -- so
 * notAllowed is unreachable in practice (assertEgressHostAllowed only calls it
 * when the allowlist is non-empty); isPrivate is the one that matters, guarding
 * against a redirect hop resolving to a private/link-local/metadata address
 * (#334).
 */
const HASHICORP_EGRESS_MESSAGES: EgressHostMessages = {
    notAllowed: (hostname, allowedHosts) => tasks.loc('HashiCorpDownloadHostNotAllowed', hostname, allowedHosts),
    isPrivate: (hostname) => tasks.loc('HashiCorpDownloadHostIsPrivate', hostname),
};

/**
 * Reads and validates registryUrl: must parse as a well-formed absolute URL and use
 * HTTPS (task.json's helpMarkDown already promises this; previously nothing enforced
 * it before the raw string was interpolated into request paths — see #139). Returns the
 * input with any trailing slash(es) stripped so `${registryUrl}/terraform/...`
 * concatenation never produces a double slash. Needs no network.
 */
function getRegistryUrl(): string {
    const registryUrl = readUrlInput("registryUrl", true);
    // Credentials in registryUrl are refused below. Mask them first, so that no
    // message about the refusal can show them.
    maskOperatorUrlCredentials(registryUrl);
    // The shape check is the shared assertPlainUrlBase (class fix for
    // azure-pipelines-terraform#1110 finding 2 -- the same concatenation exists
    // in every installer of both extensions): an absolute https URL with no
    // query string and no fragment, because every consumer concatenates a fixed
    // API path onto this value and '?' or '#' in the base would silently
    // retarget the request. Userinfo is refused because it never worked: fetch
    // rejects any URL that carries credentials (#579).
    return assertPlainUrlBase('registryUrl', registryUrl, 'reject').replace(/\/+$/, '');
}

/** getRegistryUrl() for a download: its host is also looked up, and must be one this task may reach (#330). */
async function getValidatedRegistryUrl(): Promise<string> {
    const registryUrl = getRegistryUrl();
    // #330: authorize registryUrl's OWN host, matching what the mirror source does
    // to mirrorBaseUrl. Previously this guard was applied only to the download_url
    // the registry hands back, which cannot cover the two requests made BEFORE any
    // download_url exists (version resolution and the info fetch). Those requests
    // went to whatever host the operator named — including the cloud metadata
    // service.
    //
    // Use this wherever a request follows. getRegistryUrl() is for checking the input before
    // the cache is consulted, and for resolveVersionFromRegistry(), which authorizes the
    // host itself before its request.
    //
    // Default (registryAllowedHosts empty) is the baseline private/reserved refusal,
    // so an ordinary public registry is unaffected; an operator whose registry
    // legitimately lives on a private address pins it explicitly, exactly as the
    // mirror source requires.
    const { hostname } = new URL(registryUrl);
    await assertEgressHostAllowed(hostname, registryHostAllowlist(hostname), REGISTRY_EGRESS_MESSAGES);
    return registryUrl;
}

/** As getRegistryUrl(): an https base with no query, fragment or credentials. */
function getValidatedMirrorBaseUrl(): string {
    const mirrorBaseUrl = readUrlInput("mirrorBaseUrl", true);
    maskOperatorUrlCredentials(mirrorBaseUrl);
    return assertPlainUrlBase('mirrorBaseUrl', mirrorBaseUrl, 'reject');
}

/**
 * The allowlist for requests to registryUrl's OWN host. `registryAllowedHosts` pins the
 * hosts the registry may send the download to, and applying it here as well refused the
 * documented configuration (#579). The operator named this host in registryUrl, so when the
 * list does not cover it the check falls back to refusing private addresses only.
 */
function registryHostAllowlist(hostname: string): string[] {
    const allowed = parseAllowedHosts(tasks.getInput("registryAllowedHosts", false));
    return isHostAllowed(hostname, allowed) ? allowed : [];
}

/**
 * The allowlist for the default source. Its own host is fixed in this file, authenticated
 * by TLS and anchored by the signature, so it is allowed by name: resolving it first made
 * the task fail on agents that reach the internet only through a proxy and cannot resolve
 * public names (#579). Any other host, from a redirect, still gets the address check.
 */
function hashiCorpHostAllowlist(hostname: string): string[] {
    return hostname === HASHICORP_RELEASES_HOST ? [HASHICORP_RELEASES_HOST] : [];
}

export async function downloadPacker(inputVersion: string): Promise<string> {
    const downloadSource = tasks.getInput("downloadSource") || "hashicorp";
    // A pickList restricts only the UI. An unknown value used to mean 'hashicorp', so a
    // typo sent a pipeline meant for an internal mirror to the public hosts (#579).
    if (!DOWNLOAD_SOURCES.includes(downloadSource)) {
        throw new Error(`Invalid downloadSource '${downloadSource}'. Valid values (lower case): ${DOWNLOAD_SOURCES.join(', ')}.`);
    }
    // Checked before the cache is consulted, as registryUrl is: on a cache hit, a URL that can
    // never work would otherwise be reported as an unreachable mirror, which is only a warning.
    if (downloadSource === 'mirror') getValidatedMirrorBaseUrl();

    // Step 1: Resolve version string (may require an API call for 'latest')
    let resolvedVersion: string;
    switch (downloadSource) {
        case "registry": {
            // Not getValidatedRegistryUrl(): looking the host up here made a version that is
            // already cached fail on an agent that is offline.
            const registryUrl = getRegistryUrl();
            const mirrorName = getValidatedMirrorName();
            resolvedVersion = await resolveVersionFromRegistry(inputVersion, registryUrl, mirrorName, hostname =>
                assertEgressHostAllowed(hostname, registryHostAllowlist(hostname), REGISTRY_EGRESS_MESSAGES));
            break;
        }
        default: // "hashicorp" and "mirror" both use the HashiCorp checkpoint for 'latest'
            resolvedVersion = await resolveVersionFromHashiCorp(inputVersion);
    }

    const version = tools.cleanVersion(resolvedVersion);
    if (!version) {
        throw new Error(tasks.loc("InputVersionNotValidSemanticVersion", resolvedVersion));
    }

    // Step 2: Check tool cache — skip download entirely if already present
    let cachedToolPath = tools.findLocalTool(packerToolName, version);
    const wasCached = !!cachedToolPath;

    // Step 3: Download, extract, and cache if not found
    // `verified` records whether this install's artifact ACTUALLY passed an
    // integrity check: the registry and mirror sources can both legitimately
    // return an unverified zip when the operator opted out (requireChecksum
    // false). Recording a cache-integrity hash for such a binary would stamp
    // "verified" on something nothing ever verified, and every later cache hit
    // would then pass its re-verification (#136).
    let verified = false;
    let signed = false;
    if (!cachedToolPath) {
        let zipPath: string;
        switch (downloadSource) {
            case "registry": {
                const registryUrl = await getValidatedRegistryUrl();
                const mirrorName = getValidatedMirrorName();
                ({ zipPath, verified, signed } = await downloadZipFromRegistry(version, registryUrl, mirrorName));
                // Strip any embedded basic-auth userinfo before persisting the source
                // into a downstream-readable pipeline variable (setSecret masks logs,
                // not a stored variable's value).
                tasks.setVariable('packerDownloadedFrom', `registry:${redactUrlUserInfo(registryUrl)}`);
                break;
            }
            case "mirror": {
                const mirrorBaseUrl = getValidatedMirrorBaseUrl();
                ({ zipPath, verified, signed } = await downloadZipFromMirror(version, mirrorBaseUrl));
                tasks.setVariable('packerDownloadedFrom', `mirror:${redactUrlUserInfo(mirrorBaseUrl)}`);
                break;
            }
            default: { // "hashicorp"
                ({ zipPath, verified, signed } = await downloadZipFromHashiCorp(version));
                tasks.setVariable('packerDownloadedFrom', 'hashicorp');
            }
        }

        const packerUnzippedPath = await tools.extractZip(zipPath);
        removeOtherFiles(packerUnzippedPath);
        cachedToolPath = await tools.cacheDir(packerUnzippedPath, packerToolName, version);
    } else {
        tasks.setVariable('packerDownloadedFrom', 'cache');
    }

    const packerPath = findPackerExecutable(cachedToolPath);
    if (!packerPath) {
        throw new Error(tasks.loc("PackerNotFoundInFolder", cachedToolPath));
    }

    if (!isWindows) {
        fs.chmodSync(packerPath, "755");
    }

    // Re-verification of a cache hit (#136). A version cached by a possibly-earlier
    // job on this (potentially persistent, self-hosted) agent is otherwise reused
    // without re-running the verification THIS job demands. Two layers:
    //
    //   1. Offline: compare the cached binary against the hash recorded when it was
    //      first downloaded AND verified. No network, so air-gapped reuse still works.
    //      Trust-boundary note: the record lives in the same tool cache as the binary (see
    //      verifyCachedBinaryHash), so this layer is corruption/cross-job-policy-mixing
    //      detection, not a defense against an attacker who can already write to the
    //      agent's tool cache.
    //   2. When no usable hash was recorded (cached before this check existed, cached
    //      by a run with verification disabled, or the record is unreadable/malformed),
    //      or the job that recorded it verified LESS than this one demands (see
    //      cacheTrustSatisfiesThisJob), escalate: re-download through the same source
    //      and require a byte match.
    //
    // forceOnlineReverification (default false) escalates to layer 2 even when layer 1
    // passes, for an operator who does not accept the co-located sidecar's trust
    // boundary on a given agent.
    //
    // A hash is recorded only for an artifact this run actually verified.
    if (wasCached) {
        const forceReverify = tasks.getBoolInput("forceOnlineReverification", false);
        const recordVerified = await verifyCachedBinaryHash(packerPath);
        const trustSatisfied = recordVerified && cacheTrustSatisfiesThisJob(packerPath, downloadSource);
        if (!recordVerified || !trustSatisfied || forceReverify) {
            await reverifyUnmarkedCacheEntry(
                `packer ${version}`,
                packerPath,
                () => downloadVerifiedZipForReverify(downloadSource, version),
                getSourceId(downloadSource),
                sourceVerificationDisabled(downloadSource),
                forceReverify ? 'forced' : !recordVerified ? 'unmarked' : 'weaker-policy',
            );
        }
    } else {
        // A record can outlive the folder it describes, if only the folder was deleted.
        removeCacheRecords(packerPath);
        if (verified) {
            recordCacheTrust(packerPath, signed, getSourceId(downloadSource));
            recordCachedBinaryHash(packerPath);
        }
    }

    tasks.setVariable('packerLocation', packerPath);
    return packerPath;
}

// --- Version resolution ---

async function resolveVersionFromHashiCorp(inputVersion: string): Promise<string> {
    if (inputVersion.toLowerCase() !== 'latest') {
        return inputVersion;
    }
    console.log(tasks.loc("GettingLatestPackerVersion"));
    // Fail closed (#78): a caller who asked for 'latest' — often precisely for
    // security currency — must not be silently handed a hardcoded, since-superseded
    // version because the checkpoint API was unreachable. A selective outage of only
    // the version endpoint would otherwise force a silent downgrade that a green
    // build's warning is easy to miss. Matches the sibling terraform installers,
    // which all throw here rather than pinning a stale FALLBACK_* constant.
    let data: { current_version: string };
    try {
        data = await fetchJson<{ current_version: string }>('https://checkpoint-api.hashicorp.com/v1/check/packer');
    } catch (err) {
        throw new Error(`${tasks.loc("PackerVersionNotFound")} (${describeError(err)})`);
    }
    if (typeof data.current_version !== 'string' || !data.current_version) {
        throw new Error("HashiCorp checkpoint API returned invalid response: missing current_version");
    }
    return cleanReportedVersion(data.current_version, 'The HashiCorp checkpoint API');
}

/**
 * The version a server reported, reduced to a semantic version before anything prints it.
 * console.log does not escape logging commands, so a version containing a line break and
 * `##vso[...]` was run by the agent (#579).
 */
function cleanReportedVersion(reported: string, reporter: string): string {
    const version = tools.cleanVersion(reported);
    if (!version) {
        throw new Error(`${reporter} reported a version that is not a valid semantic version: ${JSON.stringify(reported.slice(0, 100))}`);
    }
    return version;
}

async function resolveVersionFromRegistry(inputVersion: string, registryUrl: string, mirrorName: string, authorizeHost: (hostname: string) => Promise<void>): Promise<string> {
    if (inputVersion.toLowerCase() !== 'latest') {
        return inputVersion;
    }
    // registryUrl may embed basic-auth userinfo; mask it before it can reach a log
    // via latestUrl in the console line or error below.
    maskOperatorUrlCredentials(registryUrl);
    // The only check of this host before the request below (#330).
    await authorizeHost(new URL(registryUrl).hostname);
    console.log(tasks.loc("ResolvingLatestFromRegistry", redactUrlUserInfo(registryUrl)));
    const latestUrl = `${registryUrl}/terraform/binaries/${mirrorName}/versions/latest`;
    const data = await fetchJson<{ version: string }>(latestUrl).catch(fetchFailure(latestUrl));
    if (typeof data.version !== 'string' || !data.version) {
        throw new Error(`Registry API returned invalid response: missing version field from ${redactUrlUserInfo(latestUrl)}`);
    }
    const version = cleanReportedVersion(data.version, 'The registry');
    console.log(tasks.loc("ResolvedVersionFromRegistry", version));
    return version;
}

// --- Download strategies ---

async function downloadZipFromHashiCorp(version: string): Promise<DownloadedZip> {
    const downloadUrl = getHashiCorpDownloadUrl(version);
    const fileName = `${packerToolName}-${version}-${uuidV4()}.zip`;
    // Egress authorization for the download destination -- the SAME decision
    // (assertEgressHostAllowed) applied to the initial URL and, via
    // downloadToFile, to every redirect hop. Previously this used
    // downloadToolWithTimeout -> tools.downloadTool(), which follows redirects
    // with no way to re-validate or disable that -- so a compromised CDN edge
    // or a MITM'd redirect chain could steer the download to an arbitrary host
    // (including a private/link-local/metadata address) and this task would
    // follow it, unlike the mirror/registry sources, which already guard every
    // hop (#334). There is no allowlist input for this source: its own host is
    // allowed by name, and a redirect to any other host is refused if it is, or
    // resolves to, a private/link-local/reserved address.
    const initialHost = new URL(downloadUrl).hostname;
    await assertEgressHostAllowed(initialHost, hashiCorpHostAllowlist(initialHost), HASHICORP_EGRESS_MESSAGES);
    let zipPath: string;
    try {
        zipPath = path.join(tasks.getVariable('Agent.TempDirectory') || os.tmpdir(), fileName);
        await downloadToFile(downloadUrl, zipPath, DOWNLOAD_TIMEOUT_MS, hostname =>
            assertEgressHostAllowed(hostname, hashiCorpHostAllowlist(hostname), HASHICORP_EGRESS_MESSAGES));
    } catch (exception) {
        throw reworded(exception, tasks.loc("PackerDownloadFailed", downloadUrl, describeError(exception)));
    }

    const osPlatform = getPlatformString();
    const arch = getArchString();
    const zipFileName = `packer_${version}_${osPlatform}_${arch}.zip`;
    const sha256SumsUrl = `https://releases.hashicorp.com/packer/${version}/packer_${version}_SHA256SUMS`;
    const sha256SumsSigUrl = `${sha256SumsUrl}.sig`;

    const sha256SumsContent = await fetchText(sha256SumsUrl).catch(fetchFailure(sha256SumsUrl));
    const requireGpg = getBoolInputDefaultTrue("requireGpgSignature");
    // Verification failures discard the zip rather than leaving a rejected —
    // possibly tampered — artifact on the agent's disk (#204).
    let gpgVerified = false;
    await discardArtifactOnFailure(zipPath, async () => {
        gpgVerified = await verifyGpgSignature(sha256SumsContent, sha256SumsSigUrl, requireGpg);
        await verifySha256(zipPath, parseSha256(sha256SumsContent, zipFileName));
    }, discardLog);
    if (!gpgVerified) {
        // The .sig was genuinely absent and requireGpgSignature is false: the
        // SHA256SUMS content was never authenticated, so this reaches the same
        // checksum-only trust level and must say so rather than reporting a bare
        // success that reads identically to a real GPG-anchored verification (#1024/21).
        tasks.warning(tasks.loc("GpgVerificationSkippedChecksumOnly"));
    }

    return { zipPath, verified: true, signed: gpgVerified };
}

async function downloadZipFromRegistry(version: string, registryUrl: string, mirrorName: string): Promise<DownloadedZip> {
    // registryUrl may embed basic-auth userinfo; mask it before it can reach a log
    // via infoUrl in any error/warning below.
    maskOperatorUrlCredentials(registryUrl);
    const osPlatform = getPlatformString();
    const arch = getArchString();
    const infoUrl = `${registryUrl}/terraform/binaries/${mirrorName}/versions/${version}/${osPlatform}/${arch}`;
    const safeInfoUrl = redactUrlUserInfo(infoUrl);

    // Egress authorization for the metadata call itself: the existing guard below
    // covers only data.download_url (the registry-advertised destination), which
    // happens AFTER this request already went out. Previously a pinned-version
    // install reached registryUrl with no allowlist or private-address check at
    // all -- unlike resolveVersionFromRegistry's 'latest' path, which already
    // re-asserts locally (#330). Authorizing here makes the decision a property of
    // the URL rather than of which resolution path ran.
    const registryAllowedHosts = parseAllowedHosts(tasks.getInput("registryAllowedHosts", false));
    const registryHost = new URL(registryUrl).hostname;
    await assertEgressHostAllowed(registryHost, registryHostAllowlist(registryHost), REGISTRY_EGRESS_MESSAGES);

    const data = await fetchJson<{ download_url: string; sha256: string }>(infoUrl).catch(fetchFailure(infoUrl));
    if (typeof data.download_url !== 'string' || !data.download_url) {
        throw new Error(`Registry API returned invalid response: missing download_url from ${safeInfoUrl}`);
    }
    // data.download_url = pre-signed storage URL (time-limited)
    // data.sha256       = hex SHA256 of the zip (may be empty if registry verified server-side)
    //
    // The pre-signed download_url carries a live, read-scoped storage credential in
    // its query string. tools.downloadTool logs the URL at INFO and only auto-redacts
    // Azure `sig=`, so AWS X-Amz-Signature/X-Amz-Credential/X-Amz-Security-Token and
    // GCS X-Goog-Signature/X-Goog-Credential would otherwise print unredacted on every
    // normal registry run. Register each token component as a secret FIRST — before
    // ANY emission that can carry the URL, including the https-pin rejection and the
    // egress-authorization refusal below, which used to interpolate the raw pre-signed
    // URL into their message while the registration still sat further down this
    // function (#66/#98).
    const urlTokenSecrets = extractUrlTokenSecrets(data.download_url);
    for (const secret of urlTokenSecrets) {
        tasks.setSecret(secret);
    }
    // The download URL is registry-controlled and fetched outside fetchJson's HTTPS
    // guard, so pin it to HTTPS before downloading — as the mirror path already does.
    if (!data.download_url.startsWith('https://')) {
        throw new Error(tasks.loc("InsecureUrlRejected", redactUrl(data.download_url)));
    }
    if (data.sha256 && !SHA256_HEX_PATTERN.test(data.sha256)) {
        throw new Error(`Registry API returned a malformed sha256 for ${safeInfoUrl}: expected 64 hex characters.`);
    }

    // Egress authorization for the registry-advertised download destination
    // (#161, sibling of terraform #729/#679/#769). download_url is chosen by the
    // registry at request time, not by the pipeline author, so a compromised or
    // misconfigured registry could point it — or a redirect from it — at a
    // loopback/link-local/private address, notably the cloud metadata service.
    // This path previously had NO host check at all and downloaded via
    // tools.downloadTool, which follows redirects with no way to re-validate
    // them. Default (registryAllowedHosts empty) is the baseline private/reserved
    // refusal; an operator whose registry legitimately serves from a private
    // storage host pins it explicitly, exactly as the mirror source does.
    await assertEgressHostAllowed(new URL(data.download_url).hostname, registryAllowedHosts, REGISTRY_EGRESS_MESSAGES);

    const fileName = `${packerToolName}-${version}-${uuidV4()}.zip`;
    let zipPath: string;
    try {
        zipPath = path.join(tasks.getVariable('Agent.TempDirectory') || os.tmpdir(), fileName);
        await downloadToFile(data.download_url, zipPath, DOWNLOAD_TIMEOUT_MS, hostname =>
            assertEgressHostAllowed(hostname, registryAllowedHosts, REGISTRY_EGRESS_MESSAGES));
    } catch (exception) {
        // download_url is a pre-signed URL whose query string carries the signing
        // token; drop the whole query (redactUrl) and scrub the raw URL out of the
        // tool-lib exception text so the live credential never reaches the build log
        // via the failure message.
        const safeUrl = redactUrl(data.download_url);
        const safeMsg = scrubSecretsFromMessage(
            describeError(exception),
            data.download_url,
            urlTokenSecrets,
        );
        throw reworded(exception, tasks.loc("PackerDownloadFailed", safeUrl, safeMsg));
    }

    const requireChecksum = getBoolInputDefaultTrue("requireChecksum");
    if (data.sha256) {
        await discardArtifactOnFailure(zipPath, () => verifySha256(zipPath, data.sha256), discardLog);
        // The checksum matched, but it is the REGISTRY's own assertion about the
        // artifact, delivered over the same TLS session -- not a signature. The
        // hashicorp and mirror sources verify SHA256SUMS against the pinned
        // HashiCorp GPG key; this path has no signature verifier at all, and
        // requireGpgSignature does not apply to it (task.json hides the input via
        // visibleRule, which is UI-only). Say so rather than reporting a bare
        // success that reads identically to the GPG-anchored paths (#1024).
        tasks.warning(tasks.loc("RegistryTrustAnchorIsChecksumOnly", safeInfoUrl));
        return { zipPath, verified: true, signed: false };
    }
    if (requireChecksum) {
        // A reachable registry deterministically withholding required material is a
        // policy failure, not an availability blip: typed so the cache-hit
        // re-verification path fails closed instead of degrading to the cached binary.
        throw new VerificationFailure(`Checksum verification is required but the registry did not provide a sha256 for ${safeInfoUrl}. Set 'requireChecksum' to false to trust the registry's server-side verification only.`);
    }
    tasks.warning(`The registry returned no sha256 for ${safeInfoUrl}; the binary is installed WITHOUT any local integrity verification (no checksum and the registry source performs no GPG check) — you are trusting the registry's server-side verification and TLS alone. Set 'requireChecksum' to true to require a local check.`);
    return { zipPath, verified: false, signed: false };
}

async function downloadZipFromMirror(version: string, mirrorBaseUrl: string): Promise<DownloadedZip> {
    // mirrorBaseUrl may embed basic-auth userinfo; mask it before it can reach a log
    // via the rejection message or any URL derived from it below.
    maskOperatorUrlCredentials(mirrorBaseUrl);
    if (!mirrorBaseUrl.startsWith('https://')) {
        throw new Error(tasks.loc("InsecureUrlRejected", redactUrlUserInfo(mirrorBaseUrl)));
    }
    const osPlatform = getPlatformString();
    const arch = getArchString();
    // Mirror must serve files at the same path structure as releases.hashicorp.com/packer
    const downloadUrl = `${mirrorBaseUrl}/${version}/packer_${version}_${osPlatform}_${arch}.zip`;

    // Egress authorization for the mirror download destination. The SAME decision
    // (assertEgressHostAllowed) is applied to the initial URL and, via
    // downloadToFile, to every redirect hop. Previously the per-hop callback
    // re-checked only the textual private/link-local blocklist while the initial
    // check also resolved DNS, so a redirect to an ordinary-looking name that
    // resolves to 169.254.169.254 passed the hop check (#161/#191); the callback
    // was also invoked without being awaited, so an async rejection could not have
    // stopped the download even once it did resolve.
    const allowedHosts = parseAllowedHosts(tasks.getInput('mirrorAllowedHosts', false));
    const initialHost = new URL(downloadUrl).hostname;
    await assertEgressHostAllowed(initialHost, allowedHosts, MIRROR_EGRESS_MESSAGES);

    const fileName = `${packerToolName}-${version}-${uuidV4()}.zip`;
    let zipPath: string;
    try {
        zipPath = path.join(tasks.getVariable('Agent.TempDirectory') || os.tmpdir(), fileName);
        await downloadToFile(downloadUrl, zipPath, DOWNLOAD_TIMEOUT_MS, hostname =>
            assertEgressHostAllowed(hostname, allowedHosts, MIRROR_EGRESS_MESSAGES));
    } catch (exception) {
        throw reworded(exception, tasks.loc("PackerDownloadFailed", redactUrlUserInfo(downloadUrl), describeError(exception)));
    }

    const zipFileName = `packer_${version}_${osPlatform}_${arch}.zip`;
    const sha256SumsUrl = `${mirrorBaseUrl}/${version}/packer_${version}_SHA256SUMS`;
    // Every message below interpolates sha256SumsUrl, which inherits any
    // mirrorBaseUrl userinfo; render it credential-free (the userinfo is also
    // setSecret-masked by maskOperatorUrlCredentials above).
    const safeSha256SumsUrl = redactUrlUserInfo(sha256SumsUrl);
    const requireChecksum = getBoolInputDefaultTrue("requireChecksum");
    const requireGpg = getBoolInputDefaultTrue("requireGpgSignature");

    // A missing SHA256SUMS (HTTP 404) means the mirror published no checksum; any
    // other fetch error (5xx / network) is transient and left to throw (fatal).
    const sha256SumsContent = await fetchTextAllow404(sha256SumsUrl).catch(fetchFailure(sha256SumsUrl));
    if (sha256SumsContent === null) {
        if (requireChecksum) {
            throw new VerificationFailure(`Checksum verification is required but the mirror did not publish a SHA256SUMS file (${safeSha256SumsUrl}). Set 'requireChecksum' to false to install without it.`);
        }
        // The SHA256SUMS file IS the thing the GPG signature signs, so a mirror that
        // publishes none also makes GPG verification impossible. requireGpgSignature
        // must therefore be honored on THIS branch too: previously it was read only
        // further down, so with requireChecksum=false the mirror binary installed with
        // no checksum AND no signature while the toggle sat enabled and inert (#65).
        if (requireGpg) {
            throw new VerificationFailure(`GPG signature verification is required but the mirror published no SHA256SUMS file to verify (${safeSha256SumsUrl}). Set 'requireGpgSignature' to false for mirrors that do not serve signed checksums.`);
        }
        tasks.warning(`The mirror published no SHA256SUMS file (${safeSha256SumsUrl}); the binary is installed WITHOUT any local integrity verification. Set 'requireChecksum' to true to require it.`);
        return { zipPath, verified: false, signed: false };
    }

    // SUMS is present: honor requireGpgSignature on the mirror path too (previously
    // GPG was only enforced on the hashicorp source — the toggle was inert here).
    let mirrorGpgVerified = false;
    await discardArtifactOnFailure(zipPath, async () => {
        mirrorGpgVerified = await verifyGpgSignature(sha256SumsContent, `${sha256SumsUrl}.sig`, requireGpg);
    }, discardLog);
    if (!mirrorGpgVerified) {
        // The .sig was genuinely absent and requireGpgSignature is false: disclose
        // the weaker, checksum-only trust level instead of a bare success that reads
        // identically to a real GPG-anchored verification (#1024/21).
        tasks.warning(tasks.loc("GpgVerificationSkippedChecksumOnly"));
    }

    let expectedHash: string;
    try {
        // parseSha256 is OUTSIDE the discard wrapper on purpose: "this artifact is
        // not listed in the SUMS" is a checksum-UNAVAILABLE outcome the operator may
        // legitimately install through (requireChecksum=false), so the zip must
        // survive it. Only a real comparison failure discards.
        expectedHash = parseSha256(sha256SumsContent, zipFileName);
    } catch (error) {
        // The SUMS file did not list our artifact — treat as "unavailable".
        if (error instanceof ChecksumUnavailableError) {
            if (requireChecksum) {
                throw new VerificationFailure(`Checksum verification is required but ${zipFileName} is not listed in the mirror's SHA256SUMS (${safeSha256SumsUrl}).`);
            }
            // A signed SUMS that does not list THIS artifact anchors nothing about
            // it. The signature above verified a document that says nothing on the
            // subject of the zip we are about to install, so requireGpgSignature has
            // to be honored here too -- otherwise it sits enabled and reads as
            // "signature enforced" while buying the operator zero protection for the
            // actual download. Exactly the #65 argument one branch up: SUMS is what
            // the signature signs, so where SUMS cannot cover the artifact,
            // signature-anchored verification of that artifact is impossible.
            //
            // Without this, requireChecksum=false ALONE dropped every integrity
            // check on this path, contradicting SECURITY.md's promise that losing
            // all verification on a mirror takes disabling BOTH toggles.
            if (requireGpg) {
                throw new VerificationFailure(`GPG signature verification is required but ${zipFileName} is not listed in the mirror's signed SHA256SUMS (${safeSha256SumsUrl}), so no signature covers the downloaded archive. Set 'requireGpgSignature' to false to install a mirror artifact the signed checksums do not cover.`);
            }
            tasks.warning(`${zipFileName} is not listed in the mirror's SHA256SUMS (${safeSha256SumsUrl}); skipping checksum verification. Set 'requireChecksum' to true to require it.`);
            return { zipPath, verified: false, signed: false };
        }
        throw error;
    }
    // A genuine hash MISMATCH is always fatal, regardless of requireChecksum — and
    // the mismatched (possibly tampered) zip is deleted rather than left on disk.
    await discardArtifactOnFailure(zipPath, () => verifySha256(zipPath, expectedHash), discardLog);

    return { zipPath, verified: true, signed: mirrorGpgVerified };
}

// --- Helpers ---

export function parseSha256(sha256SumsContent: string, zipFileName: string): string {
    const lines = sha256SumsContent.split('\n');
    for (const line of lines) {
        // Format: "<hex-hash>  <filename>" (two spaces between hash and filename)
        const match = line.match(/^([a-fA-F0-9]{64})\s+(.+)$/);
        if (match && match[2].trim() === zipFileName) {
            tasks.debug(`Found SHA256 for ${zipFileName}: ${match[1]}`);
            return match[1];
        }
    }
    throw new ChecksumUnavailableError(`SHA256 checksum not found for ${zipFileName}`);
}

export async function verifySha256(filePath: string, expectedHash: string): Promise<void> {
    const fileBuffer = fs.readFileSync(filePath);
    const actualHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
        throw new ChecksumMismatchError(tasks.loc("Sha256VerificationFailed", expectedHash, actualHash));
    }
    tasks.debug(`SHA256 verification passed: ${actualHash}`);
}

/** The licence, which has to stay with the binary, is the only other file worth caching. */
const LICENCE_FILE_PATTERN = /^licen[cs]e(\.(txt|md))?$/i;

/** The records that installer versions up to 1.7.1 kept inside the cached folder. */
const OLD_CACHE_RECORD_PATTERN = /^packer(\.exe)?\.(sha256|trust\.json)(\..+\.tmp)?$/;

/**
 * Deletes everything in `folder` except the Packer executable and its licence, and returns
 * the names. The whole folder goes on PATH, but only the executable is ever verified, so
 * any other file an archive brought along would be run unchecked (#623).
 */
function removeOtherFiles(folder: string): string[] {
    const executable = packerToolName + getExecutableExtension();
    const others = fs.readdirSync(folder)
        // Windows also finds the executable under a name like Packer.exe.
        .filter(name => (isWindows ? name.toLowerCase() : name) !== executable && !LICENCE_FILE_PATTERN.test(name));
    for (const name of others) {
        fs.rmSync(path.join(folder, name), { recursive: true, force: true });
    }
    return others;
}

/**
 * The records are kept next to the cached folder (`x64.packer.sha256` beside `x64`), not in
 * it. Versions up to 1.7.1 copied the whole archive into the folder and kept their records
 * there, so an archive could supply the records itself (#624). Those are no longer read:
 * such an entry counts as unmarked, and its next use verifies it again.
 */
function getCacheRecordPath(packerPath: string, extension: string): string {
    return `${path.dirname(packerPath)}.${path.basename(packerPath)}.${extension}`;
}

export function getCacheHashSidecarPath(packerPath: string): string {
    return getCacheRecordPath(packerPath, 'sha256');
}

/** Best effort: a record that stays can only ever vouch for the exact bytes it names. */
function removeCacheRecords(packerPath: string): void {
    for (const record of [getCacheHashSidecarPath(packerPath), getCacheTrustSidecarPath(packerPath)]) {
        try { fs.unlinkSync(record); } catch { /* usually there is none */ }
    }
}

/**
 * Records the freshly-downloaded-and-verified binary's hash so a future cache hit can
 * cheaply (no network) detect CORRUPTION of the agent's tool cache (#136). The hash says
 * nothing about HOW the binary was verified; recordCacheTrust stores that.
 *
 * Trust-boundary note (#136 reopen, 2026-08-25): the sidecar lives in the same tool
 * cache as the binary it protects, so an attacker who can rewrite the cached binary under the agent
 * account can rewrite the sidecar to match -- this is defense-in-depth against
 * corruption, NOT a defense against an
 * attacker who already has write access to the agent's tool cache (who effectively
 * owns the agent). forceOnlineReverification exists for an operator who does not
 * accept that boundary on a given agent. Best-effort: a write failure only
 * debug-logs -- it must never fail an otherwise successful install.
 *
 * The write is ATOMIC (temp file in the same directory, then rename). A plain
 * writeFileSync interrupted mid-write -- agent disk full, job cancellation, a
 * container kill -- leaves a sidecar that exists and is readable but is empty or
 * truncated, and every subsequent install of this version then compares the real
 * digest against that fragment and fails with a tampering-shaped
 * Sha256VerificationFailed, permanently bricking the version on that agent (#198).
 * Renaming into place means a reader only ever sees a complete digest or none.
 */
export function recordCachedBinaryHash(packerPath: string): void {
    const sidecarPath = getCacheHashSidecarPath(packerPath);
    const tempPath = `${sidecarPath}.${uuidV4()}.tmp`;
    try {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(packerPath)).digest('hex');
        fs.writeFileSync(tempPath, hash, { mode: 0o600 });
        fs.renameSync(tempPath, sidecarPath);
    } catch (error) {
        tasks.debug(`Could not record a cache-integrity hash for ${packerPath}: ${error instanceof Error ? error.message : error}`);
        try { fs.unlinkSync(tempPath); } catch { /* best effort */ }
    }
}

export function getCacheTrustSidecarPath(packerPath: string): string {
    return getCacheRecordPath(packerPath, 'trust.json');
}

/**
 * Identifies the configured source, for comparing checksum-only cache entries. Read from
 * the raw inputs so that a cache hit still needs no network or DNS; only ever compared
 * with another value from this function. Stored on disk, so without URL credentials.
 */
function getSourceId(downloadSource: string): string {
    const base = (input: string) => redactUrlUserInfo((tasks.getInput(input, false) || '').trim()).replace(/\/+$/, '');
    switch (downloadSource) {
        case "registry": return `registry:${base("registryUrl")}#${(tasks.getInput("registryMirrorName", false) || '').trim()}`;
        case "mirror": return `mirror:${base("mirrorBaseUrl")}`;
        default: return 'hashicorp';
    }
}

/**
 * Reads the trust record, or undefined when there is none, it is malformed, or it
 * describes a different binary than the recorded hash.
 */
export function readCacheTrust(packerPath: string): CacheTrust | undefined {
    try {
        const recordedHash = fs.readFileSync(getCacheHashSidecarPath(packerPath), 'utf8').trim().toLowerCase();
        if (!SHA256_HEX_PATTERN.test(recordedHash)) return undefined;
        const trustPath = getCacheTrustSidecarPath(packerPath);
        if (fs.statSync(trustPath).size > CACHE_TRUST_MAX_BYTES) return undefined;
        const trust = JSON.parse(fs.readFileSync(trustPath, 'utf8')) as CacheTrust | null;
        if (trust && trust.sha256 === recordedHash && typeof trust.signed === 'boolean'
            && Array.isArray(trust.sources) && trust.sources.every(s => typeof s === 'string')) {
            return trust;
        }
    } catch (error) {
        tasks.debug(`No usable trust record for ${packerPath}: ${error instanceof Error ? error.message : error}`);
    }
    return undefined;
}

/**
 * Whether the way the cached binary was verified is good enough for this job (#136).
 *
 * The cache is keyed by name, version and architecture only, so without this a binary
 * that one job accepted on a private registry's checksum was handed to a later job that
 * requires HashiCorp's signature. A signature satisfies every job. A checksum satisfies
 * only a job that does not require a signature and uses a source it was checked against.
 * An entry with no trust record is treated as checksum-only from an unknown source.
 */
function cacheTrustSatisfiesThisJob(packerPath: string, downloadSource: string): boolean {
    const trust = readCacheTrust(packerPath);
    if (trust?.signed) return true;
    // The registry source has no signature step, so the toggle does not apply to it.
    if (downloadSource !== 'registry' && getBoolInputDefaultTrue("requireGpgSignature")) return false;
    return !!trust && trust.sources.includes(getSourceId(downloadSource));
}

/**
 * Records how the binary was verified. Written before the hash, atomically, and
 * best-effort like it. What an earlier record proved about the same bytes is kept, so
 * jobs that use different sources do not keep re-verifying each other's entry.
 */
export function recordCacheTrust(packerPath: string, signed: boolean, sourceId: string): void {
    const sidecarPath = getCacheTrustSidecarPath(packerPath);
    const tempPath = `${sidecarPath}.${uuidV4()}.tmp`;
    try {
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(packerPath)).digest('hex');
        const earlier = readCacheTrust(packerPath);
        const known = earlier?.sha256 === sha256 ? earlier : undefined;
        const trust: CacheTrust = {
            sha256,
            signed: signed || known?.signed === true,
            sources: [...new Set([...(known?.sources ?? []), sourceId])],
        };
        fs.writeFileSync(tempPath, JSON.stringify(trust), { mode: 0o600 });
        fs.renameSync(tempPath, sidecarPath);
    } catch (error) {
        tasks.debug(`Could not record how ${packerPath} was verified: ${error instanceof Error ? error.message : error}`);
        try { fs.unlinkSync(tempPath); } catch { /* best effort */ }
    }
}

/**
 * On a cache hit, cheaply (no network) re-verifies the cached binary against the hash
 * recorded when it was first downloaded and verified (#136).
 *
 * Returns TRUE only when a well-formed record existed and the cached binary matched
 * it. Returns FALSE for every "cannot check" outcome, which the caller escalates to a
 * remote re-verification rather than silently trusting:
 *
 *   - no sidecar (cached before this check existed, or cached by a run with
 *     verification disabled),
 *   - the sidecar cannot be stat'd or read,
 *   - the sidecar exists and is readable but is NOT a 64-character SHA256 digest.
 *
 * That last case is the one #198 names: an interrupted write (disk full, job
 * cancellation, container kill) leaves an empty or truncated sidecar. Feeding that
 * fragment to verifySha256 produces a ChecksumMismatchError -- by design never
 * downgradable -- so every later install of that version failed with
 * Sha256VerificationFailed, which reads as binary tampering and sends an operator
 * down a security-incident path for what is a torn file. A malformed record is
 * UNVERIFIABLE, not evidence of tampering; it is treated exactly like a missing one.
 * The record is NOT healed here -- healing happens only after the escalated
 * re-verification actually proves the cached binary.
 *
 * A genuine mismatch against a WELL-FORMED record always throws -- but see the
 * trust-boundary note on recordCachedBinaryHash: a match here proves the binary is
 * unchanged since IT WAS LAST RECORDED, which is not the same as proving it was
 * never tampered with by whoever could write both files together.
 */
export async function verifyCachedBinaryHash(packerPath: string): Promise<boolean> {
    const sidecarPath = getCacheHashSidecarPath(packerPath);
    let sidecarExists: boolean;
    try {
        sidecarExists = fs.existsSync(sidecarPath);
    } catch (error) {
        tasks.debug(`Could not check for a cache-integrity hash at ${sidecarPath}: ${error instanceof Error ? error.message : error}`);
        return false;
    }
    if (!sidecarExists) {
        tasks.debug(`No cache-integrity hash recorded for ${packerPath} yet (cached before this check existed, or cached without verification).`);
        return false;
    }
    let recordedHash: string;
    try {
        recordedHash = fs.readFileSync(sidecarPath, 'utf8').trim();
    } catch (error) {
        tasks.debug(`Could not read the cache-integrity hash at ${sidecarPath}: ${error instanceof Error ? error.message : error}`);
        return false;
    }
    if (!SHA256_HEX_PATTERN.test(recordedHash)) {
        tasks.debug(`The cache-integrity hash at ${sidecarPath} is not a 64-character SHA256 digest (${recordedHash.length} character(s) recorded); treating the cache entry as unverifiable rather than tampered.`);
        return false;
    }
    // A genuine mismatch (ChecksumMismatchError) always propagates -- that is real
    // local tampering/corruption, distinct from merely being unable to check.
    await verifySha256(packerPath, recordedHash);
    return true;
}

/**
 * Whether the operator turned off every integrity check the source has, so that a fresh
 * install would verify nothing either. Only then is re-verifying a cached binary pointless.
 * The default source always verifies the checksum, a mirror needs both toggles off, and a
 * registry has no signature step (#579).
 */
function sourceVerificationDisabled(downloadSource: string): boolean {
    switch (downloadSource) {
        case "registry": return !getBoolInputDefaultTrue("requireChecksum");
        case "mirror": return !getBoolInputDefaultTrue("requireChecksum") && !getBoolInputDefaultTrue("requireGpgSignature");
        default: return false;
    }
}

/**
 * A cache hit with NO usable integrity record means the tool was cached before the
 * record existed, by a job that ran with verification disabled, or with a record that
 * was torn on write. A hit whose record is usable but was made under weaker rules than
 * this job's is handled the same way. Unless every check of the source is turned off, this
 * job demands verification, so re-download the release through the exact same source and
 * verification path a fresh install would use and require the cached executable to
 * byte-match the freshly verified one (#136):
 *
 *  - Source UNREACHABLE (isSourceUnreachable: network/DNS/TLS failure, timeout, 5xx, 429,
 *    offline or air-gapped agent): degrade -- warn and keep the pre-existing
 *    trust-the-cache behaviour, so offline cache reuse keeps working. An operator on a
 *    shared persistent agent can opt out of that degradation with
 *    requireOnlineReverification, and forceOnlineReverification never degrades.
 *  - ANYTHING ELSE fails closed, never falling back to the cached copy: material that
 *    fails verification or is withheld, an answer that cannot be used (a login page, a
 *    malformed checksum, a version that is no longer published), a refused host (#334).
 *  - Cached binary differs from the freshly verified release: fail closed.
 *  - Match: delete what else is in the folder, because the match covers only the
 *    executable, and record the hash so future cache hits verify offline.
 */
async function reverifyUnmarkedCacheEntry(
    toolLabel: string,
    cachedPackerPath: string,
    downloadVerifiedZip: () => Promise<DownloadedZip>,
    sourceId: string,
    verificationDisabled: boolean,
    reason: 'unmarked' | 'forced' | 'weaker-policy',
): Promise<void> {
    if (verificationDisabled) {
        tasks.warning(`The cached ${toolLabel} is used WITHOUT re-verification: it is not known to meet this job's settings, or forceOnlineReverification is on, but verification is turned off for this download source.`);
        return;
    }
    if (reason === 'forced') {
        console.log(tasks.loc("ForcingOnlineReverification", toolLabel));
    } else if (reason === 'weaker-policy') {
        console.log(tasks.loc("ReverifyingWeakerCachedTool", toolLabel));
    } else {
        console.log(tasks.loc("ReverifyingCachedTool", toolLabel));
    }
    let zipPath: string;
    let signed: boolean;
    try {
        ({ zipPath, signed } = await downloadVerifiedZip());
    } catch (error) {
        if (!isSourceUnreachable(error)) {
            throw error;
        }
        // forceOnlineReverification says the local record is not enough, so falling back
        // to it when the source is unreachable would undo the setting (#579).
        if (reason === 'forced' || tasks.getBoolInput("requireOnlineReverification", false)) {
            throw new Error(tasks.loc("CachedToolReverificationSourceUnreachable", toolLabel, describeError(error)));
        }
        tasks.warning(tasks.loc("CachedToolReverificationUnavailable", toolLabel, describeError(error)));
        return;
    } finally {
        // downloadVerifiedZip records the source it fetched from; the binary this job
        // actually runs still comes from the cache -- re-assert that.
        tasks.setVariable('packerDownloadedFrom', 'cache');
    }
    const freshDir = await tools.extractZip(zipPath);
    const freshPackerPath = findPackerExecutable(freshDir);
    if (!freshPackerPath) {
        throw new Error(tasks.loc("PackerNotFoundInFolder", freshDir));
    }
    const freshHash = crypto.createHash('sha256').update(fs.readFileSync(freshPackerPath)).digest('hex').toLowerCase();
    const cachedHash = crypto.createHash('sha256').update(fs.readFileSync(cachedPackerPath)).digest('hex').toLowerCase();
    if (freshHash !== cachedHash) {
        throw new Error(tasks.loc("CachedToolReverificationMismatch", toolLabel, freshHash, cachedHash));
    }
    const removed = removeOtherFiles(path.dirname(cachedPackerPath)).filter(name => !OLD_CACHE_RECORD_PATTERN.test(name));
    if (removed.length > 0) {
        tasks.warning(tasks.loc("CachedToolOtherFilesRemoved", toolLabel, removed.map(name => JSON.stringify(name)).join(', ')));
    }
    recordCacheTrust(cachedPackerPath, signed, sourceId);
    recordCachedBinaryHash(cachedPackerPath);
    console.log(tasks.loc("CachedToolReverified", toolLabel));
}

/**
 * Re-runs the configured source's download + verification exactly as a fresh install
 * would (same inputs, same toggles, same trust roots) and returns the verified zip.
 * Used only by the cache-hit re-verification path, which is skipped when
 * sourceVerificationDisabled() -- otherwise every strategy either verifies or throws.
 */
async function downloadVerifiedZipForReverify(downloadSource: string, version: string): Promise<DownloadedZip> {
    switch (downloadSource) {
        case "registry":
            return downloadZipFromRegistry(version, await getValidatedRegistryUrl(), getValidatedMirrorName());
        case "mirror":
            return downloadZipFromMirror(version, getValidatedMirrorBaseUrl());
        default: // "hashicorp"
            return downloadZipFromHashiCorp(version);
    }
}

function getPlatformString(): string {
    switch (os.type()) {
        case "Darwin": return "darwin";
        case "Linux": return "linux";
        case "Windows_NT": return "windows";
        default: throw new Error(tasks.loc("OperatingSystemNotSupported", os.type()));
    }
}

function getArchString(): string {
    switch (os.arch()) {
        case "x64": return "amd64";
        case "ia32": return "386";
        case "arm64": return "arm64";
        case "arm": return "arm";
        default: throw new Error(tasks.loc("ArchitectureNotSupported", os.arch()));
    }
}

function getHashiCorpDownloadUrl(version: string): string {
    return `https://releases.hashicorp.com/packer/${version}/packer_${version}_${getPlatformString()}_${getArchString()}.zip`;
}

function findPackerExecutable(rootFolder: string): string {
    const execPath = path.join(rootFolder, packerToolName + getExecutableExtension());
    const allPaths = tasks.find(rootFolder);
    const matchingResultFiles = tasks.match(allPaths, execPath, rootFolder);
    return matchingResultFiles[0];
}

function getExecutableExtension(): string {
    if (isWindows) {
        return ".exe";
    }
    return "";
}
