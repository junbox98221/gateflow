// 테스트용 가짜 claude. 받은 인자와 프롬프트를 기록하고, FAKE_CLAUDE_ACTION을 셸로 실행한 뒤
// claude -p --output-format json과 같은 모양의 결과를 낸다. FAKE_CLAUDE_EXIT가 있으면
// FAKE_CLAUDE_EXIT_FROM_CALL번째 호출부터 그 코드로 죽는다.
import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, prompt }) + '\n');

const call = readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').length;
if (process.env.FAKE_CLAUDE_ACTION) execSync(process.env.FAKE_CLAUDE_ACTION, { stdio: 'ignore' });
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
    total_cost_usd: 0.01,
    result: 'fake fix',
    usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 20 },
  }),
);
