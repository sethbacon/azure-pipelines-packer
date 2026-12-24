import tl = require('azure-pipelines-task-lib/task');
import path = require('path');
import { downloadPacker } from '../src/packer-installer';

// Shared "task under test" entry for the installer mock-runner suites. Each
// scenario file (e.g. HashiCorpSpecificVersionSuccess.ts) sets inputs + mocks
// and then runs this compiled entry via TaskMockRunner.
tl.setResourcePath(path.join(__dirname, '..', 'task.json'));

// No scenario may reach a real resolver: a lookup that fails for want of a network looks
// like the refusal a scenario is waiting for (#583). One that needs an answer mocks 'dns',
// which replaces the module this changes.
process.getBuiltinModule('dns').promises.lookup = (async (host: string) => {
    throw new Error(`UNMOCKED DNS LOOKUP of ${host}: register a 'dns' mock in this scenario`);
}) as never;

async function run() {
    try {
        const version = tl.getInput('packerVersion', true)!;
        await downloadPacker(version);
        tl.setResult(tl.TaskResult.Succeeded, 'Packer installed.');
    } catch (error) {
        tl.setResult(tl.TaskResult.Failed, error instanceof Error ? error.message : String(error));
    }
}

run();
