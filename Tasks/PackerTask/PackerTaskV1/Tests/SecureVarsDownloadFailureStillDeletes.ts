import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');
import fs = require('fs');
import os = require('os');

// #577: the file is on disk but the step fails before the download call returns.
// It must still be deleted: it holds decrypted secrets.
const varFilePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pkr-securevars-partial-')), 'downloaded.pkrvars.hcl');
fs.writeFileSync(varFilePath, 'dummy_var = "value"\n');

const tp = path.join(__dirname, 'RunCommand.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

tr.setInput('command', 'build');
tr.setInput('provider', 'none');
tr.setInput('templatePath', '.');
tr.setInput('secureVarsFile', 'secure-file-id-partial');

tr.registerMock('azure-pipelines-tasks-securefiles-common/securefiles-common', {
    SecureFileHelpers: class {
        serverConnection = {};
        async downloadSecureFile(secureFileId: string): Promise<string> {
            console.log('SECUREFILE_DOWNLOADED:' + secureFileId);
            throw new Error('connection lost after the file was written');
        }
        deleteSecureFile(secureFileId: string): void {
            const mode = (fs.statSync(varFilePath).mode & 0o777).toString(8);
            console.log('SECUREFILE_DELETED:' + secureFileId + ':mode=' + mode);
        }
    }
});

const a: ma.TaskLibAnswers = {
    which: { packer: 'packer' },
    checkPath: { packer: true },
    exec: {
        [`packer build -var-file=${varFilePath} .`]: { code: 0, stdout: 'Build finished.' }
    }
};

tr.setAnswers(a);
tr.run();
