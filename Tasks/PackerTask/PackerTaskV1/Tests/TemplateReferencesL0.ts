import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { templateRefersToVariable } from '../src/template-references';

describe('templateRefersToVariable (#332)', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packer-refs-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const DECLARED = 'variable "arm_client_jwt" {\n  default = ""\n}\n';
    const ROWS: Array<[what: string, file: string, content: string, expected: boolean]> = [
        ['wired into a source block', 'a.pkr.hcl', DECLARED + 'client_jwt = var.arm_client_jwt\n', true],
        ['inside a string template', 'a.pkr.hcl', DECLARED + 'client_jwt = "${var.arm_client_jwt}"\n', true],
        ['in a JSON template', 'a.pkr.json', '{"source":{"azure-arm":{"x":{"client_jwt":"${var.arm_client_jwt}"}}}}', true],
        ['after a string containing a comment marker', 'a.pkr.hcl', 'u = "https://x" + var.arm_client_jwt\n', true],
        ['a user variable of a legacy JSON template', 'a.pkr.json', '{"builders":[{"x":"{{user `arm_client_jwt`}}"}]}', true],
        ['another user variable of a legacy JSON template', 'a.pkr.json', '{"builders":[{"x":"{{user `arm_client_jwt_path`}}"}]}', false],
        ['declared only', 'a.pkr.hcl', DECLARED, false],
        ['commented out with #', 'a.pkr.hcl', DECLARED + '# client_jwt = var.arm_client_jwt\n', false],
        ['commented out with //', 'a.pkr.hcl', DECLARED + '// client_jwt = var.arm_client_jwt\n', false],
        ['inside a block comment', 'a.pkr.hcl', DECLARED + '/* client_jwt =\n var.arm_client_jwt */\n', false],
        ['a longer variable name', 'a.pkr.hcl', DECLARED + 'x = var.arm_client_jwt_path\n', false],
        ['in a file Packer does not load', 'notes.txt', 'var.arm_client_jwt', false],
    ];
    for (const [what, file, content, expected] of ROWS) {
        it(`${expected}: ${what}`, () => {
            fs.writeFileSync(path.join(dir, file), content);
            assert.strictEqual(templateRefersToVariable('.', dir, 'arm_client_jwt'), expected);
        });
    }

    it('reads only the named file when the template is a file', () => {
        fs.writeFileSync(path.join(dir, 'a.pkr.hcl'), DECLARED);
        fs.writeFileSync(path.join(dir, 'b.pkr.hcl'), 'x = var.arm_client_jwt\n');
        assert.strictEqual(templateRefersToVariable('a.pkr.hcl', dir, 'arm_client_jwt'), false);
        assert.strictEqual(templateRefersToVariable('.', dir, 'arm_client_jwt'), true);
    });

    it('is undefined, not false, when the template cannot be read', () => {
        assert.strictEqual(templateRefersToVariable('missing', dir, 'arm_client_jwt'), undefined);
    });
});
