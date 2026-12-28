import * as assert from 'assert';
import * as path from 'path';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import type { Scenario } from './CommandScenario';

/** #584: the HCP Packer version that a build pushed metadata to, as output variables. */

const FINGERPRINT = '01MAX8JFXXZF7DZK7V15YMSSKX';
const VERSION = '01MAX8JH2N0QD974Q2E8TE0TQR';
const TRACKING = `Tracking build on HCP Packer with fingerprint "${FINGERPRINT}"`;
const published = (bucket: string, version = VERSION) =>
    `--> docker.ubuntu: Published metadata to HCP Packer registry packer/${bucket}/versions/${version}`;
const LOG = [
    TRACKING,
    'docker.ubuntu: output will be in this color.',
    '==> docker.ubuntu: Publishing build details for docker.ubuntu to the HCP Packer registry',
    '==> Builds finished. The artifacts of successful builds are:',
    '--> docker.ubuntu: Imported Docker image: sha256:0a1b',
    published('ado-live-test'),
];

const ALL = { hcpPackerFingerprint: FINGERPRINT, hcpPackerBucketName: 'ado-live-test', hcpPackerVersionId: VERSION };

async function run(stdout: string[], more: Partial<Scenario> = {}): Promise<ttm.MockTestRunner> {
    process.env.SCENARIO = JSON.stringify({ inputs: { command: 'build' }, exec: 'packer build .', stdout: stdout.join('\n'), ...more });
    const tr = new ttm.MockTestRunner(path.join(__dirname, 'CommandScenario.js'));
    try {
        await tr.runAsync();
    } finally {
        delete process.env.SCENARIO;
    }
    return tr;
}

/** The variables the task set, and no others. */
function assertVariables(tr: ttm.MockTestRunner, expected: Record<string, string>): void {
    const set = [...tr.stdout.matchAll(/^##vso\[task\.setvariable variable=(hcpPacker\w+);isOutput=true;issecret=false;\](.*)$/gm)];
    assert.deepStrictEqual(Object.fromEntries(set.map(([, name, value]) => [name, value.trim()])), expected, tr.stdout);
}

describe('HCP Packer output variables (#584)', function () {
    this.timeout(30000);

    it('build publishes the fingerprint, the bucket and the version', async () => {
        const tr = await run(LOG);
        assert.ok(tr.succeeded, tr.stdout);
        assertVariables(tr, ALL);
    });

    it('a failed build still publishes the fingerprint, and still fails', async () => {
        const tr = await run([TRACKING, "==> docker.ubuntu: Script exited with non-zero exit status: 1"], { code: 1 });
        assert.ok(tr.failed, tr.stdout);
        assertVariables(tr, { hcpPackerFingerprint: FINGERPRINT });
    });

    it('a build where one source failed publishes all three', async () => {
        const tr = await run([...LOG, '==> Some builds didn\'t complete successfully and had errors:'], { code: 1 });
        assert.ok(tr.failed, tr.stdout);
        assertVariables(tr, ALL);
    });

    it('a template without a registry sets nothing and warns about nothing', async () => {
        const tr = await run(LOG.slice(1, 5));
        assert.ok(tr.succeeded, tr.stdout);
        assertVariables(tr, {});
        assert.deepStrictEqual(tr.warningIssues, []);
    });

    it('HCP_PACKER_BUILD_FINGERPRINT reaches Packer through environmentVariables', async () => {
        const name = 'HCP_PACKER_BUILD_FINGERPRINT';
        const tr = await run(LOG, { inputs: { command: 'build', environmentVariables: `${name}=ado-42` }, show: [name] });
        assert.ok(tr.succeeded, tr.stdout);
        assert.ok(tr.stdout.includes(`AT_EXEC:${name}=ado-42\n`), tr.stdout);
        assert.deepStrictEqual(tr.warningIssues, []);
    });

    it('text that a provisioner prints is not taken for the result', async () => {
        const spoofed = [
            '    docker.ubuntu: Tracking build on HCP Packer with fingerprint "spoofed"',
            `    docker.ubuntu: ${published('spoofed')}`,
            `==> docker.ubuntu: ${published('spoofed')}`,
        ];
        assertVariables(await run(spoofed), {});
        assertVariables(await run([...spoofed, ...LOG]), ALL);
    });

    it('values that are not plain identifiers are left out, with a warning', async () => {
        const tr = await run(['Tracking build on HCP Packer with fingerprint "$(rm -rf .)"', published('ado-live-test', 'v;1')]);
        assert.ok(tr.succeeded, tr.stdout);
        assertVariables(tr, { hcpPackerBucketName: 'ado-live-test' });
        assert.strictEqual(tr.warningIssues.length, 2, tr.stdout);
        assert.ok(tr.warningIssues[0].includes('Skipping the hcpPackerFingerprint output variable'), tr.stdout);
        assert.ok(tr.warningIssues[1].includes('Skipping the hcpPackerVersionId output variable'), tr.stdout);
    });

    describe('reading the log', () => {
        // Loaded here because the module needs the task library, which the scenarios mock.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { HcpBuildOutput } = require('../src/hcp-build-output') as typeof import('../src/hcp-build-output');

        /** What publish() writes, given the pieces. */
        function read(pieces: (string | Buffer)[]): string {
            const output = new HcpBuildOutput();
            const written: string[] = [];
            const write = process.stdout.write;
            for (const piece of pieces) output.write(piece);
            process.stdout.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
            try {
                output.publish();
            } finally {
                process.stdout.write = write;
            }
            return written.join('');
        }
        const hasAll = (written: string) => Object.values(ALL).every(value => written.includes(value));

        it('finds lines that arrive in pieces, one byte at a time', () => {
            const log = Buffer.from(['    docker.ubuntu: é 漢', ...LOG].join('\n'));
            assert.ok(hasAll(read([...log].map(byte => Buffer.from([byte])))));
        });

        it('finds lines that end the way Windows ends them', () => {
            assert.ok(hasAll(read([LOG.join('\r\n') + '\r\n'])));
        });

        it('does not keep an endless line in memory, and reads on after it', () => {
            const output = new HcpBuildOutput();
            for (let i = 0; i < 100; i++) output.write('x'.repeat(10_000));
            assert.ok((output as unknown as { unfinishedLine: string }).unfinishedLine.length <= 4096);
            assert.ok(hasAll(read(['x'.repeat(1_000_000), '\n', LOG.join('\n')])));
        });
    });
});
