import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');

/** One command, described by the SCENARIO environment variable that CommandInputsL0.ts sets. */
export interface Scenario {
    inputs: Record<string, string>;
    /** The only command line Packer is expected to be run with. */
    exec?: string;
    code?: number;
    /** Packer is not installed. */
    noPacker?: boolean;
    stdout?: string;
    connectionToken?: string;
    /** Token that Azure DevOps issues for a service connection. */
    idToken?: string;
    /** Environment the task starts with. */
    env?: Record<string, string>;
    /** Variables to report as Packer sees them (`AT_EXEC`) and as the task leaves them (`AT_EXIT`). */
    show?: string[];
}

const scenario = JSON.parse(process.env.SCENARIO!) as Scenario;
if (scenario.connectionToken) {
    process.env.ENDPOINT_AUTH_PARAMETER_github_ACCESSTOKEN = scenario.connectionToken;
}

Object.assign(process.env, scenario.env);

const tr = new tmrm.TaskMockRunner(path.join(__dirname, 'RunCommand.js'));
tr.setInput('provider', 'none');
for (const [name, value] of Object.entries(scenario.inputs)) tr.setInput(name, value);
tr.setAnswers({
    which: scenario.noPacker ? {} : { packer: 'packer' },
    checkPath: { packer: !scenario.noPacker },
    exec: scenario.exec ? { [scenario.exec]: { code: scenario.code ?? 0, stdout: scenario.stdout ?? '' } } : {},
});
if (scenario.idToken) {
    // Loaded here, because it loads the task library, which must see the inputs set above.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ado = require('@4cloudguru/pipeline-task-ado') as object;
    tr.registerMock('@4cloudguru/pipeline-task-ado', { ...ado, generateIdToken: () => Promise.resolve(scenario.idToken) });
}
// The task clears the token afterwards, so look at the moment Packer is started.
const write = process.stdout.write.bind(process.stdout);
const report = (when: string) => {
    for (const name of scenario.show ?? []) write(`${when}:${name}=${process.env[name]}\n`);
};
process.on('exit', () => report('AT_EXIT'));
process.stdout.write = ((chunk: string | Uint8Array) => {
    if (String(chunk).startsWith('[command]')) {
        write(`TOKEN_SET:${process.env.PACKER_GITHUB_API_TOKEN !== undefined}\n`);
        report('AT_EXEC');
    }
    return write(chunk);
}) as typeof process.stdout.write;
tr.run();
