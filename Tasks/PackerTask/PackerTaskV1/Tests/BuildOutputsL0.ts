import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import tasks = require('azure-pipelines-task-lib/task');
import { captureManifestState, setBuildOutputs } from '../src/output-variables';

describe('build output variables from a manifest (#572)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- stub the shared task-lib module
    const t = tasks as any;
    const original = { getInput: t.getInput, setVariable: t.setVariable, warning: t.warning };
    let dir: string;
    let set: Record<string, string>;
    let warnings: string[];

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-'));
        set = {};
        warnings = [];
        t.warning = (message: string) => { warnings.push(message); };
        t.getInput = (name: string) => (name === 'manifestFile' ? 'manifest.json' : undefined);
        t.setVariable = (name: string, value: string) => { set[name] = value; };
    });
    afterEach(() => {
        Object.assign(t, original);
        fs.rmSync(dir, { recursive: true });
    });

    const write = (manifest: object) => fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));

    it('takes the last build of the run that wrote the manifest, not the last one in the file', () => {
        const before = captureManifestState(dir);
        write({
            last_run_uuid: 'new',
            builds: [{ packer_run_uuid: 'new', artifact_id: 'ami-1' }, { packer_run_uuid: 'new', artifact_id: 'ami-2' }, { packer_run_uuid: 'old', artifact_id: 'ami-old' }],
        });
        setBuildOutputs(dir, before);
        assert.deepStrictEqual(set, { artifactId: 'ami-2', manifestFilePath: path.join(dir, 'manifest.json') });
    });

    type Build = { name?: unknown; artifact_id?: unknown };
    const PER_BUILD: { what: string; builds: Build[]; ids: Record<string, string>; warns?: string[] }[] = [
        { what: 'one build: also under its name, without a warning', builds: [{ name: 'ubuntu', artifact_id: 'ami-1' }], ids: { artifactId: 'ami-1', artifactId_ubuntu: 'ami-1' } },
        {
            what: 'several builds: each under its name, and a warning about artifactId', builds: [{ name: 'win-2025', artifact_id: 'ami-2' }, { name: 'ubuntu', artifact_id: 1 }],
            ids: { artifactId: '1', 'artifactId_win-2025': 'ami-2', artifactId_ubuntu: '1' }, warns: ['recorded 2 builds'],
        },
        {
            what: 'an id or a name that is not allowed', builds: [{ name: 'a', artifact_id: 'x; rm' }, { name: 'b c', artifact_id: 'ami-2' }, { name: 'd' }, { name: 'e]\n##vso[x]', artifact_id: 'ami-4' }, { name: 'ok', artifact_id: 'ami-5' }],
            ids: { artifactId: 'ami-5', artifactId_ok: 'ami-5' }, warns: ['recorded 5 builds', 'No artifactId_<build name> for: "a", "b c", "d", "e]\\n##vso[x]".'],
        },
        {
            what: 'the same name twice with different ids, also if only the case differs', builds: [{ name: 'a', artifact_id: 'ami-1' }, { name: 'A', artifact_id: 'ami-2' }, { name: 'b', artifact_id: 'ami-3' }],
            ids: { artifactId: 'ami-3', artifactId_b: 'ami-3' }, warns: ['recorded 2 builds', 'for: "a".'],
        },
        { what: 'the same name twice with the same id', builds: [{ name: 'a', artifact_id: 'ami-1' }, { name: 'a', artifact_id: 'ami-1' }], ids: { artifactId: 'ami-1', artifactId_a: 'ami-1' } },
    ];
    for (const { what, builds, ids, warns = [] } of PER_BUILD) {
        it(`an id per build (${what})`, () => {
            const before = captureManifestState(dir);
            write({ builds });
            setBuildOutputs(dir, before);
            const { manifestFilePath, ...others } = set;
            assert.deepStrictEqual(others, ids);
            assert.strictEqual(warnings.length, warns.length, warnings.join('\n'));
            warns.forEach((part, i) => assert.ok(warnings[i].includes(part), warnings[i]));
            assert.ok(manifestFilePath);
        });
    }

    it('the agent accepts a variable per build', () => {
        const { allowed } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'task.json'), 'utf8')).restrictions.settableVariables;
        assert.ok(allowed.includes('artifactId_*'));
    });

    it('sets nothing from a manifest that this build did not write', () => {
        write({ builds: [{ artifact_id: 'ami-old' }] });
        setBuildOutputs(dir, captureManifestState(dir));
        assert.deepStrictEqual(set, {});
    });
});
