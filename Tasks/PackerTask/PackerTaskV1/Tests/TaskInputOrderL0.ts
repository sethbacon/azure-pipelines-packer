import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The Marketplace rejects an extension when an input's visibleRule names an input that task.json lists later
 * ("Task definition input 'x' should come before Task definition input 'y' as per dependent inputs order").
 * Packaging does not check this, so without this test it only shows up when a release is published.
 */
describe('task.json lists an input before the inputs whose visibleRule names it', () => {
    type Input = { name: string; groupName?: string; visibleRule?: string };
    type Manifest = { inputs: Input[]; groups?: { name: string; visibleRule?: string }[] };

    const misplaced = (manifest: Manifest): string[] => {
        const seen = new Set<string>();
        const problems: string[] = [];
        for (const input of manifest.inputs) {
            const group = manifest.groups?.find(g => g.name === input.groupName);
            for (const rule of [input.visibleRule, group?.visibleRule]) {
                for (const condition of (rule ?? '').split(/&&|\|\|/).filter(c => c.trim())) {
                    const named = /^\s*(\w+)/.exec(condition)?.[1];
                    if (!named || !seen.has(named)) problems.push(`'${input.name}' depends on '${named}'`);
                }
            }
            seen.add(input.name);
        }
        return problems;
    };

    for (const task of ['PackerTask/PackerTaskV1', 'PackerInstaller/PackerInstallerV1']) {
        it(task, () => {
            const file = path.join(__dirname, '..', '..', '..', task, 'task.json');
            const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
            assert.ok(manifest.inputs.some(i => i.visibleRule), 'no visibleRule found: this test would check nothing');
            assert.deepStrictEqual(misplaced(manifest), []);
        });
    }

    it('reports a rule that names a later input, also through a group', () => {
        assert.deepStrictEqual(misplaced({
            inputs: [{ name: 'a', visibleRule: 'b = 1 || c = 2' }, { name: 'b', groupName: 'g' }, { name: 'c', visibleRule: 'a = 1 && b != 2' }],
            groups: [{ name: 'g', visibleRule: 'c = 1' }]
        }), ["'a' depends on 'b'", "'a' depends on 'c'", "'b' depends on 'c'"]);
    });
});
