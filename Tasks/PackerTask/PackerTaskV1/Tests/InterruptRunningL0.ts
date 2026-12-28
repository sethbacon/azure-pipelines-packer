import * as assert from 'assert';
import tasks = require('azure-pipelines-task-lib/task');
import { PackerToolHandler } from '../src/packer';

/**
 * PackerToolHandler against a real child process (#574). `node` stands in for Packer:
 * it ignores SIGINT, as the outer Packer process does, and on SIGTERM takes a moment
 * to "clean up" and exits 0.
 */
describe('interrupting a running Packer process', () => {
    const CHILD = "process.on('SIGINT', () => {}); process.on('SIGTERM', () => setTimeout(() => { console.log('CLEANED-UP'); process.exit(0); }, 100));" +
        "setTimeout(() => process.exit(9), 8000); console.log('READY');";

    function handlerRunningNode(): PackerToolHandler {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only which/tool are used
        return new PackerToolHandler({ which: () => process.execPath, tool: tasks.tool, loc: tasks.loc } as any);
    }

    it('has nothing to wait for when no process is running', () => {
        assert.strictEqual(handlerRunningNode().interruptRunning(), undefined);
    });

    for (const [platform, signals] of [['linux', ['SIGTERM']], ['win32', []]] as const) {
        it(`on ${platform} ${signals.length ? 'signals the running process' : 'only waits, because the agent has already told it to stop'}`, async () => {
            const sent: string[] = [];
            let exit!: (code: number) => void;
            const tool = { execAsync: () => new Promise<number>(resolve => { exit = resolve; }), killChildProcess: (signal: string) => { sent.push(signal); } };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only which/tool are used
            const handler = new PackerToolHandler({ which: () => 'packer', tool: () => tool } as any);
            const result = handler.createToolRunner().execAsync();
            const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
            Object.defineProperty(process, 'platform', { ...original, value: platform });
            let exited: Promise<void> | undefined;
            try {
                exited = handler.interruptRunning();
            } finally {
                Object.defineProperty(process, 'platform', original);
            }
            assert.ok(exited, 'a running process must be reported');
            assert.deepStrictEqual(sent, signals);
            exit(0);
            await exited;
            assert.strictEqual(await result, 0);
        });
    }

    it('says so when Packer is not installed', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only which/loc are used
        const handler = new PackerToolHandler({ which: () => { throw new Error('not found'); }, loc: (key: string) => key } as any);
        assert.throws(() => handler.createToolRunner(), /PackerToolNotFound/);
    });

    it('sends a signal Packer acts on, and settles only after the process has cleaned up and exited', async () => {
        if (process.platform === 'win32') return; // the agent signals the console group there; see interruptRunning
        const handler = handlerRunningNode();
        const tool = handler.createToolRunner();
        tool.arg(['-e', CHILD]);
        let output = '';
        const ready = new Promise<void>(resolve => {
            tool.on('stdout', (data: Buffer) => {
                output += data.toString();
                if (output.includes('READY')) resolve();
            });
        });
        const result = tool.execAsync({ silent: true });
        await ready;

        const exited = handler.interruptRunning();
        assert.ok(exited, 'a running process must be reported');
        await exited;

        assert.ok(output.includes('CLEANED-UP'), 'the process must have been given time to finish');
        assert.strictEqual(await result, 0);
        assert.strictEqual(handler.interruptRunning(), undefined, 'a finished process is no longer tracked');
    });
});
