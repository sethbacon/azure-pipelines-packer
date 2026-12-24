import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');
import fs = require('fs');
import os = require('os');
import { packerWrites } from './packer-writes';

// CLASS ROW — setVariable('artifactId') (#101). Printable shell metacharacters are
// as dangerous as control characters: `$(artifactId)` is pasted into a later
// script as text, so this value would add a flag and run a command there.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkr-class-shell-'));
packerWrites(
    path.join(workDir, 'manifest.json'),
    JSON.stringify({
        builds: [{ name: 'last', artifact_id: 'ami-0123 --force; touch /tmp/pwned' }],
    })
);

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
