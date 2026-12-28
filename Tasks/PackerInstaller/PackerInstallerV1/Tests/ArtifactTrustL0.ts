import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { sharedGate } from './shared-gate';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import {

    getCacheHashSidecarPath,
    getCacheTrustSidecarPath,
    readCacheTrust,
    recordCachedBinaryHash,
    recordCacheTrust,
    verifyCachedBinaryHash,
    verifySha256,
} from '../src/packer-installer';
import { discardArtifactOnFailure, VerificationFailure } from '@4cloudguru/pipeline-task-core';

/**
 * CLASS TEST — artifact trust (#65 / #78 / #136 / #198 / #204).
 *
 * Defect class: an installed artifact is trusted without the verification the task
 * advertises, or the verification's failure/edge state leaves the install path
 * unrecoverable or silently degraded.
 *
 * Three tables, each covering the class rather than one call site:
 *   A. SITE_ROWS  — every trust site the re-runnable signature enumerates in THIS
 *                   repo, with its verdict. A new download strategy or cache path
 *                   shows up here automatically and fails the enumeration assertion
 *                   until it is accounted for. This repository no longer carries
 *                   that signature: it is the shared `check-artifact-trust`
 *                   composite action in 4cloudguru/shared-workflows, which this job
 *                   `uses:` by SHA before the suite runs, so the bytes asserted
 *                   below are the bytes the pin names.
 *   B. EDGE_ROWS  — the failure/edge STATES themselves, driven through the real
 *                   exported helpers: a checksum mismatch (artifact must be gone), a
 *                   zero-length / truncated / non-hex cache record, a valid record
 *                   that matches, a valid record that does not.
 *   C. FLOW_ROWS  — the same edge states end-to-end through the task, where the
 *                   decision depends on inputs: SHA256SUMS absent with the GPG toggle
 *                   on, an unresolvable 'latest', and a cache hit with no usable
 *                   record.
 *
 * Every row is mutation-provable: inverting the guard it exercises turns that row —
 * and only that row's group — RED.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');

// --- Table A: the enumerated trust sites -----------------------------------

type SiteRow = { file: string; fn: string; kind: string; verdict: string; why: string };

const INSTALLER = 'Tasks/PackerInstaller/PackerInstallerV1/src/packer-installer.ts';

const SITE_ROWS: SiteRow[] = [
    // --- #399: the verification DECISION itself is delegated to a package ---
    // Every other row asks whether an artifact reached a verifier. This one asks
    // whether the verifier that runs is the one that was reviewed: verifyDetached
    // is imported from @4cloudguru/pipeline-task-core/gpg, so a drifted floor or a
    // second nested copy silently changes what "verified" means.
    { file: 'Tasks/PackerInstaller/PackerInstallerV1/src/gpg-verifier.ts', fn: 'verifyDetached', kind: 'DELEGATED-VERIFY', verdict: 'PINNED-DELEGATE', why: 'declared floor and a single resolved copy of the package that owns the signature decision (#399)' },

    // --- acquisition: every path that pulls a binary off the network ---
    { file: INSTALLER, fn: 'downloadZipFromHashiCorp', kind: 'ACQUIRE', verdict: 'VERIFIED', why: 'GPG-signed SHA256SUMS from releases.hashicorp.com' },
    { file: INSTALLER, fn: 'downloadZipFromRegistry', kind: 'ACQUIRE', verdict: 'VERIFIED', why: 'registry-provided sha256, mandatory under requireChecksum' },
    { file: INSTALLER, fn: 'downloadZipFromMirror', kind: 'ACQUIRE', verdict: 'VERIFIED', why: 'mirror SHA256SUMS + its GPG signature' },

    // --- #204: a rejected artifact must not outlive the check that rejected it ---
    { file: INSTALLER, fn: 'downloadZipFromHashiCorp', kind: 'VERIFY', verdict: 'DISCARDS-ON-FAILURE', why: 'hashicorp GPG check (#204)' },
    { file: INSTALLER, fn: 'downloadZipFromHashiCorp', kind: 'VERIFY', verdict: 'DISCARDS-ON-FAILURE', why: 'hashicorp SHA256 check (#204)' },
    { file: INSTALLER, fn: 'downloadZipFromRegistry', kind: 'VERIFY', verdict: 'DISCARDS-ON-FAILURE', why: 'registry SHA256 check (#204)' },
    { file: INSTALLER, fn: 'downloadZipFromMirror', kind: 'VERIFY', verdict: 'DISCARDS-ON-FAILURE', why: 'mirror GPG check (#204)' },
    { file: INSTALLER, fn: 'downloadZipFromMirror', kind: 'VERIFY', verdict: 'DISCARDS-ON-FAILURE', why: 'mirror SHA256 check (#204)' },

    // --- #204, second half: the deletion has to leave a record ---------------
    // The discard lives in @4cloudguru/pipeline-task-core, which cannot reach the
    // ADO task lib, so the log line naming the deleted artifact is passed IN. That
    // makes it an argument a call site can omit and still compile, deleting the
    // artifact silently -- which is why the gate enumerates these separately.
    { file: INSTALLER, fn: 'downloadZipFromHashiCorp', kind: 'DISCARD', verdict: 'REPORTS-DISCARD', why: 'hashicorp discard names the artifact it deleted (#204)' },
    { file: INSTALLER, fn: 'downloadZipFromRegistry', kind: 'DISCARD', verdict: 'REPORTS-DISCARD', why: 'registry discard names the artifact it deleted (#204)' },
    { file: INSTALLER, fn: 'downloadZipFromMirror', kind: 'DISCARD', verdict: 'REPORTS-DISCARD', why: 'mirror GPG discard names the artifact it deleted (#204)' },
    { file: INSTALLER, fn: 'downloadZipFromMirror', kind: 'DISCARD', verdict: 'REPORTS-DISCARD', why: 'mirror SHA256 discard names the artifact it deleted (#204)' },
    {
        file: INSTALLER, fn: 'verifyCachedBinaryHash', kind: 'VERIFY', verdict: 'EXEMPT-CACHE-VERIFY',
        why: 'verifies the AGENT-CACHED binary, which other jobs may be using: a failed check fails the task without evicting the cache entry',
    },

    // --- #65: the require-signature toggle on the "no checksum file" branch ---
    {
        file: INSTALLER, fn: 'downloadZipFromMirror', kind: 'SUMS-ABSENT', verdict: 'HONORS-SIGNATURE-TOGGLE',
        why: 'the SHA256SUMS is what the .sig signs, so "no SUMS published" also means "no signature": requireGpgSignature is read on this branch too (#65)',
    },

    // --- #136: the cache is a trust boundary ---
    {
        file: INSTALLER, fn: 'downloadPacker', kind: 'CACHE-ADMIT', verdict: 'REVERIFIES-AND-GATES',
        why: 'a hit is re-verified offline against the recorded hash, an entry with no usable record is escalated to a remote re-verification, and a record is written only for an artifact this run actually verified (#136)',
    },

    // --- #198: the cache-integrity record's own edge states ---
    {
        file: INSTALLER, fn: 'verifyCachedBinaryHash', kind: 'RECORD-READ', verdict: 'VALIDATES-RECORD',
        why: 'a zero-length/truncated record is unverifiable, not tampering: validated as 64 hex characters before it is used as an expectation (#198)',
    },
    {
        file: INSTALLER, fn: 'recordCachedBinaryHash', kind: 'RECORD-WRITE', verdict: 'ATOMIC-WRITE',
        why: 'temp file + rename, so an interrupted write can never leave the truncated record that #198 is about',
    },

    {
        file: INSTALLER, fn: 'readCacheTrust', kind: 'RECORD-READ', verdict: 'VALIDATES-RECORD',
        why: 'the trust record counts only when it names the same well-formed hash as the integrity record; anything else reads as "verification unknown" (#136)',
    },

    // --- #78: 'latest' must not silently become a pinned stale version ---
    { file: INSTALLER, fn: 'resolveVersionFromRegistry', kind: 'LATEST', verdict: 'FAILS-CLOSED', why: "a registry that cannot answer 'latest' fails the task (#580)" },
    {
        file: INSTALLER, fn: 'resolveVersionFromHashiCorp', kind: 'LATEST', verdict: 'FAILS-CLOSED',
        why: 'an unreachable checkpoint API fails the task instead of installing a hardcoded FALLBACK_PACKER_VERSION (#78)',
    },
];

// --- Table B: the edge states, against the real helpers ---------------------

type EdgeRow = {
    what: string;
    /** Content written to the sidecar before the check; undefined = no sidecar at all. */
    record?: string;
    /** Expected verifyCachedBinaryHash outcome: true/false, or 'throws' for a real mismatch. */
    expect: true | false | 'throws';
};

