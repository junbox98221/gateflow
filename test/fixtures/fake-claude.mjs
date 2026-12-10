// 테스트용 가짜 claude. 받은 인자와 프롬프트를 기록하고, 할 일을 셸로 실행한 뒤
// claude -p --output-format json과 같은 모양의 결과를 낸다.
// - FAKE_CLAUDE_RESPONSES가 있으면 그 JSON 배열에서 호출 순서(1부터)에 맞는 항목
//   { action?, structured?, cost? }을 쓴다.
// - 없으면 FAKE_CLAUDE_ACTION을 실행한다. FAKE_CLAUDE_EXIT가 있으면
//   FAKE_CLAUDE_EXIT_FROM_CALL번째 호출부터 그 코드로 죽는다.
import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, prompt }) + '\n');
const call = readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').length;

let response = { action: process.env.FAKE_CLAUDE_ACTION };
if (process.env.FAKE_CLAUDE_RESPONSES) {
  response = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_RESPONSES, 'utf8'))[call - 1];
  if (!response) {
    process.stderr.write(`fake claude: no response for call ${call}\n`);
    process.exit(9);
  }
}
if (response.action) execSync(response.action, { stdio: 'ignore' });
if (process.env.FAKE_CLAUDE_EXIT && call >= Number(process.env.FAKE_CLAUDE_EXIT_FROM_CALL ?? 1)) {
  process.stderr.write('fake claude crashed\n');
  process.exit(Number(process.env.FAKE_CLAUDE_EXIT));
}

const flag = args.includes('--resume') ? '--resume' : '--session-id';
process.stdout.write(
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: args[args.indexOf(flag) + 1],
    duration_ms: 1500,
    total_cost_usd: response.cost ?? 0.01,
    result: 'fake result',
    ...(response.structured === undefined ? {} : { structured_output: response.structured }),
    usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 20 },
  }),
);
