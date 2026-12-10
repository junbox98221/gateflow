import { describe, expect, it } from 'vitest';
import { renderReport } from '../src/report.ts';

describe('renderReport', () => {
  it('시도별 시간·토큰·결과 표와 결과, 워커가 바꾼 파일을 보여 준다', () => {
    const text = renderReport({
      attempts: [
        { kind: 'gates', round: 1, durationMs: 3200, passed: ['check'], failed: 'test' },
        { kind: 'call', label: '수정 1회차', result: '완료', durationMs: 65_000, inputTokens: 12_345, outputTokens: 678, costUsd: 0.123 },
        { kind: 'gates', round: 2, durationMs: 4000, passed: ['check', 'test'], failed: null },
      ],
      outcome: { kind: 'pass' },
      maxFixes: 3,
      runDir: '/r',
      workerChanges: { files: ['src/a.ts'], diffPaths: ['/r/fix-1.diff'] },
    });
    expect(text).toContain('| 1 | 게이트 1회차 | test 실패 | 3.2s | - |');
    expect(text).toContain('| 2 | 수정 1회차 | 완료 | 1m 5s | 12.3k / 678 ($0.12) |');
    expect(text).toContain('| 3 | 게이트 2회차 | 모두 통과 | 4.0s | - |');
    expect(text).toContain('결과: 모든 게이트 통과 (종료 0)');
    expect(text).toContain('- src/a.ts\ndiff: /r/fix-1.diff');
  });

  it('사람이 필요한 이유를 적는다', () => {
    const base = { attempts: [], maxFixes: 3, runDir: '/r', workerChanges: { files: [], diffPaths: [] } };
    expect(renderReport({ ...base, outcome: { kind: 'human', reason: 'max-fixes' } })).toContain(
      '결과: 사람 필요, 수정 3회 뒤에도 실패 (종료 2)',
    );
    expect(renderReport({ ...base, outcome: { kind: 'human', reason: 'repeated-failure' } })).toContain(
      '같은 실패가 연달아 반복됨 (종료 2)',
    );
    expect(renderReport({ ...base, outcome: { kind: 'error', message: 'claude 실패' } })).toContain(
      '결과: gateflow 오류, claude 실패 (종료 1)',
    );
  });
});
