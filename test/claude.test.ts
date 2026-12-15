import { describe, expect, it } from 'vitest';
import { editorArgs, fenced as fence, parseClaudeOutput, readerArgs } from '../src/claude.ts';
import { GateflowError, parseConfig } from '../src/config.ts';
import { buildPrompt } from '../src/worker.ts';

const config = parseConfig({
  gates: [
    { name: 'check', run: 'pnpm check' },
    { name: 'test', run: 'pnpm test' },
  ],
});

describe('editorArgs', () => {
  it('Bash 전체를 열고 금지 목록으로 막으며, 권한 우회 플래그는 쓰지 않는다', () => {
    expect(editorArgs(config.worker, { id: 's1', resume: false })).toEqual([
      '-p',
      '--output-format',
      'json',
      '--model',
      'sonnet',
      '--effort',
      'medium',
      '--permission-mode',
      'dontAsk',
      '--tools',
      'Read,Edit,Write,Glob,Grep,Bash',
      '--allowedTools',
      'Read',
      'Edit',
      'Write',
      'Glob',
      'Grep',
      'Bash',
      '--disallowedTools',
      'Bash(git commit:*)',
      'Bash(git push:*)',
      'Bash(git add:*)',
      'Bash(git reset:*)',
      'Bash(git restore:*)',
      'Bash(git checkout:*)',
      'Bash(git stash:*)',
      'Bash(git switch:*)',
      'Bash(git rebase:*)',
      'Bash(git merge:*)',
      'Bash(gh:*)',
      'Bash(npm install:*)',
      'Bash(npm add:*)',
      'Bash(pnpm install:*)',
      'Bash(pnpm add:*)',
      'Bash(yarn install:*)',
      'Bash(yarn add:*)',
      'Bash(curl:*)',
      'Bash(wget:*)',
      'Bash(rm -r:*)',
      'Bash(rm -rf:*)',
      '--setting-sources',
      'project',
      '--strict-mcp-config',
      '--session-id',
      's1',
    ]);
  });

  it('첫 호출은 세션을 만들고 이후 호출은 같은 세션을 이어 쓴다', () => {
    expect(editorArgs(config.worker, { id: 's1', resume: false }).slice(-2)).toEqual(['--session-id', 's1']);
    expect(editorArgs(config.worker, { id: 's1', resume: true }).slice(-2)).toEqual(['--resume', 's1']);
  });

  it('스키마를 주면 --json-schema로 넘긴다', () => {
    const args = editorArgs(config.implementer, { id: 's1', resume: false }, { type: 'object' });
    expect(args.slice(args.indexOf('--json-schema'), args.indexOf('--json-schema') + 2)).toEqual([
      '--json-schema',
      '{"type":"object"}',
    ]);
    expect(args).toEqual(expect.arrayContaining(['--model', 'opus']));
  });
});

describe('readerArgs', () => {
  it('읽기 도구와 git diff·log·show만 허용한다', () => {
    const args = readerArgs(config.reviewer, { id: 'r1', resume: false }, { type: 'object' });
    const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--json-schema'));
    expect(allowed).toEqual(['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)']);
    expect(args).not.toContain('Edit');
    expect(args).not.toContain('--disallowedTools');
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

  it('고친 뒤 실패한 게이트를 직접 돌려 확인하게 하고, 막힌 명령을 알려 준다', () => {
    expect(prompt).toContain('실패한 게이트 명령(`pnpm test`)을 직접 실행해 통과하는지 확인한다');
    expect(prompt).toContain('git commit, git push');
    expect(prompt).toContain('는 막혀 있다');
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

  it('백틱 묶음이 아주 많은 텍스트도 감싼다', () => {
    const text = '`a'.repeat(500_000) + '````';
    expect(fence(text).startsWith('`````text\n')).toBe(true);
  });
});

describe('parseClaudeOutput', () => {
  it('세션, 시간, 토큰(캐시 포함), 비용, 구조화 결과를 읽는다', () => {
    const result = parseClaudeOutput(
      JSON.stringify({
        type: 'result',
        is_error: false,
        session_id: 's1',
        duration_ms: 1200,
        total_cost_usd: 0.05,
        result: 'fixed',
        structured_output: { verdict: 'approve', issues: [] },
        usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 },
      }),
    );
    expect(result).toEqual({
      sessionId: 's1',
      durationMs: 1200,
      inputTokens: 1110,
      outputTokens: 50,
      sessionCostUsd: 0.05,
      summary: 'fixed',
      structured: { verdict: 'approve', issues: [] },
    });
  });

  it('구조화 결과가 없으면 null', () => {
    expect(parseClaudeOutput(JSON.stringify({ session_id: 's1' })).structured).toBeNull();
  });

  it('오류 결과와 JSON이 아닌 출력은 GateflowError', () => {
    expect(() => parseClaudeOutput(JSON.stringify({ session_id: 's', is_error: true, subtype: 'error_during_execution' }))).toThrow(
      GateflowError,
    );
    expect(() => parseClaudeOutput('not json')).toThrow(GateflowError);
  });
});
