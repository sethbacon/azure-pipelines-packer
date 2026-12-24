import { ToolRunner } from 'azure-pipelines-task-lib/toolrunner';
import { PackerBaseCommandInitializer } from './packer-commands';

export interface IPackerToolHandler {
    createToolRunner(command?: PackerBaseCommandInitializer): ToolRunner;

    /**
     * Asks the Packer process that is running now, if any, to stop. Returns a
     * promise that settles when it has exited, or undefined when nothing is running.
     */
    interruptRunning(): Promise<void> | undefined;
}

export class PackerToolHandler implements IPackerToolHandler {
    private readonly tasks: typeof import('azure-pipelines-task-lib/task');

    constructor(tasks: typeof import('azure-pipelines-task-lib/task')) {
        this.tasks = tasks;
    }

    private running: { tool: ToolRunner; exited: Promise<void> } | undefined;

    public createToolRunner(command?: PackerBaseCommandInitializer): ToolRunner {
        let toolPath;
        try {
            toolPath = this.tasks.which("packer", true);
        } catch {
            throw new Error(this.tasks.loc("PackerToolNotFound"));
        }

        const toolRunner: ToolRunner = this.tasks.tool(toolPath);
        if (command) {
            // The command name may be a multi-word sub-command (e.g. "plugins install");
            // line() splits on whitespace into discrete argv entries.
            toolRunner.line(command.name);
        }

        this.trackRuns(toolRunner);
        return toolRunner;
    }

    public interruptRunning(): Promise<void> | undefined {
        if (!this.running) return undefined;
        // On Linux and macOS the agent signals only this task's process, so Packer has
        // to be told -- with SIGTERM, not SIGINT. Packer runs as an outer process that
        // ignores SIGINT (it assumes a terminal sent it to both) and an inner one that
        // does the work; only SIGTERM is passed on. Checked with Packer 1.16.0: a lone
        // SIGINT let the build run to completion. On Windows the agent sends Ctrl+C to the whole console group:
        // Packer already has it, and kill() there would terminate it without letting it
        // clean up.
        if (process.platform !== 'win32') {
            this.running.tool.killChildProcess('SIGTERM');
        }
        return this.running.exited;
    }

    /** Hooks execAsync here, where every runner is created, so no call site can be missed. */
    private trackRuns(toolRunner: ToolRunner): void {
        const execAsync = toolRunner.execAsync.bind(toolRunner);
        toolRunner.execAsync = (options) => {
            const result = execAsync(options);
            const settled = () => {
                if (this.running === run) this.running = undefined;
            };
            const run = { tool: toolRunner, exited: result.then(settled, settled) };
            this.running = run;
            return result;
        };
    }
}
