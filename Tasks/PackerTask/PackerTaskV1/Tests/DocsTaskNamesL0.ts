import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Every `<Something>Packer<Something>@<major>` named in the user-facing docs must
 * be a task this extension ships, at that major version (#582). The guides told
 * operators to use `PackerTask@1` and `PipelinePackerTask@1`, neither of which
 * exists, so a pasted example failed before running anything.
 */
const repoRoot = path.join(__dirname, '..', '..', '..', '..');

const shipped = new Set(
    ['Tasks/PackerTask/PackerTaskV1', 'Tasks/PackerInstaller/PackerInstallerV1'].map((dir) => {
        const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, dir, 'task.json'), 'utf8')) as
            { name: string; version: { Major: number | string } };
        return `${manifest.name}@${manifest.version.Major}`;
    }),
);

const docs = [
    ...fs.readdirSync(repoRoot).filter((f) => f.endsWith('.md') && f !== 'CHANGELOG.md'),
    ...fs.readdirSync(path.join(repoRoot, 'docs')).filter((f) => f.endsWith('.md')).map((f) => path.join('docs', f)),
];

function taskReferences(text: string): string[] {
    return text.match(/\b\w*Packer\w*@\d+\b/g) ?? [];
}

describe('documented task names', function () {
    it('recognises the names that were wrong', function () {
        assert.deepStrictEqual(
            taskReferences('- task: PackerTask@1\n(`PipelinePackerTask@1`)').filter((r) => !shipped.has(r)),
            ['PackerTask@1', 'PipelinePackerTask@1'],
        );
    });

    it('finds task references in the guides', function () {
        for (const doc of ['SECURITY.md', path.join('docs', 'wif-setup.md'), path.join('docs', 'yaml-examples.md')]) {
            assert.ok(taskReferences(fs.readFileSync(path.join(repoRoot, doc), 'utf8')).length > 0, `${doc} names no task`);
        }
    });

    for (const doc of docs) {
        it(`${doc} names only tasks this extension ships`, function () {
            const wrong = taskReferences(fs.readFileSync(path.join(repoRoot, doc), 'utf8')).filter((r) => !shipped.has(r));
            assert.deepStrictEqual(wrong, [], `shipped tasks are ${[...shipped].join(', ')}`);
        });
    }
});
