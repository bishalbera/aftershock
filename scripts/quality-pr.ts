import { checkPrQuality } from '../src/quality/pr.ts';

const args = process.argv.slice(2);
const [number, sha] = args;
const validShape = args.length === 2 && /^[1-9][0-9]*$/.test(number) && !/\s/.test(number);
const report = await checkPrQuality(validShape ? Number(number) : NaN, validShape ? sha : '');
console.log(JSON.stringify(report, null, 2));
if (report.verdict !== 'PR_PASS') process.exitCode = 1;
