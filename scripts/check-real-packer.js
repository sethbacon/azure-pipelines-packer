#!/usr/bin/env node
// Checks, with a real Packer, the behaviour that PackerTask depends on. The mocha tests never
// start Packer. They imitate its output, so they cannot notice that a new version changed it.
//
// weekly-security.yml runs this every week with the newest release. This repository's own
// installer task installs it, so the real download, signature check and cache are used too.
// Not covered: what Packer prints about HCP, because that needs an HCP organization.
//
// Usage: node scripts/check-real-packer.js [path of a Packer to use instead of the newest]
// Install and compile both tasks first.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire } = require('module');
const { spawnSync } = require('child_process');

const TASKS = path.resolve(__dirname, '..', 'Tasks');
const TASK_SRC = path.join(TASKS, 'PackerTask', 'PackerTaskV1', 'src');
const INSTALLER = path.join(TASKS, 'PackerInstaller', 'PackerInstallerV1', 'src', 'index.js');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'real-packer-'));
const templates = path.join(temp, 'templates');
let failed = 0;

function report(what, ok, detail) {
    console.log(`${ok ? 'ok    ' : 'FAILED'} ${what}${ok ? '' : `: ${detail}`}`);
    if (!ok) failed++;
}

/** Runs the installer task as an agent would, and returns the variables it set. */
function runInstaller() {
    const env = { ...process.env, INPUT_PACKERVERSION: 'latest', INPUT_DOWNLOADSOURCE: 'hashicorp' };
    for (const name of ['TEMP', 'TOOLS']) {
        env[`AGENT_${name}DIRECTORY`] = path.join(temp, name.toLowerCase());
        fs.mkdirSync(env[`AGENT_${name}DIRECTORY`], { recursive: true });
    }
    const { stdout } = spawnSync(process.execPath, [INSTALLER], { env, encoding: 'utf8', timeout: 300000 });
    if (!/^##vso\[task\.complete result=Succeeded;/m.test(stdout)) throw new Error(`the installer task failed:\n${stdout}`);
    return Object.fromEntries([...stdout.matchAll(/^##vso\[task\.setvariable variable=(\w+);.*?\](.*)$/gm)].map(match => [match[1], match[2].trim()]));
}

const NULL_BUILD = 'source "null" "x" {\n  communicator = "none"\n}\n\nbuild {\n  sources = ["source.null.x"]\n}\n';
const legacy = probe => JSON.stringify({ variables: { probe }, builders: [{ type: 'null', communicator: 'none' }] });
const FILES = {
    'declares.pkr.hcl': `variable "probe" {\n  type    = string\n  default = ""\n}\n\nlocals {\n  used = var.probe\n}\n\n${NULL_BUILD}`,
    'omits.pkr.hcl': NULL_BUILD,
    'reads.json': legacy('{{env `PKR_VAR_probe`}}'),
    'ignores.json': legacy(''),
    'unformatted.pkr.hcl': NULL_BUILD.replace('  communicator', 'communicator'),
    'broken.pkrvars.hcl': 'probe = \n',
};

/** What PackerTask relies on Packer for. `fails` means a non-zero exit code. */
const COMMANDS = [
    { what: 'build accepts -var for a declared variable', args: ['build', '-var', 'probe=x', 'declares.pkr.hcl'] },
    // OCI Workload Identity Federation passes its file this way for exactly this reason.
    { what: 'build refuses -var for an undeclared variable', args: ['build', '-var', 'probe=x', 'omits.pkr.hcl'], fails: true },
    { what: 'validate -syntax-only accepts a valid template', args: ['validate', '-syntax-only', 'declares.pkr.hcl'] },
    { what: 'validate -syntax-only reads the variable files', args: ['validate', '-syntax-only', '-var-file=broken.pkrvars.hcl', 'declares.pkr.hcl'], fails: true },
    { what: 'fmt -check fails for an unformatted file', args: ['fmt', '-check', 'unformatted.pkr.hcl'], fails: true },
    { what: 'fmt -write=false accepts it', args: ['fmt', '-write=false', 'unformatted.pkr.hcl'] },
];

/** Whether PackerTask's own check accepts the template as one that uses the variable `probe`. */
async function taskAccepts(template) {
    process.env.DISTRIBUTEDTASK_TASKS_NODE_SKIPDEBUGLOGSWHENDEBUGMODEOFF = 'true';
    const load = createRequire(path.join(TASK_SRC, 'index.js'));
    const tasks = load('azure-pipelines-task-lib/task');
    const ado = load('@4cloudguru/pipeline-task-ado');
    const { PackerCommandHandlerNone } = load('./none-packer-command-handler');
    const inputs = { workingDirectory: templates, templatePath: template };
    const warnings = [];
    tasks.getInput = name => inputs[name];
    ado.readUrlInput = name => inputs[name];
    tasks.warning = message => warnings.push(message);
    try {
        await new PackerCommandHandlerNone().assertTemplateDeclaresVariable('probe', 'credential');
    } catch (error) {
        return /does not declare|never reads/.test(error.message) ? false : `failed: ${error.message}`;
    }
    return warnings.length === 0 || `warned: ${warnings.join(' ')}`;
}

async function main() {
    let packer = process.argv[2];
    if (!packer) {
        packer = runInstaller().packerLocation;
        const again = runInstaller();
        report('the installer finds its own Packer in the cache', again.packerDownloadedFrom === 'cache' && again.packerLocation === packer, JSON.stringify(again));
    }
    process.env.PATH = path.dirname(path.resolve(packer)) + path.delimiter + process.env.PATH;
    process.env.CHECKPOINT_DISABLE = '1';
    process.env.PACKER_CONFIG_DIR = path.join(temp, 'config');
    fs.mkdirSync(templates);
    for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(templates, name), text);

    const run = args => spawnSync(packer, args, { cwd: templates, encoding: 'utf8', timeout: 60000 });
    console.log(run(['version']).stdout.trim());
    for (const { what, args, fails = false } of COMMANDS) {
        const { status, stdout, stderr } = run(args);
        report(what, typeof status === 'number' && (status !== 0) === fails, `exit code ${status}\n${stdout}${stderr}`);
    }
    const kept = fs.readFileSync(path.join(templates, 'unformatted.pkr.hcl'), 'utf8') === FILES['unformatted.pkr.hcl'];
    report('fmt -write=false changes no file', kept, 'it was rewritten');

    for (const [template, expected] of [['declares.pkr.hcl', true], ['omits.pkr.hcl', false], ['reads.json', true], ['ignores.json', false]]) {
        const result = await taskAccepts(template);
        report(`the task ${expected ? 'accepts' : 'refuses'} ${template} for a credential`, result === expected, String(result));
    }
}

main().catch(error => { report('the check itself', false, error.stack); }).finally(() => {
    fs.rmSync(temp, { recursive: true, force: true });
    process.exitCode = failed ? 1 : 0;
});
