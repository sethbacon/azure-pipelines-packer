import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');

const tp = path.join(__dirname, 'AwsStaticAuthL0.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

tr.setInput('provider', 'aws');
tr.setInput('environmentAuthSchemeAWS', 'ServiceConnection');
tr.setInput('awsRegion', 'us-east-1');

process.env['ENDPOINT_AUTH_PARAMETER_AWS_USERNAME'] = 'AKIATEST';
process.env['ENDPOINT_AUTH_PARAMETER_AWS_PASSWORD'] = 'secretkey';

// #571: the STS redirect is cleared here too; the all-services endpoint is left for
// agents that point static-key builds at a local AWS emulator.
process.env['AWS_ENDPOINT_URL'] = 'http://localhost:4566';
process.env['AWS_ENDPOINT_URL_STS'] = 'http://sts.example.net';

const a: ma.TaskLibAnswers = {};
tr.setAnswers(a);
tr.run();
