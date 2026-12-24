import * as assert from 'assert';
import * as fs from 'fs';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import * as os from 'os';
import * as path from 'path';
import * as openpgp from 'openpgp';
import { fetchWithTimeout, fetchJson, fetchText, fetchTextAllow404, fetchBuffer, downloadToFile } from '../src/http-client';
import { HASHICORP_GPG_PUBLIC_KEY } from '../src/hashicorp-gpg-key';
import { redactUrl } from '../src/packer-installer';
import { parseAllowedHosts, isHostAllowed, isPrivateOrLinkLocalHost, resolvesToPrivateOrLinkLocalAddress } from '@4cloudguru/pipeline-task-core';

// Table-driven class test for the egress-authorization defect class
// (#161/#188/#191/#200/#201). Kept in its own file so its three tables stay
// readable; imported for its side effect of registering the suite.
import './EgressAuthorizationL0';

// Table-driven class test for the artifact-trust defect class
// (#65/#78/#136/#198/#204): every path by which a binary becomes trusted, plus the
// failure/edge states of the verification itself. Kept in its own file so its three
// tables stay readable; imported for its side effect of registering the suite.
import './ArtifactTrustL0';
import './GpgKeyExpiryL0';
// The real embedded key against real releases from before and after HashiCorp
// re-certified it: both generations of its self-signature must stay embedded.
import './GpgTrustRootL0';
// This extension's half of azure-pipelines-terraform#879: downloadToFile was the
// one network op in this module its siblings' withRetry did not cover.
import './NetworkRetryClassL0';
// End-to-end coverage for index.ts's SIGTERM/SIGINT/uncaughtException/
// unhandledRejection registration (azure-pipelines-terraform#1113, suite-scope residual).
import './SignalHandlerL0';
// The real undici ProxyAgent against the real global fetch through a loopback
// CONNECT proxy: every mock-runner scenario stubs undici, so this is the only row
// that would notice a dispatcher Node's fetch cannot use (undici 8 under Node 24).
import './ProxyDispatcherL0';

