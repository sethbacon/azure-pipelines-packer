import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import type { Scenario } from './CommandScenario';
import { replaceFile } from '../src/fix-output';
import { assertPluginSource, assertPluginVersion } from '../src/positional-arguments';

/** #580: what reaches Packer's command line, and what is left behind when a command fails. */

async function run(scenario: Scenario): Promise<ttm.MockTestRunner> {
    process.env.SCENARIO = JSON.stringify(scenario);
    const tr = new ttm.MockTestRunner(path.join(__dirname, 'CommandScenario.js'));
    try {
        await tr.runAsync();
    } finally {
        delete process.env.SCENARIO;
    }
    return tr;
}

const INSTALL = { command: 'plugins', pluginsSubCommand: 'install', pluginSource: 'github.com/hashicorp/azure' };

type Row = Scenario & { what: string; fails?: string; token?: boolean };

const ROWS: Row[] = [
    // --- values that would become options ---
    { what: 'a pluginSource that is an option is refused', inputs: { ...INSTALL, pluginSource: '-path=/tmp/evil' }, fails: 'pluginSource is not a plugin source address' },
    { what: 'a pluginVersion that is an option is refused', inputs: { ...INSTALL, pluginVersion: '-path=/tmp/evil' }, fails: 'is not a version constraint' },
    { what: 'a pluginSource that is an option is refused by remove too', inputs: { ...INSTALL, pluginsSubCommand: 'remove', pluginSource: '-x' }, fails: 'pluginSource is not a plugin source address' },
    { what: 'a templatePath that is an option is refused', inputs: { command: 'validate', templatePath: '-var=a=b' }, fails: "templatePath must not start with '-'" },
    { what: 'a templatePath of ./-name is accepted', inputs: { command: 'inspect', templatePath: './-name.pkr.hcl' }, exec: 'packer inspect ./-name.pkr.hcl' },
    // --- fmt ---
    { what: 'fmtWrite leaves out -check', inputs: { command: 'fmt', fmtWrite: 'true' }, exec: 'packer fmt -diff -write=true .' },
    { what: 'fmtWrite without fmtCheck shows no differences', inputs: { command: 'fmt', fmtWrite: 'true', fmtCheck: 'false' }, exec: 'packer fmt -write=true .' },
    { what: 'fmt without fmtCheck and fmtWrite changes no file', inputs: { command: 'fmt', fmtCheck: 'false' }, exec: 'packer fmt -write=false .' },
    { what: 'exit code 3 from the check says the files are not formatted', inputs: { command: 'fmt' }, exec: 'packer fmt -check -diff .', code: 3, fails: 'Some files are not formatted' },
    { what: 'any other exit code is an ordinary failure', inputs: { command: 'fmt' }, exec: 'packer fmt -check -diff .', code: 1, fails: 'packer fmt failed with exit code 1' },
    // --- options go before the arguments, where Packer stops reading them ---
    { what: 'plugins install puts commandOptions first', inputs: { ...INSTALL, pluginVersion: '2.1.0', commandOptions: '-force' }, exec: 'packer plugins install -force github.com/hashicorp/azure 2.1.0' },
    { what: 'plugins required puts commandOptions first', inputs: { command: 'plugins', pluginsSubCommand: 'required', commandOptions: '-x' }, exec: 'packer plugins required -x .' },
    { what: 'plugins remove has no options, so the plugin stays first', inputs: { ...INSTALL, pluginsSubCommand: 'remove', commandOptions: '2.1.0' }, exec: 'packer plugins remove github.com/hashicorp/azure 2.1.0' },
    // --- parallelBuilds ---
    { what: 'parallelBuilds is passed on', inputs: { command: 'build', parallelBuilds: '12' }, exec: 'packer build -parallel-builds=12 .' },
    ...['1.5', '2x', '0', '-1', '1e3'].map(value => (
        { what: `parallelBuilds ${value} is refused`, inputs: { command: 'build', parallelBuilds: value }, fails: `Invalid parallelBuilds value '${value}'` })),
    // --- a syntax check needs no credentials, but still reads the variables ---
    { what: 'syntaxOnly signs in to neither the provider nor HCP', inputs: { command: 'validate', syntaxOnly: 'true', provider: 'aws', environmentServiceNameHCP: 'hcp', packerVariables: 'a=b' }, exec: 'packer validate -syntax-only -var a=b .' },
    { what: 'validate without syntaxOnly does sign in to the provider', inputs: { command: 'validate', provider: 'aws' }, fails: 'An AWS service connection is required' },
    { what: 'validate without syntaxOnly does sign in to HCP', inputs: { command: 'validate', environmentServiceNameHCP: 'hcp' }, fails: "service connection 'hcp' field 'projectId'" },
    // --- the GitHub token ---
    { what: 'plugins install gets the token', inputs: { ...INSTALL, githubToken: 'gh-token-value' }, exec: 'packer plugins install github.com/hashicorp/azure', token: true },
    { what: 'plugins install gets the token from a connection', inputs: { ...INSTALL, githubServiceConnection: 'github' }, connectionToken: 'gh-token-value', exec: 'packer plugins install github.com/hashicorp/azure', token: true },
    { what: 'init still gets the token', inputs: { command: 'init', githubToken: 'gh-token-value' }, exec: 'packer init .', token: true },
    { what: 'plugins remove downloads nothing and gets no token', inputs: { ...INSTALL, pluginsSubCommand: 'remove', githubToken: 'gh-token-value' }, exec: 'packer plugins remove github.com/hashicorp/azure', token: false },
];

