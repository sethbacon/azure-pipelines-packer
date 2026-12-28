import { isSafeArtifactId } from '../src/output-variables';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import tasks = require('azure-pipelines-task-lib/task');
import ado = require('@4cloudguru/pipeline-task-ado');
import { PackerCommandHandlerNone } from '../src/none-packer-command-handler';
// Dependency-free pure module (no imports of its own), so importing the sibling
// PackerInstallerV1 package's copy directly is safe and keeps its row
// BEHAVIOURAL rather than source-level.
import { redactUrlUserInfo } from '@4cloudguru/pipeline-task-core';

/**
 * CLASS TEST — "a value that originates in template-, tool- or remote-service-
 * controlled output crosses a trust boundary (a pipeline output variable, a file
 * path, a parsed file) without content validation or containment, or is DROPPED
 * before it can cross because the producing exec rejected." (#101, #202, #203,
 * #110.)
 *
 * The rows below are the ENUMERATED SINKS produced by the re-runnable signature
 * `signatures/batch-E-output-boundary-signature.cjs` (S1 output variables, S2
 * path writes, S3 exec-dropped crossings, S4 unbounded parses) -- not one test
 * per reported call site. A per-site test that passes while its sibling sink is
 * broken is exactly what let #101 and #110 be closed and then reconfirmed.
 *
 * Every row is mutation-provable: inverting that row's own guard predicate turns
 * that row RED and leaves the others green. The two EXEMPT rows assert the
 * STRUCTURAL property the exemption rests on, so the row fails if the structure
 * that makes the sink safe is ever removed.
 */

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const INSTALLER_SRC = path.join(REPO_ROOT, 'Tasks', 'PackerInstaller', 'PackerInstallerV1', 'src');

/** True for a value the ADO agent would parse as more than one log line. */
function isSingleLine(value: string): boolean {
    return !/[\r\n\u0000-\u001F\u007F]/.test(value);
}

async function runScenario(file: string): Promise<ttm.MockTestRunner> {
    const tr = new ttm.MockTestRunner(path.join(__dirname, `${file}.js`));
    await tr.runAsync();
    return tr;
}

function handlerSource(): string {
    return fs.readFileSync(path.join(__dirname, '..', 'src', 'base-packer-command-handler.ts'), 'utf8');
}

/**
 * The output-variable boundary moved out of the handler (#113). These structural
 * rows must follow it: they are the Windows substitute for a behavioural test
 * that cannot run there, so scanning the file the code NO LONGER lives in would
 * silently assert nothing while still passing.
 */
function outputVariablesSource(): string {
    return fs.readFileSync(path.join(__dirname, '..', 'src', 'output-variables.ts'), 'utf8');
}

function report(tr: ttm.MockTestRunner, message: string): string {
    return `${message}\n--- STDOUT ---\n${tr.stdout}\n--- STDERR ---\n${tr.stderr}`;
}

describe('artifactId grammar (#101)', () => {
    const accepted = [
        'ami-0123456789',
        'us-east-1:ami-0a1,us-west-2:ami-0b2',
        '/subscriptions/0000/resourcegroups/my_rg/providers/microsoft.compute/images/web-1.2.3',
        'https://account.blob.core.windows.net/system/microsoft.compute/images/a.vhd',
        'ocid1.image.oc1.phx.aaaabbbb',
        'registry.example.com/team/app@sha256:0a1b2c',
        '12345678',
        'a'.repeat(1024),
    ];
    const refused = [
        '', '-force', '--ids=x', 'ami-1 -force', 'ami-1;id', 'ami-1|id', 'ami-1&id', 'ami-1`id`', 'ami-1$(id)', 'ami-1(id)',
        'ami-1"', "ami-1'", 'ami-1>x', 'ami-1%PATH%', 'ami-1\nx', 'ami-1\n', 'ami-1\r', 'ami-1\0', '~/x', '@x', 'im\u00e1gen', 'a'.repeat(1025),
    ];
    for (const id of accepted) it(`accepts ${JSON.stringify(id.slice(0, 60))}`, () => assert.strictEqual(isSafeArtifactId(id), true));
    for (const id of refused) it(`refuses ${JSON.stringify(id.slice(0, 60))} (${id.length})`, () => assert.strictEqual(isSafeArtifactId(id), false));

    it('a shell payload in the manifest is not published, and the warning says why', async () => {
        const tr = await runScenario('ClassArtifactIdShellMetacharacters');
        assert.ok(tr.succeeded, report(tr, 'the build itself should still succeed'));
        assert.ok(tr.stdout.includes('variable=manifestFilePath'), report(tr, 'manifestFilePath is unaffected'));
        assert.ok(!tr.stdout.includes('variable=artifactId'), report(tr, 'artifactId must not carry shell metacharacters'));
        assert.ok(tr.warningIssues.some((w) => /failed output-variable validation.*letters, digits/.test(w)), report(tr, 'the warning must name the accepted characters'));
    });
});