/**
 * Table B1 — the cache-integrity record (#198/#136). Rows expecting `false` go RED if
 * the SHA256_HEX_PATTERN validation in verifyCachedBinaryHash is removed or inverted
 * (they then throw a tampering-shaped Sha256VerificationFailed, which is exactly the
 * brick #198 describes). The `'throws'` row goes RED if the validation is widened so
 * far that a genuine mismatch stops failing.
 */
const RECORD_ROWS: EdgeRow[] = [
    { what: 'no record at all (legacy cache entry)', record: undefined, expect: false },
    { what: 'a zero-length record (interrupted write)', record: '', expect: false },
    { what: 'a whitespace-only record', record: '   \n', expect: false },
    { what: 'a truncated record (12 of 64 hex characters)', record: 'aabbccddeeff', expect: false },
    { what: 'an over-long record (65 hex characters)', record: 'a'.repeat(65), expect: false },
    { what: 'a 64-character record that is not hex', record: 'z'.repeat(64), expect: false },
    { what: 'a record carrying a filename as well as a digest', record: `${'a'.repeat(64)}  packer`, expect: false },
    { what: 'a well-formed record that matches the cached binary', record: 'MATCH', expect: true },
    { what: 'a well-formed record that does NOT match (real tampering)', record: 'b'.repeat(64), expect: 'throws' },
];