describe('command inputs (#580)', function () {
    this.timeout(30000);

    for (const { what, fails, token, ...scenario } of ROWS) {
        it(what, async () => {
            const tr = await run(scenario);
            const errors = tr.errorIssues.join('\n');
            assert.strictEqual(tr.failed, fails !== undefined, `errors: ${errors}\n${tr.stdout}`);
            if (fails) assert.ok(errors.includes(fails), `expected '${fails}' in: ${errors}`);
            if (token !== undefined) assert.ok(tr.stdout.includes(`TOKEN_SET:${token}`), tr.stdout);
        });
    }

    for (const good of ['github.com/hashicorp/azure', 'GitHub.com/my-org/my_plugin', 'git.example.com/group/sub/type']) {
        it(`accepts pluginSource ${good}`, () => assert.strictEqual(assertPluginSource(good), good));
    }
    for (const bad of ['', 'hashicorp/azure', 'https://github.com/hashicorp/azure', 'github.com/hashicorp/azure -force', 'github.com/-x/azure']) {
        it(`refuses pluginSource '${bad}'`, () => assert.throws(() => assertPluginSource(bad), /not a plugin source address/));
    }
    for (const good of ['2.3.0', 'v1.2.3', '~> 2.0', '=1.0.0', '!= 1.0', '>= 1.0, < 2.0', '1.2.3-beta1', '1.2.3+meta']) {
        it(`accepts pluginVersion ${good}`, () => assert.strictEqual(assertPluginVersion(good), good));
    }
    for (const bad of ['latest', '--force', '1.0 -path=x', 'github.com/a/b', '1.0,']) {
        it(`refuses pluginVersion '${bad}'`, () => assert.throws(() => assertPluginVersion(bad), /not a version constraint/));
    }
});

describe('fixOutputFile (#580)', function () {
    this.timeout(30000);
    const ORIGINAL = '{"original": true}';
    const FIXED = '{"builders": [{"type": "null"}]}';
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkr-fix-'));
        fs.writeFileSync(path.join(dir, 'template.json'), ORIGINAL);
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const fixInPlace = (code: number, stdout: string) => run({
        inputs: { command: 'fix', templatePath: 'template.json', workingDirectory: dir, fixOutputFile: 'template.json' },
        exec: 'packer fix template.json', code, stdout,
    });
    const content = () => fs.readFileSync(path.join(dir, 'template.json'), 'utf8').trim();

    it('keeps the file when Packer prints an error instead of a template', async () => {
        const tr = await fixInPlace(1, 'Error parsing template: unexpected EOF');
        assert.ok(tr.failed);
        assert.strictEqual(content(), ORIGINAL);
        assert.ok(!tr.stdout.includes('variable=fixFilePath'), tr.stdout);
        assert.deepStrictEqual(fs.readdirSync(dir), ['template.json']);
    });

    it('never writes outside the working directory', () => {
        const outside = path.join(dir, 'outside.json');
        const inner = path.join(dir, 'inner');
        fs.mkdirSync(inner);
        assert.throws(() => replaceFile(outside, FIXED, inner), /outside the working directory/);
        assert.ok(!fs.existsSync(outside));
    });

    for (const [code, what] of [[0, 'after success'], [1, 'when only the check after the fix failed']] as const) {
        it(`writes the fixed template ${what}`, async () => {
            const tr = await fixInPlace(code, FIXED);
            assert.strictEqual(tr.failed, code !== 0, tr.stdout);
            assert.strictEqual(content(), FIXED);
            assert.ok(tr.stdout.includes('variable=fixFilePath'), tr.stdout);
            assert.deepStrictEqual(fs.readdirSync(dir), ['template.json']);
        });
    }
});