describe('S2: a link that appears at the output path while Packer runs (#110, #339)', () => {
    const t = tasks as any, a = ado as any; // eslint-disable-line @typescript-eslint/no-explicit-any -- shared modules
    const original = { getInput: t.getInput, getBoolInput: t.getBoolInput, readUrlInput: a.readUrlInput, getBoolInputDefaultTrue: a.getBoolInputDefaultTrue };
    let root: string, workspace: string, outside: string, inputs: Record<string, string>, runs: number;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'late-link-'));
        [workspace, outside] = ['workspace', 'outside'].map(name => path.join(root, name));
        for (const dir of [workspace, outside]) fs.mkdirSync(dir);
        inputs = { workingDirectory: workspace, templatePath: 'template.json' };
        runs = 0;
        t.getInput = (name: string) => inputs[name];
        t.getBoolInput = () => false;
        a.readUrlInput = (name: string) => inputs[name];
        a.getBoolInputDefaultTrue = () => true;
    });
    afterEach(() => {
        Object.assign(t, { getInput: original.getInput, getBoolInput: original.getBoolInput });
        Object.assign(a, { readUrlInput: original.readUrlInput, getBoolInputDefaultTrue: original.getBoolInputDefaultTrue });
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** A folder link, because Windows allows those without a special right. */
    const link = (name: string) => fs.symlinkSync(outside, path.join(workspace, name), 'junction');

    /** A handler whose Packer does `during` and prints a template. */
    function handler(during: () => void): PackerCommandHandlerNone {
        const result = new PackerCommandHandlerNone();
        let print: (data: string) => void = () => undefined;
        const tool = {
            arg: () => tool, line: () => tool,
            on: (_: string, listener: (data: string) => void) => { print = listener; },
            execAsync: async () => { runs++; during(); print('{"builders": []}'); return 0; },
        };
        (result as any).packerToolHandler = { createToolRunner: () => tool }; // eslint-disable-line @typescript-eslint/no-explicit-any -- a stand-in for Packer
        return result;
    }

    it('fix refuses to write', async () => {
        inputs.fixOutputFile = 'out/fixed.json';
        await assert.rejects(handler(() => link('out')).fix(), /after packer fix ran\. Refusing to write/);
        assert.deepStrictEqual([runs, fs.readdirSync(outside)], [1, []]);
    });

    it('hcl2_upgrade fails', async () => {
        inputs.hclOutputFile = 'out/template.pkr.hcl';
        await assert.rejects(handler(() => link('out')).hcl2Upgrade(), /hclOutputFile 'out\/template\.pkr\.hcl' resolves outside .* after packer hcl2_upgrade ran/);
        assert.strictEqual(runs, 1);
    });

    it('hcl2_upgrade without hclOutputFile fails when the default output file becomes a link, and does not start when it is one', async () => {
        const plant = () => link('template.json.pkr.hcl');
        await assert.rejects(handler(plant).hcl2Upgrade(), /'template\.json\.pkr\.hcl' resolves outside .* after packer hcl2_upgrade ran/);
        await assert.rejects(handler(() => undefined).hcl2Upgrade(), /'template\.json\.pkr\.hcl' resolves outside the working directory/);
        assert.strictEqual(runs, 1);
    });

    it('hcl2_upgrade still writes beside a template that is outside the working directory', async () => {
        inputs.templatePath = '../outside/template.json';
        assert.strictEqual(await handler(() => fs.writeFileSync(path.join(outside, 'template.json.pkr.hcl'), '')).hcl2Upgrade(), 0);
    });
});

