import * as assert from 'assert';
import { Writable } from 'stream';
import tasks = require('azure-pipelines-task-lib/task');
import { IExecOptions } from 'azure-pipelines-task-lib/toolrunner';
import { PackerToolHandler } from '../src/packer';

/**
 * What Packer prints must not reach the agent as a logging command (#625). `node` stands
 * in for Packer, so this runs the task library's real output handling.
 */
describe('logging commands in Packer output (#625)', () => {
    const FORGED = '##vso[task.setvariable variable=artifactId;isOutput=true]forged';

    /** Runs `node -e script -- args` through the task's own runner. */
    async function run(script: string, args: string[] = [], options: Partial<IExecOptions> = {}): Promise<{ log: string; listener: string }> {
        let log = '';
        const outStream = new Writable({
            write(chunk: Buffer, _encoding, done) { log += chunk.toString(); done(); },
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only which/tool are used
        const tool = new PackerToolHandler({ which: () => process.execPath, tool: tasks.tool } as any).createToolRunner();
        tool.arg(['-e', script, '--', ...args]);
        let listener = '';
        tool.on('stdout', (data: Buffer) => { listener += data.toString(); });
        await tool.execAsync({ ...options, outStream } as IExecOptions);
        return { log, listener };
    }

    /** The script prints its argument in pieces, so the script text itself holds no marker. */
    const PRINT = "process.stdout.write('==> amazon-ebs.x: ' + process.env.PRINTED + '\\n')";
    const PRINT_ERROR = "process.stderr.write(process.env.PRINTED + '\\n')";

    for (const [stream, script] of [['stdout', PRINT], ['stderr', PRINT_ERROR]] as const) {
        it(`neutralizes a command printed on ${stream}`, async () => {
            const { log } = await run(script, [], { env: { ...process.env, PRINTED: FORGED } });
            assert.ok(log.includes('##_vso[task.setvariable'), `the text must stay readable:\n${log}`);
            assert.ok(!log.includes('##vso['), `the agent would run this:\n${log}`);
        });
    }

    it('neutralizes a command in the echoed command line', async () => {
        const { log } = await run('0', [`commit_message=${FORGED}`]);
        assert.ok(log.includes('##_vso[task.setvariable'), log);
        assert.ok(!log.includes('##vso['), log);
    });

    it('neutralizes a command that arrives in two pieces', async () => {
        const script = "const [a, b] = process.env.PRINTED.split('|'); process.stdout.write(a); setTimeout(() => process.stdout.write(b + '\\n'), 100);";
        const { log } = await run(script, [], { env: { ...process.env, PRINTED: FORGED.replace('##vso', '##v|so') } });
        assert.ok(log.includes('##_vso[task.setvariable'), log);
        assert.ok(!log.includes('##vso['), log);
    });

    it('cannot be switched off by a caller', async () => {
        const { log } = await run(PRINT, [], {
            env: { ...process.env, PRINTED: FORGED },
            externalOutput: { source: 'childProcess', vsoCommandMode: 'disabled' },
        });
        assert.ok(!log.includes('##vso['), log);
    });

    it('still lets a script mask a secret, because blocking that would print it', async () => {
        const command = '##vso[task.setsecret]hunter2';
        const { log } = await run(PRINT, [], { env: { ...process.env, PRINTED: command } });
        assert.ok(log.includes(command), log);
    });

    it('gives the task its own copy of the output unchanged', async () => {
        const { listener } = await run(PRINT, [], { env: { ...process.env, PRINTED: FORGED } });
        assert.ok(listener.includes(FORGED), listener);
    });
});
