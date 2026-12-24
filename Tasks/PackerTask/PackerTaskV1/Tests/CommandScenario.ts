import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');

/** One command, described by the SCENARIO environment variable that CommandInputsL0.ts sets. */
export interface Scenario {
    inputs: Record<string, string>;
    /** The only command line Packer is expected to be run with. */
    exec?: string;
    code?: number;
    stdout?: string;
    connectionToken?: string;
}

const scenario = JSON.parse(process.env.SCENARIO!) as Scenario;
if (scenario.connectionToken) {
    process.env.ENDPOINT_AUTH_PARAMETER_github_ACCESSTOKEN = scenario.connectionToken;
}

const tr = new tmrm.TaskMockRunner(path.join(__dirname, 'RunCommand.js'));
tr.setInput('provider', 'none');
for (const [name, value] of Object.entries(scenario.inputs)) tr.setInput(name, value);
tr.setAnswers({
    which: { packer: 'packer' },
    checkPath: { packer: true },
    exec: scenario.exec ? { [scenario.exec]: { code: scenario.code ?? 0, stdout: scenario.stdout ?? '' } } : {},
});
// The task clears the token afterwards, so look at the moment Packer is started.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array) => {
    if (String(chunk).startsWith('[command]')) write(`TOKEN_SET:${process.env.PACKER_GITHUB_API_TOKEN !== undefined}\n`);
    return write(chunk);
}) as typeof process.stdout.write;
tr.run();