describe('Output-boundary defect class (S1 output variables / S2 path writes / S3 dropped crossings / S4 unbounded parse)', function () {

    // --- S1: pipeline output variables ------------------------------------

    it('S1 setVariable(artifactId) — a template-controlled manifest value carrying CR/LF and a ##vso[ payload never reaches the variable', async () => {
        const tr = await runScenario('ClassArtifactIdVsoInjection');
        assert.ok(tr.succeeded, report(tr, 'the build itself should still succeed'));
        assert.ok(!tr.stdout.includes('variable=artifactId'), report(tr, 'artifactId must NOT be exported from a control-char-bearing artifact_id'));
        assert.ok(!tr.stdout.includes('variable=pwnedByTemplate'), report(tr, 'the smuggled logging command must never be executed by the agent'));
        assert.ok(
            tr.warningIssues.some((w) => w.includes('failed output-variable validation')),
            report(tr, 'the rejection must be visible as a warning')
        );
    });

    it('S1 setVariable(manifestFilePath) — a control-char-bearing resolved path is rejected, not exported', async function () {
        if (process.platform === 'win32') {
            // NTFS cannot hold '\n' in a directory name, so the behavioural form of
            // this row is POSIX-only; assert the wiring structurally instead of
            // pending the row.
            assert.ok(
                /const safeManifestPath = sanitizeOutputVariableValue\(resolved\);[\s\S]{0,200}?tasks\.setVariable\('manifestFilePath', safeManifestPath/.test(outputVariablesSource()),
                'manifestFilePath must be exported only through the output-variable guard'
            );
            return;
        }
        const tr = await runScenario('ClassManifestPathNewlineRejected');
        assert.ok(tr.succeeded, report(tr, 'the build itself should still succeed'));
        assert.ok(!tr.stdout.includes('variable=manifestFilePath'), report(tr, 'manifestFilePath must be skipped when the resolved path is not printable-ASCII'));
        assert.ok(
            tr.warningIssues.some((w) => w.includes('failed output-variable validation')),
            report(tr, 'the rejection must be visible as a warning')
        );
    });

    it('S1 setVariable(fixFilePath) — a control-char-bearing resolved path is rejected, not exported', async function () {
        if (process.platform === 'win32') {
            assert.ok(
                /const safeFixFilePath = sanitizeOutputVariableValue\(resolved\);[\s\S]{0,200}?tasks\.setVariable\('fixFilePath', safeFixFilePath/.test(handlerSource()),
                'fixFilePath must be exported only through the output-variable guard'
            );
            return;
        }
        const tr = await runScenario('ClassFixPathNewlineRejected');
        assert.ok(!tr.stdout.includes('variable=fixFilePath'), report(tr, 'fixFilePath must be skipped when the resolved path is not printable-ASCII'));
        assert.ok(
            tr.warningIssues.some((w) => w.includes('failed output-variable validation')),
            report(tr, 'the rejection must be visible as a warning')
        );
    });

    it('S1 setVariable(packerDownloadedFrom) — the operator-URL redaction strips C0 controls, so no newline survives into the variable', () => {
        // `new URL()` validation upstream does NOT catch this: the WHATWG parser
        // silently strips CR/LF while parsing, so the raw input string the
        // installer keeps passing around still carries the newline.
        const poisoned = 'https://user:pw@registry.example.com/base\n##vso[task.setvariable variable=pwned]1';
        assert.ok(new URL(poisoned).href.length > 0, 'precondition: new URL() accepts the poisoned input');
        const redacted = redactUrlUserInfo(poisoned);
        assert.ok(isSingleLine(redacted), `redactUrlUserInfo must neutralize control characters; got ${JSON.stringify(redacted)}`);
        assert.ok(!redacted.includes('user:pw@'), 'userinfo must still be stripped');
        // The variable value the installer builds from it is therefore single-line.
        assert.ok(isSingleLine(`registry:${redacted}`));
    });

    it('S1 setVariable(packerLocation) — EXEMPT: the exported path is <tools dir>/<literal tool>/<cleanVersion-validated semver>', () => {
        const src = fs.readFileSync(path.join(INSTALLER_SRC, 'packer-installer.ts'), 'utf8');
        // The remote-resolved version (checkpoint API / registry API) is put
        // through tools.cleanVersion(), which returns null for anything semver
        // rejects -- and the installer throws on null -- so no remote value can
        // put a control character into the cache path.
        assert.ok(/tools\.cleanVersion\(resolvedVersion\)/.test(src), 'the remote-resolved version must pass through tools.cleanVersion()');
        assert.ok(/if \(!version\) \{[\s\S]{0,200}?throw new Error/.test(src), 'an unparseable version must fail closed, not flow into the cache path');
        // The executable basename is a literal matched by tasks.match, not a name
        // taken from the downloaded archive.
        assert.ok(/packerToolName \+ getExecutableExtension\(\)/.test(src), 'the executable basename must be a literal, not archive-supplied');
    });

    // --- S3: crossings dropped by a rejecting exec ------------------------

    it('S3 build() — manifest-derived outputs are published even when packer build exits non-zero (task still fails)', async () => {
        const tr = await runScenario('ClassBuildFailureStillPublishes');
        assert.ok(tr.failed, report(tr, 'a non-zero packer build must still fail the task'));
        assert.ok(tr.stdout.includes('variable=artifactId'), report(tr, '#202: artifactId from the partially-written manifest must still be published'));
        assert.ok(tr.stdout.includes('variable=manifestFilePath'), report(tr, '#202: manifestFilePath must still be published'));
        assert.ok(tr.stdout.includes('ami-partial-0001'), report(tr, 'the surviving builder\'s artifact id must be the exported value'));
    });

    it('S3 fix() — the captured fixed template is written and fixFilePath exported even when packer fix exits non-zero (task still fails)', async () => {
        const tr = await runScenario('ClassFixFailureStillWrites');
        assert.ok(tr.failed, report(tr, 'a non-zero packer fix must still fail the task'));
        // The file's content after each kind of failure is asserted in CommandInputsL0.
        assert.ok(tr.stdout.includes('variable=fixFilePath'), report(tr, '#203: fixFilePath must still be published'));
        assert.ok(tr.stdout.includes('fixed.json'), report(tr, '#203: the write target must be the resolved fixOutputFile'));
    });

    // --- S2: path write sinks ---------------------------------------------

    it('S2 fixOutputFile — a path escaping the working directory is refused', async () => {
        const tr = await runScenario('FixOutputTraversalReject');
        assert.ok(tr.failed, report(tr, 'a traversing fixOutputFile must fail the task'));
        assert.ok(
            tr.errorIssues.some((e) => e.includes('resolves outside the working directory')),
            report(tr, 'the containment check must be the reason for the failure')
        );
    });

    it('S2 -output-file (hcl2_upgrade) — a path escaping the working directory is refused', async () => {
        const tr = await runScenario('Hcl2UpgradeTraversalReject');
        assert.ok(tr.failed, report(tr, 'a traversing hclOutputFile must fail the task'));
        assert.ok(
            tr.errorIssues.some((e) => e.includes('resolves outside the working directory')),
            report(tr, 'the containment check must be the reason for the failure')
        );
    });

    it('S2 -var-file (variableFiles) — a path escaping the working directory is refused (#339)', async () => {
        const tr = await runScenario('VariableFilesTraversalReject');
        assert.ok(tr.failed, report(tr, 'a traversing variableFiles entry must fail the task'));
        assert.ok(
            tr.errorIssues.some((e) => e.includes('resolves outside the working directory')),
            report(tr, 'the containment check must be the reason for the failure')
        );
    });

    it('S2 -var-file (variableFiles) — an entry that only stays inside workingDirectory lexically, via a symlink, is refused (#339)', async () => {
        const tr = await runScenario('VariableFilesSymlinkReject');
        assert.ok(tr.failed, report(tr, 'a symlink-escaping variableFiles entry must fail the task'));
        assert.ok(
            tr.errorIssues.some((e) => e.includes('resolves outside the working directory')),
            report(tr, 'the containment check must be the reason for the failure')
        );
    });

    it('S2 manifest read — a manifest resolving outside the working directory publishes nothing', async () => {
        const tr = await runScenario('BuildManifestTraversalSkipped');
        assert.ok(tr.succeeded, report(tr, 'the build itself should still succeed'));
        assert.ok(!tr.stdout.includes('variable=artifactId'), report(tr, 'no output variable may come from an out-of-bounds manifest'));
        assert.ok(
            tr.warningIssues.some((w) => w.includes('resolves outside the working directory')),
            report(tr, 'the containment check must be the reason nothing was published')
        );
    });

    // --- S4: unbounded parse of tool-written content ----------------------

    it('S4 manifest JSON.parse — a manifest over the size cap is not buffered or parsed', async () => {
        const tr = await runScenario('ClassManifestTooLarge');
        assert.ok(tr.succeeded, report(tr, 'the build itself should still succeed'));
        assert.ok(!tr.stdout.includes('variable=artifactId'), report(tr, 'nothing may be published from an over-cap manifest'));
        assert.ok(
            tr.warningIssues.some((w) => w.includes('above the') && w.includes('cap')),
            report(tr, 'the size cap must be the reason nothing was published')
        );
    });
});
