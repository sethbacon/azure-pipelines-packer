import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');
import fs = require('fs');
import os = require('os');
import { packerWrites } from './packer-writes';

// #572: packer appends to an existing manifest. Only entries stamped with the newest
// run's id belong to this build; the older entry is placed last here so that "take the
// last entry" alone would publish the wrong image.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkr-manifest-stale-'));
const manifest = path.join(workDir, 'manifest.json');
const previous = { name: 'ubuntu', artifact_id: 'ami-previous-good', packer_run_uuid: 'run-1' };
fs.writeFileSync(manifest, JSON.stringify({ builds: [previous], last_run_uuid: 'run-1' }));
packerWrites(manifest, JSON.stringify({
    builds: [{ name: 'ubuntu', artifact_id: 'ami-this-run', packer_run_uuid: 'run-2' }, previous],
    last_run_uuid: 'run-2',
}));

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
    exec: { 'packer build .': { code: 0, stdout: 'Build finished.' } },
};

tr.setAnswers(a);
tr.run();
