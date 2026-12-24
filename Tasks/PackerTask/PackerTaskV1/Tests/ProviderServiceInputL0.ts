import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ParentCommandHandler } from '../src/parent-handler';

/** #584: every provider of the task reads the service connection input that task.json declares for it. */
describe('provider service connection inputs (#584)', () => {
    type Input = { name: string; type: string; options?: Record<string, string>; visibleRule?: string };
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'task.json'), 'utf8')) as { inputs: Input[] };
    const providers = Object.keys(manifest.inputs.find(i => i.name === 'provider')!.options!);
    const serviceInput = (provider: string) =>
        (new ParentCommandHandler() as unknown as { createHandler(name: string): { serviceInputName?: string } }).createHandler(provider).serviceInputName;

    for (const provider of providers) {
        it(provider, () => {
            const name = serviceInput(provider);
            if (provider === 'none') return assert.strictEqual(name, undefined);
            const input = manifest.inputs.find(i => i.name === name);
            assert.ok(input, `task.json declares no input '${name}'`);
            assert.match(input.type, /^connectedService:/);
            assert.match(input.visibleRule ?? '', new RegExp(`provider\\s*=\\s*${provider}\\b`));
        });
    }
});
