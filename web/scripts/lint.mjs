// Runs oxlint, and says what to do when a file is over its length limit: oxlint's own message cannot.
import { spawnSync } from 'node:child_process';
import { FILE_LENGTH_RULE } from '../../scripts/file-length-rule.mjs';

const args = ['--type-aware', '--deny-warnings', '-c', '.oxlintrc.json', 'src'];
const run = spawnSync('oxlint', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, shell: process.platform === 'win32' });
if (run.error) throw run.error;
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);
if (`${run.stdout}${run.stderr}`.includes('max-lines')) console.error(`\n${FILE_LENGTH_RULE}`);
process.exitCode = run.status ?? 1;
