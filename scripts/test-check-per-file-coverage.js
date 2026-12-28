#!/usr/bin/env node
// Self-test for check-per-file-coverage.js: it must fail for a file below a floor, in each
// metric, and for a listed security file that is not measured, and pass otherwise.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { findProblems, FLOORS, SECURITY_FLOORS, SECURITY_FILES } = require('./check-per-file-coverage.js');
const { discoverTaskDirs } = require('./lib/task-dirs.js');

const repoRoot = path.resolve(__dirname, '..');
let failed = false;
function check(name, ok, detail) {
    console.log(`${ok ? 'OK' : 'FAIL'}: ${name}`);
    if (!ok) { failed = true; if (detail !== undefined) console.log(detail); }
}

const TASK = 'Tasks/Foo/FooV1';
const PLAIN = `${TASK}/src/plain.js`;
const SECURE = `${TASK}/src/secure.js`;
const metrics = (values) => Object.fromEntries(Object.entries(values).map(([metric, pct]) => [metric, { pct, covered: pct, total: 100 }]));
const run = (plain, secure) => findProblems(TASK, { [PLAIN]: metrics(plain), ...(secure && { [SECURE]: metrics(secure) }) }, [SECURE]);

check('files exactly at their floors pass', run(FLOORS, SECURITY_FLOORS).length === 0, run(FLOORS, SECURITY_FLOORS));
for (const metric of Object.keys(FLOORS)) {
    const plain = run({ ...FLOORS, [metric]: FLOORS[metric] - 0.01 }, SECURITY_FLOORS);
    check(`a file below the ${metric} floor fails`, plain.length === 1 && plain[0].startsWith(`${PLAIN}: ${metric} `), plain);
    const secure = run(FLOORS, { ...SECURITY_FLOORS, [metric]: SECURITY_FLOORS[metric] - 0.01 });
    check(`a security file below its ${metric} floor fails`, secure.length === 1 && secure[0].startsWith(`${SECURE}: ${metric} `), secure);
    check(`the security floor for ${metric} is the higher one`, SECURITY_FLOORS[metric] > FLOORS[metric]);
}
const missing = run(FLOORS);
check('a listed security file that is not measured fails', missing.length === 1 && missing[0].includes('not measured'), missing);
check('a security file of another task is ignored', findProblems('Tasks/Bar/BarV1', { 'Tasks/Bar/BarV1/src/a.js': metrics(FLOORS) }, [SECURE]).length === 0);
check('an empty summary fails', findProblems(TASK, {}, []).length === 1);

for (const file of SECURITY_FILES) {
    check(`${file} has a source file`, fs.existsSync(path.join(repoRoot, file.replace(/\.js$/, '.ts'))));
}
for (const task of discoverTaskDirs(repoRoot)) {
    const read = (name) => JSON.parse(fs.readFileSync(path.join(repoRoot, task, name), 'utf8'));
    check(`${task} runs the check after its coverage run`, read('package.json').scripts['posttest:coverage'] === 'node ../../../scripts/check-per-file-coverage.js');
    check(`${task} writes the summary the check reads`, read('.nycrc.json').reporter.includes('json-summary'));
}

// The command itself: its exit code is what CI sees.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'per-file-coverage-selftest-'));
try {
    const command = (summary) => {
        fs.mkdirSync(path.join(scratch, 'coverage'), { recursive: true });
        fs.writeFileSync(path.join(scratch, 'coverage', 'coverage-summary.json'), JSON.stringify(summary));
        return spawnSync(process.execPath, [path.join(__dirname, 'check-per-file-coverage.js')], { cwd: scratch, encoding: 'utf8' }).status;
    };
    const total = metrics(FLOORS);
    check('the command passes with exit code 0', command({ total, '/x/a.js': metrics(FLOORS) }) === 0);
    check('the command fails with a non-zero exit code', command({ total, '/x/a.js': metrics({ ...FLOORS, lines: 0 }) }) === 1);
    fs.rmSync(path.join(scratch, 'coverage'), { recursive: true });
    check('a missing summary fails', spawnSync(process.execPath, [path.join(__dirname, 'check-per-file-coverage.js')], { cwd: scratch }).status !== 0);
} finally {
    fs.rmSync(scratch, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