describe('PackerInstaller Test Suite', function () {

    it('classifies mirror hosts and resolved addresses', async () => {
        assert.deepStrictEqual(parseAllowedHosts(' Mirror.Example.com,\n*.trusted.example '), ['mirror.example.com', '*.trusted.example']);
        assert.ok(isHostAllowed('mirror.example.com', ['mirror.example.com']));
        assert.ok(isHostAllowed('cdn.trusted.example', ['*.trusted.example']));
        assert.ok(!isHostAllowed('evil.example.com', ['*.trusted.example']));

        for (const address of ['localhost', '127.0.0.1', '10.1.2.3', '10.1.2.3:8443', '172.16.0.1', '192.168.1.1', '169.254.1.1', '[::1]', 'fe80::1', 'fc00::1']) {
            assert.ok(isPrivateOrLinkLocalHost(address), `expected private address: ${address}`);
        }
        assert.ok(!isPrivateOrLinkLocalHost('8.8.8.8'));
        assert.ok(await resolvesToPrivateOrLinkLocalAddress('mirror.example.com', async () => [{ address: '10.0.0.8' }]));
        assert.ok(!await resolvesToPrivateOrLinkLocalAddress('public.example.com', async () => [{ address: '8.8.8.8' }]));
    });

    it('streams an allowed mirror response to disk', async () => {
        const originalFetch = globalThis.fetch;
        const destination = path.join(os.tmpdir(), `packer-download-${Date.now()}.zip`);
        globalThis.fetch = async () => new Response('fake-zip-content', { status: 200 });
        try {
            await downloadToFile('https://mirror.example.com/packer.zip', destination, 1000, hostname => {
                assert.strictEqual(hostname, 'mirror.example.com');
            });
            assert.strictEqual(fs.readFileSync(destination, 'utf8'), 'fake-zip-content');
        } finally {
            globalThis.fetch = originalFetch;
            try { fs.unlinkSync(destination); } catch { /* best effort cleanup */ }
        }
    });

    before(() => {
        // Prevent VSCode debug path-with-spaces issue when spawning child processes
        delete process.env.NODE_OPTIONS;
        // Use the current Node executable instead of downloading a versioned one
        (ttm.MockTestRunner.prototype as unknown as { getNodePath: () => string }).getNodePath = function () {
            return process.execPath;
        };
    });

    after(() => { });

    function runValidations(validator: () => void, tr: ttm.MockTestRunner) {
        try {
            validator();
        } catch (error) {
            console.log("STDERR", tr.stderr);
            console.log("STDOUT", tr.stdout);
            throw error;
        }
    }

    function expectSuccess(file: string) {
        it(file, async () => {
            const tp = path.join(__dirname, `${file}.js`);
            const tr: ttm.MockTestRunner = new ttm.MockTestRunner(tp);
            await tr.runAsync();
            runValidations(() => {
                assert.ok(tr.succeeded, 'task should have succeeded');
                assert.ok(tr.errorIssues.length === 0, 'should have no errors. errors: ' + tr.errorIssues);
            }, tr);
        });
    }

    // `reason` is required: a fixture whose mocks are incomplete also "fails", on a
    // missing function or a DNS lookup, without ever reaching the check it is named
    // after. Ten of these rows passed that way for months (#575). The fixtures' own
    // extract/cache mocks throw different messages, so matching the reason also shows
    // that the run stopped before the binary was unpacked.
    function expectFailure(file: string, reason: string) {
        it(file, async () => {
            const tp = path.join(__dirname, `${file}.js`);
            const tr: ttm.MockTestRunner = new ttm.MockTestRunner(tp);
            await tr.runAsync();
            runValidations(() => {
                assert.ok(tr.failed, 'task should have failed');
                const issues = tr.errorIssues.join('\n');
                assert.ok(issues.includes(reason), `expected the failure to be '${reason}'. errors: ${issues}`);
            }, tr);
        });
    }

    // --- Success cases ---
    expectSuccess('HashiCorpSpecificVersionSuccess');
    expectSuccess('HashiCorpLatestSuccess');
    // #189: the two scenarios below point the mock runner at ../src/index.js
    // itself, not at the RunInstaller.js re-implementation, so the declared
    // task.json execution entry point is exercised (and measured — it is no
    // longer excluded in .nycrc.json) on both its success and its fail-closed path.
    it('EntryPointInstallSuccess', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'EntryPointInstallSuccess.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded. errors: ' + tr.errorIssues);
            assert.ok(
                tr.stdout.includes('EntryPoint test: prependPath(' + path.join(path.sep + 'opt', 'hostedtoolcache', 'packer', '1.12.0', 'x64') + ')'),
                'src/index.ts must prepend the install directory to PATH when PATH does not already start with it. stdout: ' + tr.stdout
            );
            assert.ok(
                tr.stdout.includes('Packer v1.12.0'),
                'src/index.ts must run the post-install `packer version` verification. stdout: ' + tr.stdout
            );
        }, tr);
    });
    expectFailure('EntryPointVerifyFail', 'packer failed with return code: 1');

    expectSuccess('CachedInstallSuccess');
    expectSuccess('RegistrySpecificVersionSuccess');

    // #1024: the hashicorp and mirror sources verify SHA256SUMS against the pinned
    // HashiCorp GPG key; the registry source has no signature verifier at all, and
    // requireGpgSignature is hidden on this path by a UI-only visibleRule. A
    // checksum-verified registry install must still disclose that no signature was
    // verified, not read identically to a GPG-anchored one.
    it('registry specific version: should warn that the trust anchor is checksum-only even when the checksum verifies (#1024)', async () => {
        const tp = path.join(__dirname, 'RegistrySpecificVersionSuccess.js');
        const tr: ttm.MockTestRunner = new ttm.MockTestRunner(tp);
        await tr.runAsync();

        runValidations(() => {
            assert(tr.succeeded, 'the install still succeeds -- this is a disclosure, not a failure');
            assert(
                tr.warningIssues.some(w => w.includes('loc_mock_RegistryTrustAnchorIsChecksumOnly')),
                'a checksum-verified registry install must still disclose that no signature was verified. warnings: '
                + tr.warningIssues,
            );
        }, tr);
    });
    expectSuccess('MirrorCustomUrlSuccess');
    expectSuccess('CacheHitHashMatchSuccess');   // #136: cache-hit re-verification matches recorded hash

    // --- Failure cases ---
    expectFailure('InsecureUrlReject', 'mirrorBaseUrl must use https://');
    expectFailure('Sha256VerificationFail', 'loc_mock_Sha256VerificationFailed aabbccdd00112233aabbccdd00112233aabbccdd00112233aabbccdd00112233 0000000000000000000000000000000000000000000000000000000000000000');
    expectFailure('InvalidVersionFail', 'loc_mock_InputVersionNotValidSemanticVersion not-a-version');
    expectFailure('GpgSignatureRequiredButMissing', 'packer_1.12.0_SHA256SUMS.sig) and signature verification is required');
    expectFailure('RegistryEmptySha256Rejected', 'the registry did not provide a sha256');
    expectFailure('RegistryInsecureDownloadUrlReject', 'loc_mock_InsecureUrlRejected http://storage.example.com/');
    expectFailure('RegistryUrlInvalidReject', 'registryUrl must use https://');   // #139: insecure/malformed registryUrl input rejected before any fetch
    // azure-pipelines-terraform#1110 finding 2, suite-scope residual: every consumer
    // concatenates a fixed API path onto registryUrl, so a query string or a
    // non-empty fragment in the base silently retargets the request. Asserted on
    // the specific rejection message, not just tr.failed -- the fixtures also mock
    // fetchJson to throw as a backstop, so a bare failure would pass even with the
    // guard removed.
    // azure-pipelines-terraform#1105 finding 1 (class): a credential in a URL
    // input must never reach a log-visible line -- including task-lib's own
    // `<input>=<value>` debug line, which getInput() writes raw at read time.
    it('RegistryUrlUserinfoNotLogged -- a credential in registryUrl is registered before any line that could show it', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryUrlUserinfoNotLogged.js'));
        await tr.runAsync();
        runValidations(() => {
            const visible = (tr.stdout + '\n' + tr.stderr + '\n' + tr.errorIssues.join('\n')).split('\n').filter((l) => !l.includes('task.setsecret'));
            assert.ok(!visible.some((l) => l.includes('PAT-s3cr3t-value')), 'the credential must not appear in any log-visible line. output: ' + visible.join('\n'));
            const debugLine = visible.find((l) => l.includes('registryUrl='));
            assert.ok(debugLine && !debugLine.includes('svc:'), 'the registryUrl= debug line must be written in redacted form. line: ' + debugLine);
        }, tr);
    });

    for (const [file, what] of [['RegistryUrlQueryReject', "a '?x=' query"], ['RegistryUrlFragmentReject', "a non-empty '#frag'"]] as const) {
        it(`${file} -- ${what} in registryUrl is refused before any fetch, by the query/fragment guard itself`, async () => {
            const tr = new ttm.MockTestRunner(path.join(__dirname, `${file}.js`));
            await tr.runAsync();
            runValidations(() => {
                assert.ok(tr.failed, 'task should have failed');
                const issues = tr.errorIssues.join('\n');
                assert.ok(
                    issues.includes('registryUrl must not carry a query string or fragment'),
                    'the refusal must come from the query/fragment guard, not the fetch backstop. errors: ' + issues,
                );
            }, tr);
        });
    }
    expectFailure('CacheHitHashMismatchFail', 'loc_mock_Sha256VerificationFailed');   // #136: cache-hit re-verification catches local tampering/corruption
    expectFailure('MirrorMissingChecksumFail', 'the mirror did not publish a SHA256SUMS file');
    expectFailure('MirrorChecksumCapitalTrueFail', 'the mirror did not publish a SHA256SUMS file');  // #331: 'True' from unquoted YAML must keep verification ON
    expectFailure('RegistryMirrorNameInvalidReject', "registryMirrorName '../../etc/passwd' is not a valid URL path segment");
    expectFailure('MirrorSumsMissingEntryFail', "packer_1.12.0_linux_amd64.zip is not listed in the mirror's SHA256SUMS");       // #111: SUMS published but our artifact isn't listed in it
    expectFailure('MirrorSumsMissingEntryGpgRequiredFail', "is not listed in the mirror's signed SHA256SUMS"); // #338: signed SUMS omits the artifact -> requireGpgSignature must still refuse

    // --- Mirror GPG (now honored) + typed-error classification ---
    expectFailure('MirrorGpgRequiredMissingFail', 'packer_1.12.0_SHA256SUMS.sig) and signature verification is required');   // requireGpgSignature default true + .sig missing -> fail
    expectFailure('MirrorSha256MismatchFail', 'loc_mock_Sha256VerificationFailed aaaaaaaa00112233');       // genuine mismatch is fatal even with requireChecksum=false

    // --- Mirror egress refusals: assert WHICH message the operator gets, not just
    // that the task failed. The mock task-lib renders loc() as `loc_mock_<KEY>
    // <args>` rather than the real string, so these pin the key and its arguments.
    // That the keys exist in task.json at all is already covered, for every key
    // the installer uses, by the resource-key suite (#201). ---
    it('MirrorPrivateHostRejected', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'MirrorPrivateHostRejected.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a private mirror host must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('loc_mock_MirrorDownloadHostIsPrivate 10.0.0.5'),
                'the refusal must use MirrorDownloadHostIsPrivate and name the host. errors: ' + issues
            );
        }, tr);
    });

    // azure-pipelines-terraform#1110 finding 2 (class fix): mirrorBaseUrl is a base a
    // fixed path is concatenated onto, so a '?' in it retargets every mirror request
    // while the host allowlist sees nothing. Asserted on the guard's own message.
    it('MirrorBaseUrlQueryReject', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'MirrorBaseUrlQueryReject.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a query-carrying mirrorBaseUrl must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('mirrorBaseUrl must not carry a query string or fragment'),
                'the refusal must come from assertPlainUrlBase, not the fetch backstop. errors: ' + issues
            );
        }, tr);
    });

    it('MirrorHostNotAllowedRejected', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'MirrorHostNotAllowedRejected.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a mirror host absent from mirrorAllowedHosts must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('loc_mock_MirrorDownloadHostNotAllowed artifacts.example.com mirror.corp.example.net'),
                'the refusal must use MirrorDownloadHostNotAllowed and name both the host and the allowlist. errors: ' + issues
            );
        }, tr);
    });

    // #330: the SAME refusal, on the registry source's own operator-supplied URL.
    // Both legs reach the network before any registry-chosen download_url exists,
    // which is why the existing download_url guard could not cover them.
    it('RegistryUrlPrivateHostRejected', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryUrlPrivateHostRejected.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a registryUrl on the metadata address must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('loc_mock_RegistryDownloadHostIsPrivate 169.254.169.254'),
                'the refusal must use RegistryDownloadHostIsPrivate and name the host. errors: ' + issues
            );
        }, tr);
    });

    it('RegistryUrlLoopbackRejected', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryUrlLoopbackRejected.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a registryUrl on loopback must be refused even with a pinned version');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('loc_mock_RegistryDownloadHostIsPrivate 127.0.0.1'),
                'the refusal must use RegistryDownloadHostIsPrivate and name the host. errors: ' + issues
            );
        }, tr);
    });

    // #334: releases.hashicorp.com is a compile-time constant, so (unlike mirror/
    // registry) the only way to exercise its isPrivate refusal is a DNS answer
    // landing on a private address rather than a literal IP in operator input.
    it('HashiCorpPrivateHostRejected', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'HashiCorpPrivateHostRejected.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a hashicorp download resolving to a private address must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('loc_mock_HashiCorpDownloadHostIsPrivate releases.hashicorp.com'),
                'the refusal must use HashiCorpDownloadHostIsPrivate and name the host. errors: ' + issues
            );
        }, tr);
    });

    // #334: the per-hop authorizeHost callback passed to downloadToFile is the
    // actual fix -- a redirect hop landing on a private/metadata address must be
    // refused even though the initial host is a benign compile-time constant.
    it('HashiCorpRedirectPrivateHostRejected', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'HashiCorpRedirectPrivateHostRejected.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a redirect hop landing on a private address must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('HashiCorpDownloadHostIsPrivate') && issues.includes('169.254.169.254'),
                'the refusal must be traceable to HashiCorpDownloadHostIsPrivate for the redirect target. errors: ' + issues
            );
        }, tr);
    });

    // --- 'latest' checkpoint resolution fails closed: neither an unreachable API
    // (#78) nor a malformed response (#106) may silently install a pinned version ---
    expectFailure('HashiCorpLatestCheckpointDownFail', 'loc_mock_PackerVersionNotFound (network down)');
    expectFailure('HashiCorpLatestCheckpointInvalidResponseFail', 'HashiCorp checkpoint API returned invalid response: missing current_version');

    // --- Finding 0 of #342: checkpoint/registry JSON fields were validated only
    // for truthiness, never type -- {"current_version": 12345} passed the old
    // "!data.current_version" guard. These assert the SAME "invalid response"
    // message a genuinely-missing field produces, and that no download/fetch
    // past the guard is ever attempted, distinguishing a fired type guard from
    // the request simply failing later for an unrelated reason. ---
    it('HashiCorpLatestCheckpointTypeConfusionFail', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'HashiCorpLatestCheckpointTypeConfusionFail.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a checkpoint response with a non-string current_version must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('HashiCorp checkpoint API returned invalid response: missing current_version'),
                'a non-string current_version must fail the SAME typed-response guard as a missing one. errors: ' + issues
            );
        }, tr);
    });

    it('RegistryLatestVersionTypeConfusionFail', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryLatestVersionTypeConfusionFail.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a registry versions/latest response with a non-string version must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('Registry API returned invalid response: missing version field'),
                'a non-string version must fail the SAME typed-response guard as a missing one, before any per-version fetch. errors: ' + issues
            );
        }, tr);
    });

    it('RegistryDownloadUrlTypeConfusionFail', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryDownloadUrlTypeConfusionFail.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a registry info response with a non-string download_url must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('Registry API returned invalid response: missing download_url'),
                'a non-string download_url must fail the SAME typed-response guard as a missing one, before any download is attempted. errors: ' + issues
            );
        }, tr);
    });

    // --- GPG fetch-failure classification: only a genuine 404 may downgrade when
    // requireGpgSignature=false; a transient failure stays fatal (#106) ---
    expectFailure('GpgSigTransientErrorFail', 'Failed to fetch .sig: HTTP 503');

    // --- Verification opt-out toggles: must skip-and-install WITH a warning ---
    it('MirrorChecksumOptOutSuccess', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'MirrorChecksumOptOutSuccess.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded');
            assert.ok(
                tr.warningIssues.some((w) => w.includes('WITHOUT any local integrity verification')),
                'must warn that no integrity verification occurred. warnings: ' + tr.warningIssues
            );
        }, tr);
    });

    it('MirrorSumsMissingEntryOptOutWarns', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'MirrorSumsMissingEntryOptOutWarns.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded');
            assert.ok(
                tr.warningIssues.some((w) => w.includes('is not listed in the mirror\'s SHA256SUMS')),
                'must warn that the artifact was not listed. warnings: ' + tr.warningIssues
            );
        }, tr);
    });

    it('RegistryChecksumOptOutWarns', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryChecksumOptOutWarns.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded');
            assert.ok(
                tr.warningIssues.some((w) => w.includes('WITHOUT any local integrity verification')),
                'must warn that no integrity verification occurred. warnings: ' + tr.warningIssues
            );
        }, tr);
    });

    it('HashiCorpGpgOptOutSuccess', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'HashiCorpGpgOptOutSuccess.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded (SHA256 still enforced)');
            assert.ok(tr.errorIssues.length === 0, 'should have no errors. errors: ' + tr.errorIssues);
        }, tr);
    });

    // Class residual (batch-A fold, site 2): verifyGpgSignature returning void meant
    // a permitted skip (the .sig genuinely absent, requireGpgSignature=false) and a
    // real signature verification reached the same success path with no way for the
    // caller to disclose which one happened (#1024/21). Assert the caller now warns
    // with GpgVerificationSkippedChecksumOnly whenever the boolean comes back false,
    // for BOTH sources that call verifyGpgSignature.
    it('HashiCorpGpgOptOutSuccess discloses the weaker (checksum-only) trust level', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'HashiCorpGpgOptOutSuccess.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded (SHA256 still enforced)');
            assert.ok(
                tr.warningIssues.some(w => w.includes('loc_mock_GpgVerificationSkippedChecksumOnly')),
                'a hashicorp install whose GPG signature was permitted to be skipped must disclose that. warnings: ' + tr.warningIssues
            );
        }, tr);
    });

    it('MirrorGpgOptOutDisclosesWarning', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'MirrorGpgOptOutDisclosesWarning.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded (SHA256 still enforced)');
            assert.ok(tr.errorIssues.length === 0, 'should have no errors. errors: ' + tr.errorIssues);
            assert.ok(
                tr.warningIssues.some(w => w.includes('loc_mock_GpgVerificationSkippedChecksumOnly')),
                'a mirror install whose GPG signature was permitted to be skipped must disclose that. warnings: ' + tr.warningIssues
            );
        }, tr);
    });

    // Class residual (batch-A fold, site 1): downloadZipFromRegistry's info fetch
    // previously had no LOCAL re-authorization of registryUrl's own host -- it
    // relied entirely on the caller (getValidatedRegistryUrl) having checked it
    // once, earlier. A DNS answer that differs between validation time and request
    // time (rebinding) was not caught. Assert the hoisted check fires and fetchJson
    // is never reached.
    it('RegistryInfoHostRebindRejected', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryInfoHostRebindRejected.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'a registry info fetch whose host rebinds to the metadata address must be refused');
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('loc_mock_RegistryDownloadHostIsPrivate registry.example.com'),
                'the refusal must use RegistryDownloadHostIsPrivate and name the host. errors: ' + issues
            );
            assert.ok(
                !issues.includes('SENTINEL_MUST_NOT_REACH_FETCHJSON'),
                'fetchJson must never be reached once the rebind is detected. errors: ' + issues
            );
        }, tr);
    });

    // M8 (batch-A iter3 mutation gap): downloadZipFromRegistry's own hoisted
    // assertEgressHostAllowed call on registryUrl's host must be what refuses a
    // PINNED version's install -- not merely rely on getValidatedRegistryUrl having
    // already checked the same host earlier. A mutation that swaps in a hardcoded
    // hostname there would let an unauthorized registryUrl slip through to the info
    // fetch; require the failure to name the REAL host and to have never reached
    // fetchJson.
    it('RegistryUrlHostAuthorizedBeforeMetadataFetch', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryUrlHostAuthorizedBeforeMetadataFetch.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, "registryUrl's own host must be authorized before the metadata fetch for a pinned version");
            const issues = tr.errorIssues.join('\n');
            assert.ok(
                issues.includes('loc_mock_RegistryDownloadHostIsPrivate registry.example.com'),
                'the refusal must use RegistryDownloadHostIsPrivate and name the real registryUrl host. errors: ' + issues
            );
            assert.ok(
                !issues.includes('SENTINEL_MUST_NOT_REACH_FETCHJSON'),
                'fetchJson must never be reached once registryUrl host authorization has failed. errors: ' + issues
            );
        }, tr);
    });

    // --- Registry pre-signed download-URL token masking (#98) ---
    // The registry download_url carries a live storage credential in its query string
    // and tool-lib logs the URL at INFO. Assert every token component is registered as
    // a secret (so the agent masks it) while benign params stay visible.
    it('RegistryDownloadTokenMasked', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryDownloadTokenMasked.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded');
            assert.ok(tr.errorIssues.length === 0, 'should have no errors. errors: ' + tr.errorIssues);
            const maskedTokens = [
                'AWSSIGNATUREtoken1111',   // X-Amz-Signature
                'AWSCREDENTIALtoken2222',  // X-Amz-Credential
                'AWSSECURITYtoken3333',    // X-Amz-Security-Token
                'GOOGSIGNATUREtoken4444',  // X-Goog-Signature
                'GOOGCREDENTIALtoken5555', // X-Goog-Credential
                'AZURESIGtoken6666'        // Azure SAS sig
            ];
            for (const token of maskedTokens) {
                assert.ok(
                    tr.stdout.includes('##vso[task.setsecret]' + token),
                    `expected ##vso[task.setsecret] for token ${token}. stdout: ${tr.stdout}`
                );
            }
            // Benign query parameters must NOT be masked (guards against over-redaction).
            assert.ok(!tr.stdout.includes('##vso[task.setsecret]20260703T000000Z'),
                'benign X-Amz-Date must not be registered as a secret');
            assert.ok(!tr.stdout.includes('##vso[task.setsecret]host'),
                'benign X-Amz-SignedHeaders must not be registered as a secret');
        }, tr);
    });

    // --- Registry download-failure URL/message redaction (#111) ---
    // On a failed download, tool-lib's own exception can embed the full pre-signed
    // URL. redactUrl() plus the exception-message scrub must strip it from the
    // task's final error output before it ever reaches the build log.
    it('RegistryDownloadFailRedacted', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'RegistryDownloadFailRedacted.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.failed, 'task should have failed');
            assert.ok(tr.errorIssues.length > 0, 'should have an error issue');
            const SIG_TOKEN = 'SUPERSECRETSIGNATUREtoken9999';
            const PRESIGNED_URL = `https://storage.example.com/signed/packer_1.12.0_linux_amd64.zip?sig=${SIG_TOKEN}`;
            for (const issue of tr.errorIssues) {
                assert.ok(!issue.includes(SIG_TOKEN), `error issue must not contain the raw sig token: ${issue}`);
                assert.ok(!issue.includes(PRESIGNED_URL), `error issue must not contain the raw pre-signed URL: ${issue}`);
            }
        }, tr);
    });

    // --- Real (unmocked) GPG verification ---
    // M9 mutation-coverage gap: every other GPG-disclosure test only exercises the
    // PERMITTED-SKIP branch (verifyGpgSignature returning false). Nothing asserted
    // the inverse -- that a GENUINELY verified signature does NOT also emit
    // GpgVerificationSkippedChecksumOnly -- so flipping gpg-verifier.ts's real
    // "return true;" to "return false;" changed no test outcome. This runs the
    // real (unmocked) verifier against a valid signature and requires the
    // disclosure warning to be absent.
    it('GpgRealVerifySuccess does not disclose a checksum-only skip for a genuinely verified signature', async () => {
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'GpgRealVerifySuccess.js'));
        await tr.runAsync();
        runValidations(() => {
            assert.ok(tr.succeeded, 'task should have succeeded');
            assert.ok(tr.errorIssues.length === 0, 'should have no errors. errors: ' + tr.errorIssues);
            assert.ok(
                !tr.warningIssues.some(w => w.includes('loc_mock_GpgVerificationSkippedChecksumOnly')),
                'a genuinely GPG-verified install must NOT disclose a checksum-only skip. warnings: ' + tr.warningIssues
            );
        }, tr);
    });
    expectFailure('GpgRealVerifyTamperedFail', 'GPG signature verification failed for SHA256SUMS');
    expectSuccess('GpgMultiSignatureFirstInvalidSuccess');   // #137: valid signature at index > 0 must not be ignored

    it('the embedded HashiCorp public key still parses with the current openpgp version', async () => {
        const key = await openpgp.readKey({ armoredKey: HASHICORP_GPG_PUBLIC_KEY });
        assert.ok(key, 'openpgp.readKey should successfully parse the embedded key');
    });

    // --- Proxy configuration (#140) ---
    function withProxyEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
        const keys = ['AGENT_PROXYURL', 'AGENT_PROXYUSERNAME', 'AGENT_PROXYPASSWORD'] as const;
        const original = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
        for (const k of keys) {
            if (vars[k] === undefined) delete process.env[k];
            else process.env[k] = vars[k];
        }
        return fn().finally(() => {
            for (const k of keys) {
                if (original[k] === undefined) delete process.env[k];
                else process.env[k] = original[k];
            }
        });
    }

    it('buildFetchOptions embeds proxy credentials into the dispatcher URL and masks the password as a secret', async () => {
        await withProxyEnv({
            AGENT_PROXYURL: 'http://proxy.example.com:8080',
            AGENT_PROXYUSERNAME: 'proxyuser',
            AGENT_PROXYPASSWORD: 'super-secret-pw',
        }, async () => {
            const originalFetch = global.fetch;
            const originalWrite = process.stdout.write.bind(process.stdout);
            let stdout = '';
            let capturedDispatcher: unknown;
            global.fetch = (async (_url: string, options?: RequestInit) => {
                capturedDispatcher = (options as { dispatcher?: unknown } | undefined)?.dispatcher;
                return new Response('ok', { status: 200 });
            }) as typeof fetch;
            process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
                stdout += chunk.toString();
                return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
            }) as typeof process.stdout.write;
            try {
                const result = await fetchWithTimeout('https://example.com/start', 1000, async (r) => r.text());
                assert.strictEqual(result, 'ok');
                assert.ok(capturedDispatcher, 'a ProxyAgent dispatcher should have been passed to fetch');
                assert.ok(
                    stdout.includes('##vso[task.setsecret]super-secret-pw'),
                    'the proxy password must be registered as a secret via tasks.setSecret'
                );
            } finally {
                global.fetch = originalFetch;
                process.stdout.write = originalWrite;
            }
        });
    });

    it('buildFetchOptions uses the bare proxy URL (no credential branch) when no username is configured', async () => {
        await withProxyEnv({
            AGENT_PROXYURL: 'http://proxy.example.com:8080',
            AGENT_PROXYUSERNAME: undefined,
            AGENT_PROXYPASSWORD: undefined,
        }, async () => {
            const originalFetch = global.fetch;
            let capturedDispatcher: unknown;
            global.fetch = (async (_url: string, options?: RequestInit) => {
                capturedDispatcher = (options as { dispatcher?: unknown } | undefined)?.dispatcher;
                return new Response('ok', { status: 200 });
            }) as typeof fetch;
            try {
                const result = await fetchWithTimeout('https://example.com/start', 1000, async (r) => r.text());
                assert.strictEqual(result, 'ok');
                assert.ok(capturedDispatcher, 'a ProxyAgent dispatcher should have been passed to fetch even without credentials');
            } finally {
                global.fetch = originalFetch;
            }
        });
    });

    it('fetchWithTimeout aborts a hung request instead of hanging indefinitely', async () => {
        const originalFetch = global.fetch;
        // Simulate a connection that never resolves on its own, but — like real
        // fetch — rejects when its AbortSignal fires.
        global.fetch = ((_url: string, options?: RequestInit) => new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
        })) as typeof fetch;
        try {
            await assert.rejects(
                () => fetchWithTimeout('https://example.com/hangs', 50, async () => 'unreachable'),
                /timed out after 50ms/
            );
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchWithTimeout follows an https-to-https redirect', async () => {
        const originalFetch = global.fetch;
        global.fetch = (async (url: string) => {
            if (url === 'https://example.com/start') {
                return new Response(null, { status: 302, headers: { Location: 'https://example.com/final' } });
            }
            return new Response('ok', { status: 200 });
        }) as typeof fetch;
        try {
            const result = await fetchWithTimeout('https://example.com/start', 1000, async (r) => r.text());
            assert.strictEqual(result, 'ok');
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchWithTimeout rejects a redirect that downgrades to http://', async () => {
        const originalFetch = global.fetch;
        global.fetch = (async () =>
            new Response(null, { status: 302, headers: { Location: 'http://attacker.example.com/payload' } })
        ) as typeof fetch;
        try {
            await assert.rejects(
                () => fetchWithTimeout('https://example.com/start', 1000, async (r) => r.text()),
                /InsecureUrlRejected/
            );
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchWithTimeout refuses an off-host redirect even when it stays https', async () => {
        const originalFetch = global.fetch;
        global.fetch = (async () =>
            new Response(null, { status: 302, headers: { Location: 'https://evil.example.net/payload' } })
        ) as typeof fetch;
        try {
            await assert.rejects(
                () => fetchWithTimeout('https://example.com/start', 1000, async (r) => r.text()),
                /off-host redirect/
            );
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchWithTimeout aborts a redirect loop after the hop limit', async () => {
        const originalFetch = global.fetch;
        // Always redirect to a same-host URL -> exceeds MAX_REDIRECTS.
        global.fetch = (async () =>
            new Response(null, { status: 302, headers: { Location: 'https://example.com/loop' } })
        ) as typeof fetch;
        try {
            await assert.rejects(
                () => fetchWithTimeout('https://example.com/loop', 1000, async (r) => r.text()),
                /Too many redirects/
            );
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchJson parses a 200 body and rejects a 4xx without retrying', async () => {
        const originalFetch = global.fetch;
        let calls = 0;
        global.fetch = (async () => {
            calls++;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch;
        try {
            const body = await fetchJson<{ ok: boolean }>('https://example.com/meta');
            assert.deepStrictEqual(body, { ok: true });
            assert.strictEqual(calls, 1);
        } finally {
            global.fetch = originalFetch;
        }

        calls = 0;
        global.fetch = (async () => { calls++; return new Response('nope', { status: 404 }); }) as typeof fetch;
        try {
            await assert.rejects(() => fetchJson('https://example.com/meta'));
            assert.strictEqual(calls, 1, '4xx must not be retried');
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchText retries a transient 5xx and then succeeds', async () => {
        const originalFetch = global.fetch;
        let calls = 0;
        global.fetch = (async () => {
            calls++;
            return calls === 1
                ? new Response('busy', { status: 503 })
                : new Response('payload', { status: 200 });
        }) as typeof fetch;
        try {
            const text = await fetchText('https://example.com/sums');
            assert.strictEqual(text, 'payload');
            assert.strictEqual(calls, 2, '5xx should trigger exactly one retry here');
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchText retries a network error and then gives up after the attempt limit', async () => {
        const originalFetch = global.fetch;
        let calls = 0;
        global.fetch = (async () => { calls++; throw new TypeError('network down'); }) as typeof fetch;
        try {
            await assert.rejects(() => fetchText('https://example.com/sums'), /network down/);
            assert.strictEqual(calls, 3, 'network errors are retried up to the attempt limit');
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchTextAllow404 returns null on 404 but text on 200', async () => {
        const originalFetch = global.fetch;
        global.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
        try {
            assert.strictEqual(await fetchTextAllow404('https://example.com/SHA256SUMS'), null);
        } finally {
            global.fetch = originalFetch;
        }

        global.fetch = (async () => new Response('sums-body', { status: 200 })) as typeof fetch;
        try {
            assert.strictEqual(await fetchTextAllow404('https://example.com/SHA256SUMS'), 'sums-body');
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fetchBuffer returns the response bytes', async () => {
        const originalFetch = global.fetch;
        global.fetch = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })) as typeof fetch;
        try {
            const buf = await fetchBuffer('https://example.com/file.sig');
            assert.deepStrictEqual(Array.from(buf), [1, 2, 3]);
        } finally {
            global.fetch = originalFetch;
        }
    });

    // --- redactUrl (#111): the sole control preventing a pre-signed registry
    // download credential from reaching the build log on a failed download. ---
    it('redactUrl strips the entire query string from a well-formed URL', () => {
        assert.strictEqual(
            redactUrl('https://storage.example.com/signed/packer.zip?sig=abc123&X-Amz-Signature=def456'),
            'https://storage.example.com/signed/packer.zip?<redacted>'
        );
    });

    it('redactUrl returns the URL unchanged when it has no query string', () => {
        assert.strictEqual(
            redactUrl('https://storage.example.com/signed/packer.zip'),
            'https://storage.example.com/signed/packer.zip'
        );
    });

    it('redactUrl falls back to a plain split on an unparseable URL', () => {
        assert.strictEqual(redactUrl('not-a-valid-url?sig=abc123'), 'not-a-valid-url');
    });
});
