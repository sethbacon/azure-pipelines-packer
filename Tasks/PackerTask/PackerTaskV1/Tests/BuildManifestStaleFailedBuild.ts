import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');
import fs = require('fs');
import os = require('os');

// #572: packer does not touch an existing manifest when a build produces nothing, so
// after a failed build the file still names the PREVIOUS run's image. Publishing it
// would hand a cleanup step the last good image to delete.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkr-manifest-stale-'));
const manifest = path.join(workDir, 'manifest.json');
const previous = { name: 'ubuntu', artifact_id: 'ami-previous-good', packer_run_uuid: 'run-1' };
fs.writeFileSync(manifest, JSON.stringify({ builds: [previous], last_run_uuid: 'run-1' }));

const tp = path.join(__dirname, 'RunCommand.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

tr.setInput('command', 'build');
tr.setInput('provider', 'none');
tr.setInput('templatePath', '.');
tr.setInput('workingDirectory', workDir);
tr.setInput('manifestFile', 'manifest.json');

const a: ma.TaskLibAnswers = {
    which: { packer: 'packer' },
    checkPath: { packer: true },
    exec: { 'packer build .': { code: 1, stdout: 'Builds finished but no artifacts were created.' } },
};

tr.setAnswers(a);
tr.run();
