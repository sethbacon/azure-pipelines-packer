import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import mtr = require('azure-pipelines-task-lib/mock-toolrunner');
import path = require('path');

// #189: every other scenario in this suite runs Tests/RunInstaller.js — a
// re-implementation of the task entry point that calls downloadPacker() and
// stops there. The REAL entry point (src/index.ts, the file task.json's
// Node24 handler points the ADO agent at) was loaded by no test and
// excluded from the coverage metric, so its PATH-prepend decision and its
// post-install `packer version` verification shipped unverified.
//
// This scenario points the mock runner at ../src/index.js itself. `PATH` is set
// to a value that does NOT start with the install directory, so the prepend
// branch is taken; `packer version` is answered so verifyPacker() completes.
const tp = path.join(__dirname, '..', 'src', 'index.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

const installDir = path.join(path.sep + 'opt', 'hostedtoolcache', 'packer', '1.12.0', 'x64');
const packerPath = path.join(installDir, 'packer');

tr.setInput('packerVersion', '1.12.0');
tr.setInput('downloadSource', 'hashicorp');

// Download strategy selection/verification is covered exhaustively by the other
// scenarios via RunInstaller; this one is about the entry point's own wiring.
tr.registerMock('./packer-installer', {
    downloadPacker: async (_version: string) => packerPath
});

// The prepend is asserted from Tests/L0.ts against this marker rather than
// after tr.run() below: run() returns before the task's own async run()
// promise settles, so an in-file assertion would always read the pre-call value.
tr.registerMock('azure-pipelines-tool-lib/tool', {
    prependPath: (toolPath: string) => {
        console.log(`EntryPoint test: prependPath(${toolPath})`);
    }
});

// The mock Packer ignores its environment, so show what it was given.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- not part of the library's types
const mockTool = (mtr as any).ToolRunner.prototype;
const exec = mockTool.exec;
mockTool.exec = function (options: { env?: NodeJS.ProcessEnv }) {
    const kept = Object.entries(process.env).every(([name, value]) => options.env?.[name] === value);
    console.log(`EntryPoint test: CHECKPOINT_DISABLE=${options.env?.CHECKPOINT_DISABLE} rest kept=${kept}`);
    return exec.call(this, options);
};

process.env['PATH'] = path.join(path.sep + 'usr', 'bin');

const a: ma.TaskLibAnswers = {
    which: { packer: packerPath },
    checkPath: { [packerPath]: true },
    exec: {
        [`${packerPath} version`]: { code: 0, stdout: 'Packer v1.12.0\n##vso[task.prependpath]/planted' }
    }
};

tr.setAnswers(a);
tr.run();
