import { describe, expect, it } from 'vitest';
import { GateflowError, parseConfig } from '../src/config.ts';
import { buildPrompt, parseWorkerOutput, workerArgs } from '../src/worker.ts';

const config = parseConfig({
  gates: [
    { name: 'check', run: 'pnpm check' },
    { name: 'test', run: 'pnpm test' },
  ],
});

describe('workerArgs', () => {
  it('dontAsk와 허용 목록으로 잠그고 권한 우회 플래그는 쓰지 않는다', () => {
    const args = workerArgs(config, { id: 's1', resume: false });
    expect(args).toEqual(expect.arrayContaining(['-p', '--permission-mode', 'dontAsk', '--model', 'sonnet', '--effort', 'medium']));
    const joined = args.join(' ');
    expect(joined).not.toMatch(/dangerously|bypassPermissions/);
    const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--setting-sources'));
    expect(allowed).toEqual([
      'Read',
      'Edit',
      'Write',
      'Glob',
      'Grep',
      'Bash(git diff:*)',
      'Bash(git status:*)',
      'Bash(pnpm check:*)',
      'Bash(pnpm test:*)',
    ]);
  });

  it('첫 수정은 세션을 만들고 이후 수정은 같은 세션을 이어 쓴다', () => {
    expect(workerArgs(config, { id: 's1', resume: false }).slice(-2)).toEqual(['--session-id', 's1']);
    expect(workerArgs(config, { id: 's1', resume: true }).slice(-2)).toEqual(['--resume', 's1']);
  });
});

describe('buildPrompt', () => {
  const output = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
  const prompt = buildPrompt({
    gate: config.gates[1]!,
    exitCode: 1,
    output,
    logPath: '/repo/.git/gateflow/runs/x/round-1-test.log',
    changedFiles: ['src/a.ts'],
    gates: config.gates,
    retry: false,
  });

  it('실패한 게이트, 마지막 80줄, 로그 경로, 바뀐 파일, 게이트 순서를 담는다', () => {
    expect(prompt).toContain('실패한 게이트: test (`pnpm test`), 종료 코드 1');
    expect(prompt).toContain('line 21\n');
    expect(prompt).not.toContain('line 20\n');
    expect(prompt).toContain('line 100');
    expect(prompt).toContain('/repo/.git/gateflow/runs/x/round-1-test.log');
    expect(prompt).toContain('- src/a.ts');
    expect(prompt).toContain('1. check: `pnpm check`\n2. test: `pnpm test`');
  });

  it('출력에 백틱 펜스가 있으면 더 긴 펜스로 감싼다', () => {
    const fenced = buildPrompt({
      gate: config.gates[0]!,
      exitCode: 1,
      output: '```\ncode\n```',
      logPath: 'x',
      changedFiles: [],
      gates: config.gates,
      retry: true,
    });
    expect(fenced).toContain('````text\n```\ncode\n```\n````');
    expect(fenced).toContain('다시 실패했다');
  });
});

describe('parseWorkerOutput', () => {
  it('세션, 시간, 토큰(캐시 포함), 비용을 읽는다', () => {
    const result = parseWorkerOutput(
      JSON.stringify({
        type: 'result',
        is_error: false,
        session_id: 's1',
        duration_ms: 1200,
        total_cost_usd: 0.05,
        result: 'fixed',
        usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 },
      }),
    );
    expect(result).toEqual({
      sessionId: 's1',
      durationMs: 1200,
      inputTokens: 1110,
      outputTokens: 50,
      costUsd: 0.05,
      summary: 'fixed',
    });
  });

  it('오류 결과와 JSON이 아닌 출력은 GateflowError', () => {
    expect(() => parseWorkerOutput(JSON.stringify({ session_id: 's', is_error: true, subtype: 'error_during_execution' }))).toThrow(
      GateflowError,
    );
    expect(() => parseWorkerOutput('not json')).toThrow(GateflowError);
  });
});
