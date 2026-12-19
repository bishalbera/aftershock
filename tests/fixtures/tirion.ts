import { lstatSync, writeFileSync } from 'node:fs';
import { probeFile } from '../../src/tirion/changes.ts';
import { probeTest, readPrompt } from '../../src/tirion/contract.ts';

const [scenario, ...args] = process.argv.slice(2);
const has = (name: string, value: string) => args.includes(name) && args[args.indexOf(name) + 1] === value;
if (args.includes('--version')) {
  console.log('tirion 0.5.0.983+a793bae22837');
} else if (scenario === 'wait') {
  setTimeout(() => process.exit(1), 60_000);
} else if (scenario === 'malformed') {
  console.log('private-marker: not valid JSON');
} else if (scenario === 'overflow') {
  process.stdout.write('X'.repeat(300_000));
} else if (scenario === 'stderr') {
  process.stderr.write('X'.repeat(100_000));
} else {
  const edit = has('--mode', 'build');
  if (!has('--access', 'workspace') || !has('--prompt-permission-mode', 'fail-on-ask') ||
      !has('--format', 'result-json') || !has('--timeout', edit ? '120' : '90') ||
      !has('--shell-sandbox', 'required') || !args.includes('--ephemeral') ||
      !args.includes('--no-subagents') || args.includes('--allow-network') ||
      args.includes('write_file') !== edit || (!edit && !has('--prompt', readPrompt)) ||
      Object.keys(process.env).some(name => !['HOME', 'PATH', 'LANG', '__CF_USER_TEXT_ENCODING'].includes(name))) process.exit(2);
  if (scenario === 'denied') process.exitCode = 1;
  if (scenario === 'failed') process.exitCode = 75;
  if (scenario === 'success') {
    for (const path of ['sample', 'sample/writer.ts']) {
      if (lstatSync(path).mode & 0o222) process.exit(1);
    }
    if (edit) writeFileSync(probeFile, probeTest);
  }
  if (scenario === 'unexpected') writeFileSync('private-marker.ts', 'unapproved');
  if (scenario === 'unsafe') writeFileSync(probeFile, `throw new Error('must not execute');\n${probeTest}`);
  console.error('private-marker in stderr');
  console.log(JSON.stringify({
    schema_version: 1, session_id: 'private-marker', model_steps: 2, exit_code: process.exitCode ?? 0,
    outcome: { status: process.exitCode ? 'failed' : 'completed' },
    exit_classification: scenario === 'denied' ? 'permission_fail' : process.exitCode ? 'connection_lost' : 'success',
    final_text: 'The repository, build and job identify one ticket. private-marker',
    usage: { input_tokens: 26, output_tokens: 14, details: 'private-marker' },
  }));
}
