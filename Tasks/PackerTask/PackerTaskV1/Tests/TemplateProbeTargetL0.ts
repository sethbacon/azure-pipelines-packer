import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import tasks = require('azure-pipelines-task-lib/task');
import ado = require('@4cloudguru/pipeline-task-ado');
import { BasePackerCommandHandler } from '../src/base-packer-command-handler';
import { PackerCommandHandlerNone } from '../src/none-packer-command-handler';
import { lastArgument } from '../src/template-references';

/* eslint-disable @typescript-eslint/no-explicit-any -- protected members and the shared task-lib module */

// Taken at load time: the credential matrix replaces it on the prototype.
const realProbe = (BasePackerCommandHandler.prototype as any).assertTemplateDeclaresVariable;

/** #578: which template the credential check looks at, and what it makes of legacy JSON. */
describe('credential variable check: target and legacy JSON', () => {
    const t = tasks as any, a = ado as any;
    const original = { getInput: t.getInput, warning: t.warning, readUrlInput: a.readUrlInput };
    let dir: string, warnings: string[], inspected: string[], inputs: Record<string, string>;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-target-'));
        warnings = [];
        inspected = [];
        inputs = { workingDirectory: dir };
        t.getInput = (name: string) => inputs[name];
        a.readUrlInput = (name: string) => inputs[name];
        t.warning = (message: string) => { warnings.push(message); };
    });
    afterEach(() => {
        t.getInput = original.getInput;
        t.warning = original.warning;
        a.readUrlInput = original.readUrlInput;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function handlerPrinting(stdout: string): any {
        const handler = new PackerCommandHandlerNone() as any;
        handler.packerToolHandler = {
            createToolRunner: () => {
                const args: string[] = [];
                return { args, arg: (v: string) => args.push(v), line: () => undefined, execAsync: async () => 0 };
            },
        };
        handler.execWithStdoutCapture = async (tool: { args: string[] }) => {
            inspected.push(tool.args[1]);
            return { code: 0, stdout };
        };
        handler.handleProvider = () => realProbe.call(handler, 'arm_client_jwt', 'credential');
        return handler;
    }

    it('checks the template the custom command names, not templatePath', async () => {
        fs.writeFileSync(path.join(dir, 'real.pkr.hcl'), '');
        Object.assign(inputs, { templatePath: '.', customCommand: 'build', commandOptions: '-force "real.pkr.hcl"' });
        await assert.rejects(() => handlerPrinting('var.other: ""\n').custom(), /real\.pkr\.hcl' does not declare/);
        assert.deepStrictEqual(inspected, ['real.pkr.hcl']);
    });

    it('says so when the custom command names no template it can find', async () => {
        Object.assign(inputs, { templatePath: '.', customCommand: 'build -only=null.a', commandOptions: '' });
        assert.strictEqual(await handlerPrinting('var.other: ""\n').custom(), 0);
        assert.deepStrictEqual(inspected, []);
        assert.strictEqual(warnings.length, 1);
        assert.match(warnings[0], /Could not tell which template/);
    });

    // Real output of `packer inspect` 1.16.0 for a legacy JSON template.
    const JSON_MODE = 'Packer Inspect: JSON mode\nOptional variables and their defaults:\n\n  arm_client_jwt = {{env `PKR_VAR_arm_client_jwt`}}\n\nBuilders:\n\n  null\n';

    it('accepts a legacy JSON template that reads the credential', async () => {
        fs.writeFileSync(path.join(dir, 'legacy.json'), '{"variables":{"arm_client_jwt":"{{env `PKR_VAR_arm_client_jwt`}}"}}');
        inputs.templatePath = 'legacy.json';
        await handlerPrinting(JSON_MODE).handleProvider();
        assert.deepStrictEqual(warnings, []);
    });

    it('refuses a legacy JSON template that never reads the credential', async () => {
        fs.writeFileSync(path.join(dir, 'legacy.json'), '{"variables":{"arm_client_jwt":""}}');
        inputs.templatePath = 'legacy.json';
        await assert.rejects(() => handlerPrinting(JSON_MODE).handleProvider(), /never reads PKR_VAR_arm_client_jwt/);
    });

    it('runs packer inspect silently and without the PKR_VAR_ values it would print', async () => {
        const handler = handlerPrinting('var.arm_client_jwt: ""\nvar.other: var.arm_client_jwt\n');
        const capture = handler.execWithStdoutCapture;
        let options: any;
        handler.execWithStdoutCapture = (tool: any, given: any) => { options = given; return capture(tool, given); };
        const names = ['PKR_VAR_arm_client_secret', 'PKR_VAR_probe_test', 'PROBE_TEST_KEPT'];
        for (const name of names) process.env[name] = 'inherited-from-agent';
        try {
            await handler.handleProvider();
        } finally {
            for (const name of names) delete process.env[name];
        }
        assert.strictEqual(options.silent, true);
        assert.deepStrictEqual(Object.keys(options.env).filter(name => name.startsWith('PKR_VAR_')), []);
        assert.strictEqual(options.env.PROBE_TEST_KEPT, 'inherited-from-agent');
    });

    it('takes the last argument of a command line', () => {
        assert.strictEqual(lastArgument('build -force "my images/a.pkr.hcl"  '), 'my images/a.pkr.hcl');
        assert.strictEqual(lastArgument('build'), 'build');
        assert.strictEqual(lastArgument('   '), undefined);
    });
});