// --- Table C: the same states end-to-end through the task -------------------

type FlowRow = { fixture: string; what: string; outcome: 'success' | 'failure'; expectText?: string; forbidText?: string };

/**
 * Table C. Each row runs the real task under the mock runner. Rows go RED when the
 * guard named in `what` is inverted, and only those rows do.
 */
const FLOW_ROWS: FlowRow[] = [
    {
        fixture: 'MirrorSumsMissingGpgRequiredFail',
        what: 'mirror publishes no SHA256SUMS while requireGpgSignature is on (#65)',
        outcome: 'failure',
        expectText: 'GPG signature verification is required',
    },
    {
        fixture: 'MirrorChecksumOptOutSuccess',
        what: 'mirror publishes no SHA256SUMS and BOTH toggles are off — installs with a warning (#65 must not over-block)',
        outcome: 'success',
        expectText: 'WITHOUT any local integrity verification',
    },
    {
        fixture: 'MirrorSha256MismatchFail',
        what: 'a mirror hash mismatch is fatal even with requireChecksum off (#204)',
        outcome: 'failure',
    },
    {
        fixture: 'HashiCorpLatestCheckpointDownFail',
        what: "'latest' cannot be resolved — no silent fallback to a pinned version (#78)",
        outcome: 'failure',
    },
    {
        fixture: 'CacheHitHashMismatchFail',
        what: 'a cache hit whose well-formed record does not match the binary (#136)',
        outcome: 'failure',
    },
    {
        fixture: 'CacheHitUnmarkedReverifyMismatchFail',
        what: 'a cache hit with NO record whose binary differs from the freshly verified release (#136)',
        outcome: 'failure',
    },
    {
        fixture: 'CacheHitUnmarkedVerificationFailureFail',
        what: 'a reachable source serving material that fails verification during re-verification — fail closed, not degrade (#136)',
        outcome: 'failure',
    },
    {
        fixture: 'CacheHitUnmarkedChecksumUnavailableFail',
        what: 'a reachable source that WITHHOLDS the checksum entirely during re-verification — fail closed, not degrade even with requireOnlineReverification off (#334)',
        outcome: 'failure',
    },
    {
        fixture: 'CacheHitTruncatedSidecarDegrades',
        what: 'a truncated record + an unreachable source degrades with a warning instead of bricking the version (#198)',
        outcome: 'success',
        // Under the mock runner task.json's message table is not loaded, so a
        // localized string surfaces as its loc KEY — which is the stable identity to
        // assert on: what matters is that the run degrades through
        // CachedToolReverificationUnavailable rather than dying on a
        // Sha256VerificationFailed that reads as tampering.
        expectText: 'CachedToolReverificationUnavailable',
        forbidText: 'Sha256VerificationFailed',
    },
    {
        fixture: 'CacheHitHashMatchSuccess',
        what: 'a cache hit whose record matches and is signed installs offline, with no network call (#136 must not over-block)',
        outcome: 'success',
        forbidText: 'ReverifyingWeakerCachedTool',
    },
    {
        fixture: 'CacheHitChecksumOnlyGpgRequired',
        what: 'a registry (checksum-only) entry is hit by a job that requires a signature — verified again, and then recorded as signed (#136)',
        outcome: 'success',
        expectText: `GPG_CHECKED`,
    },
    {
        fixture: 'CacheHitChecksumOnlyGpgRequiredMismatchFail',
        what: 'the same hit, when the cached binary is not the signed release — the attack #136 describes',
        outcome: 'failure',
        expectText: 'CachedToolReverificationMismatch',
    },
    {
        fixture: 'CacheHitNoTrustRecordGpgRequired',
        what: 'an entry without a trust record is hit by a job that requires a signature — treated as checksum-only (#136)',
        outcome: 'success',
        expectText: 'GPG_CHECKED',
    },
    {
        fixture: 'CacheHitOtherSourceReverified',
        what: 'a checksum-only entry from another source is hit — that source\'s word does not count for this one (#136)',
        outcome: 'success',
        expectText: 'DOWNLOADED:https://mirror.example.com/packer/1.12.0/',
    },
    {
        fixture: 'CacheHitSameSourceOffline',
        what: 'a checksum-only entry from this same source is hit and no signature is required — stays offline',
        outcome: 'success',
        forbidText: 'DOWNLOADED:',
    },
    {
        fixture: 'CacheHitSignedOffline',
        what: 'a signed entry is hit by a job using another source — stays offline',
        outcome: 'success',
        forbidText: 'DOWNLOADED:',
    },
    {
        fixture: 'CacheHitMarkedForceReverifyPass',
        what: 'forceOnlineReverification=true escalates online even though the recorded sidecar hash is valid, and still succeeds on a genuine match — the residual #136 reopen names: the sidecar lives in the same tool cache as the binary it protects, so a valid match alone cannot be trusted as an adversarial control',
        outcome: 'success',
        // Proves this took the FORCED path, not the no-sidecar one it could be
        // confused with if the escalation trigger regressed to only fire on a
        // missing/invalid record.
        expectText: 'ForcingOnlineReverification',
        forbidText: 'ReverifyingCachedTool',
    },
];

