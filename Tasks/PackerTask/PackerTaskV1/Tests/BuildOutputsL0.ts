import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import tasks = require('azure-pipelines-task-lib/task');
import { captureManifestState, setBuildOutputs } from '../src/output-variables';

describe('build output variables from a manifest (#572)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- stub the shared task-lib module
    const t = tasks as any;
    const original = { getInput: t.getInput, setVariable: t.setVariable };
    let dir: string;
    let set: Record<string, string>;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-'));
        set = {};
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

    it('sets nothing from a manifest that this build did not write', () => {
        write({ builds: [{ artifact_id: 'ami-old' }] });
        setBuildOutputs(dir, captureManifestState(dir));
        assert.deepStrictEqual(set, {});
    });
});
