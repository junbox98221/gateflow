import type { Decision, HumanReason } from './loop.ts';

export type Attempt =
  | { kind: 'gates'; round: number; durationMs: number; passed: string[]; failed: string | null }
  | { kind: 'fix'; index: number; durationMs: number; inputTokens: number; outputTokens: number; costUsd: number };

export type Outcome = Exclude<Decision, { kind: 'fix' }>;

export type RunReport = {
  attempts: Attempt[];
  outcome: Outcome;
  maxFixes: number;
  runDir: string;
  /** 수정 워커가 바꾼 파일과 그 diff. 워커가 아무것도 바꾸지 않았으면 null */
  workerChanges: { files: string[]; diffPath: string } | null;
};

const REASONS: Record<HumanReason, (maxFixes: number) => string> = {
  'max-fixes': (maxFixes) => `수정 ${maxFixes}회 뒤에도 실패`,
  'repeated-failure': () => '같은 실패가 연달아 반복됨',
};

export function renderReport(report: RunReport): string {
  const rows = report.attempts.map((attempt, index) => {
    const cells =
      attempt.kind === 'gates'
        ? [
            `게이트 ${attempt.round}회차`,
            attempt.failed === null ? '모두 통과' : `${attempt.failed} 실패`,
            formatDuration(attempt.durationMs),
            '-',
          ]
        : [
            `수정 ${attempt.index}회차`,
            '완료',
            formatDuration(attempt.durationMs),
            `${formatTokens(attempt.inputTokens)} / ${formatTokens(attempt.outputTokens)} ($${attempt.costUsd.toFixed(2)})`,
          ];
    return `| ${index + 1} | ${cells.join(' | ')} |`;
  });

  const outcome =
    report.outcome.kind === 'pass'
      ? '결과: 모든 게이트 통과 (종료 0)'
      : `결과: 사람 필요, ${REASONS[report.outcome.reason](report.maxFixes)} (종료 2)`;

  const changes = report.workerChanges
    ? [
        '',
        '수정 워커가 바꾼 파일(자동으로 되돌리지 않음):',
        ...report.workerChanges.files.map((file) => `- ${file}`),
        `diff: ${report.workerChanges.diffPath}`,
      ]
    : [];

  return [
    '| # | 단계 | 결과 | 시간 | 토큰 입력/출력 (비용) |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    outcome,
    ...changes,
    `기록: ${report.runDir}`,
    '',
  ].join('\n');
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function formatTokens(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}
