// 테스트용 가짜 gh. 받은 인자를 FAKE_GH_LOG에 기록한다.
// - issue view N: FAKE_GH_ISSUE의 이슈 번호가 N이면 그 JSON을, 아니면 `${FAKE_GH_ISSUE}.N` 파일을 낸다. 없으면 실패한다.
// - pr list: 열린 PR이 없다고 답한다. 앞서 pr create를 했으면 그 PR을 낸다.
// - pr create: --body-file의 내용을 함께 기록하고 PR 주소를 낸다. FAKE_GH_FAIL_CREATE 파일이 있으면
//   그 파일을 지우고 한 번 실패한다.
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';

const args = process.argv.slice(2);
const log = process.env.FAKE_GH_LOG;
const option = (name) => args[args.indexOf(name) + 1];
const created = () =>
  existsSync(log) && readFileSync(log, 'utf8').trim().split('\n').some((line) => JSON.parse(line).args[1] === 'create');

const [group, command] = args;
if (group === 'issue' && command === 'view') {
  appendFileSync(log, JSON.stringify({ args }) + '\n');
  const main = readFileSync(process.env.FAKE_GH_ISSUE, 'utf8');
  const other = `${process.env.FAKE_GH_ISSUE}.${args[2]}`;
  if (String(JSON.parse(main).number) === args[2]) process.stdout.write(main);
  else if (existsSync(other)) process.stdout.write(readFileSync(other, 'utf8'));
  else {
    process.stderr.write(`fake gh: issue ${args[2]} not found\n`);
    process.exit(1);
  }
} else if (group === 'pr' && command === 'list') {
  const prs = created() ? [{ url: 'https://github.com/o/r/pull/7' }] : [];
  appendFileSync(log, JSON.stringify({ args }) + '\n');
  process.stdout.write(JSON.stringify(prs));
} else if (group === 'pr' && command === 'create' && process.env.FAKE_GH_FAIL_CREATE && existsSync(process.env.FAKE_GH_FAIL_CREATE)) {
  unlinkSync(process.env.FAKE_GH_FAIL_CREATE);
  process.stderr.write('fake gh: create failed\n');
  process.exit(1);
} else if (group === 'pr' && command === 'create') {
  appendFileSync(log, JSON.stringify({ args, body: readFileSync(option('--body-file'), 'utf8') }) + '\n');
  process.stdout.write('https://github.com/o/r/pull/7\n');
} else {
  process.stderr.write(`fake gh: unknown command ${args.join(' ')}\n`);
  process.exit(9);
}