describe('artifact trust (class test #65/#78/#136/#198/#204)', function () {
    this.timeout(30000);

    describe('A. every enumerated trust site in this repo', () => {
        // This repository no longer carries the gate: it is the shared composite
        // `check-artifact-trust`, and this job `uses:` it by SHA before the suite
        // runs, which is what makes the bytes asserted here the bytes the pin names.
        // sharedGate() THROWS when it cannot find them — never skips.
        //
        // The signature exits non-zero when it finds residuals, and execFileSync
        // throws on a non-zero exit — capture stdout from the error so a residual
        // fails an ASSERTION below rather than aborting the whole suite at load.
        // The resolution happens in before() rather than in this describe body: a
        // throw here would surface as mocha's "uncaught error outside of test
        // suite" with the message detached from the suite that needs it.
        let report: {
            sites: Array<{ rel: string; fn: string; kind: string; verdict: string; why: string; line: number }>;
            failures: number;
        };
        before(() => {
            const gate = sharedGate(REPO_ROOT, 'check-artifact-trust',
                'check-artifact-trust.js', ['lib/package-delegation.js']);
            let stdout: string;
            try {
                stdout = execFileSync(process.execPath, [gate, REPO_ROOT, '--json'], { encoding: 'utf8' });
            } catch (err) {
                stdout = String((err as { stdout?: string }).stdout ?? '');
                assert.ok(stdout.trim().startsWith('{'), `signature produced no JSON: ${String(err)}`);
            }
            report = JSON.parse(stdout);
        });

        it('leaves no residual instance of the class anywhere in src/', () => {
            assert.strictEqual(
                report.failures, 0,
                `residual artifact-trust sites:\n${JSON.stringify(report.sites.filter(s => s.verdict !== 'OK'), null, 2)}`,
            );
        });

        it('enumerates exactly the sites this table accounts for', () => {
            const seen = report.sites.map(s => `${s.rel}:${s.kind}:${s.fn}:${s.verdict}`).sort();
            const known = SITE_ROWS.map(s => `${s.file}:${s.kind}:${s.fn}:${s.verdict}`).sort();
            assert.deepStrictEqual(
                seen, known,
                'a trust site appeared, vanished, or changed verdict — add it to SITE_ROWS with its verdict and reason',
            );
        });

        for (const row of SITE_ROWS) {
            it(`${row.fn}() [${row.kind}] is ${row.verdict}`, () => {
                const site = report.sites.find(s => s.rel === row.file && s.fn === row.fn && s.kind === row.kind && s.verdict === row.verdict);
                assert.ok(site, `site not found with that verdict: ${row.fn} [${row.kind}] ${row.verdict} — ${row.why}`);
            });
        }
    });

    describe('B1. a verification failure discards the artifact (#204)', () => {
        function tempArtifact(content: string): string {
            const file = path.join(os.tmpdir(), `artifact-trust-${process.pid}-${Math.random().toString(36).slice(2)}.zip`);
            fs.writeFileSync(file, content);
            return file;
        }

        it('a checksum MISMATCH deletes the downloaded artifact', async () => {
            const artifact = tempArtifact('tampered-zip-bytes');
            try {
                await assert.rejects(
                    discardArtifactOnFailure(artifact, () => verifySha256(artifact, 'a'.repeat(64))),
                    /SHA256|Sha256/,
                );
                assert.ok(!fs.existsSync(artifact), 'a checksum-mismatched artifact must not be left on disk');
            } finally {
                try { fs.unlinkSync(artifact); } catch { /* already gone, which is the point */ }
            }
        });

        it('a SIGNATURE failure deletes the downloaded artifact', async () => {
            const artifact = tempArtifact('unsigned-zip-bytes');
            try {
                await assert.rejects(
                    discardArtifactOnFailure(artifact, async () => { throw new VerificationFailure('GPG signature verification failed for SHA256SUMS'); }),
                    /GPG signature verification failed/,
                );
                assert.ok(!fs.existsSync(artifact), 'an artifact whose signature failed must not be left on disk');
            } finally {
                try { fs.unlinkSync(artifact); } catch { /* already gone */ }
            }
        });

        it('a PASSING verification keeps the artifact (the guard must not delete good downloads)', async () => {
            const artifact = tempArtifact('good-zip-bytes');
            const digest = require('crypto').createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
            try {
                await discardArtifactOnFailure(artifact, () => verifySha256(artifact, digest));
                assert.ok(fs.existsSync(artifact), 'a verified artifact must survive');
            } finally {
                try { fs.unlinkSync(artifact); } catch { /* best effort */ }
            }
        });

        it('an unlink failure does not mask the verification error', async () => {
            const missing = path.join(os.tmpdir(), `artifact-trust-absent-${process.pid}.zip`);
            await assert.rejects(
                discardArtifactOnFailure(missing, async () => { throw new VerificationFailure('checksum mismatch'); }),
                /checksum mismatch/,
            );
        });
    });

    describe('B2. the cache-integrity record\'s edge states (#198/#136)', () => {
        let dir: string;
        let binary: string;

        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-trust-cache-'));
            // As in the tool cache: the records go beside the 'x64' folder.
            fs.mkdirSync(path.join(dir, 'x64'));
            binary = path.join(dir, 'x64', 'packer');
            fs.writeFileSync(binary, 'cached-packer-binary');
        });
        afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

        const actualDigest = () => require('crypto').createHash('sha256').update(fs.readFileSync(binary)).digest('hex');

        for (const row of RECORD_ROWS) {
            it(`${row.expect === 'throws' ? 'fails on' : `reports ${row.expect} for`} ${row.what}`, async () => {
                const sidecar = getCacheHashSidecarPath(binary);
                if (row.record !== undefined) {
                    fs.writeFileSync(sidecar, row.record === 'MATCH' ? actualDigest() : row.record);
                }
                if (row.expect === 'throws') {
                    // Names the folder to delete, and still gives both hashes.
                    await assert.rejects(verifyCachedBinaryHash(binary), (error: Error) => error.name === 'ChecksumMismatchError'
                        && error.message.includes(path.dirname(binary)) && error.message.includes(actualDigest()));
                    return;
                }
                assert.strictEqual(await verifyCachedBinaryHash(binary), row.expect);
            });
        }

        it('accepts an uppercase well-formed record (hex comparison is case-insensitive)', async () => {
            fs.writeFileSync(getCacheHashSidecarPath(binary), actualDigest().toUpperCase());
            assert.strictEqual(await verifyCachedBinaryHash(binary), true);
        });

        it('records the hash atomically, leaving no temp file behind', () => {
            recordCachedBinaryHash(binary);
            const sidecar = getCacheHashSidecarPath(binary);
            assert.strictEqual(fs.readFileSync(sidecar, 'utf8'), actualDigest());
            const strays = fs.readdirSync(dir).filter(f => f.endsWith('.tmp'));
            assert.deepStrictEqual(strays, [], 'an atomic write must not leave a temp file behind');
        });

        it('records how the binary was verified, and keeps what earlier jobs proved about the same bytes', () => {
            recordCacheTrust(binary, false, 'registry:a');
            recordCachedBinaryHash(binary);
            assert.deepStrictEqual(readCacheTrust(binary), { sha256: actualDigest(), signed: false, sources: ['registry:a'] });
            recordCacheTrust(binary, true, 'hashicorp');
            recordCacheTrust(binary, false, 'registry:a');
            assert.deepStrictEqual(readCacheTrust(binary), { sha256: actualDigest(), signed: true, sources: ['registry:a', 'hashicorp'] });
            assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
        });

        it('does not carry a signed record over to a different binary', () => {
            recordCacheTrust(binary, true, 'hashicorp');
            recordCachedBinaryHash(binary);
            fs.writeFileSync(binary, 'another-binary');
            recordCachedBinaryHash(binary); // e.g. by an older installer that knows only the hash
            assert.strictEqual(readCacheTrust(binary), undefined);
            recordCacheTrust(binary, false, 'registry:a');
            assert.strictEqual(readCacheTrust(binary)?.signed, false);
        });

        for (const bad of ['', 'null', '{', '[]', '{"signed":true}', '{"sha256":"HASH","signed":"yes","sources":[]}', '{"sha256":"HASH","signed":true,"sources":[1]}']) {
            it(`ignores a malformed trust record: ${JSON.stringify(bad)}`, () => {
                recordCachedBinaryHash(binary);
                fs.writeFileSync(getCacheTrustSidecarPath(binary), bad.replace('HASH', actualDigest()));
                assert.strictEqual(readCacheTrust(binary), undefined);
            });
        }

        it('ignores an oversized trust record instead of reading it', () => {
            recordCachedBinaryHash(binary);
            const trust = JSON.stringify({ sha256: actualDigest(), signed: true, sources: [] });
            fs.writeFileSync(getCacheTrustSidecarPath(binary), trust);
            assert.ok(readCacheTrust(binary), 'precondition: the same record is accepted at a normal size');
            fs.writeFileSync(getCacheTrustSidecarPath(binary), trust + ' '.repeat(64 * 1024));
            assert.strictEqual(readCacheTrust(binary), undefined);
        });

        it('heals a torn record: re-recording restores a verifiable entry', async () => {
            const sidecar = getCacheHashSidecarPath(binary);
            fs.writeFileSync(sidecar, 'aabbccddeeff');
            assert.strictEqual(await verifyCachedBinaryHash(binary), false, 'a torn record must read as unverifiable');
            recordCachedBinaryHash(binary);
            assert.strictEqual(await verifyCachedBinaryHash(binary), true, 're-recording must restore a verifiable entry');
        });
    });

    describe('C. the same states end-to-end through the task', () => {
        before(() => {
            delete process.env.NODE_OPTIONS;
            (ttm.MockTestRunner.prototype as unknown as { getNodePath: () => string }).getNodePath = function () {
                return process.execPath;
            };
        });

        for (const row of FLOW_ROWS) {
            it(`${row.outcome === 'failure' ? 'fails' : 'installs'} when ${row.what}`, async () => {
                const tr = new ttm.MockTestRunner(path.join(__dirname, `${row.fixture}.js`));
                await tr.runAsync();
                const detail = `\nSTDOUT: ${tr.stdout}\nSTDERR: ${tr.stderr}`;
                if (row.outcome === 'failure') {
                    assert.ok(tr.failed, `task should have failed (${row.fixture})${detail}`);
                    assert.ok(tr.errorIssues.length > 0, `should have an error issue (${row.fixture})${detail}`);
                    if (row.expectText) {
                        assert.ok(
                            tr.errorIssues.some(e => e.includes(row.expectText!)) || tr.stdout.includes(row.expectText),
                            `expected "${row.expectText}" in the failure (${row.fixture})${detail}`,
                        );
                    }
                    return;
                }
                assert.ok(tr.succeeded, `task should have succeeded (${row.fixture})${detail}`);
                assert.strictEqual(tr.errorIssues.length, 0, `should have no errors (${row.fixture})${detail}`);
                if (row.expectText) {
                    assert.ok(
                        tr.warningIssues.some(w => w.includes(row.expectText!)) || tr.stdout.includes(row.expectText),
                        `expected "${row.expectText}" in the output (${row.fixture})${detail}`,
                    );
                }
                if (row.forbidText) {
                    assert.ok(
                        !tr.stdout.includes(row.forbidText),
                        `"${row.forbidText}" must not appear — an unverifiable record must not be reported as tampering (${row.fixture})${detail}`,
                    );
                }
            });
        }
    });
});
