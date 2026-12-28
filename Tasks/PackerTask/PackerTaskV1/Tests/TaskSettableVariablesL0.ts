import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The agent ignores a variable that a task sets but does not list under `restrictions.settableVariables`, and
 * only writes a warning. Other tests cannot see that, because no agent takes part in them.
 */
describe('task.json allows the task to set every output variable it declares', () => {
    for (const task of ['PackerTask/PackerTaskV1', 'PackerInstaller/PackerInstallerV1']) {
        it(task, () => {
            const file = path.join(__dirname, '..', '..', '..', task, 'task.json');
            const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
            const declared = manifest.outputVariables.map((variable: { name: string }) => variable.name);
            assert.ok(declared.length > 0, 'no output variables found: this test would check nothing');
            assert.deepStrictEqual(declared.filter((name: string) => !manifest.restrictions.settableVariables.allowed.includes(name)), []);
        });
    }
});
