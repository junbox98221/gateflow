import { EXIT, type HumanReason } from './loop.ts';

export type Attempt =
  | { kind: 'gates'; round: number; durationMs: number; passed: string[]; failed: string | null }
  | { kind: 'fix'; index: number; durationMs: number; inputTokens: number; outputTokens: number; costUsd: number };

export type Outcome =
  | { kind: 'pass' }
  | { kind: 'human'; reason: HumanReason }
  | { kind: 'error'; message: string };

/** 수정 워커가 바꾼 파일과 수정 회차별 diff. 게이트가 쓴 파일은 들어가지 않는다. */
export type WorkerChanges = { files: string[]; diffPaths: string[] };

export function outcomeExitCode(outcome: Outcome): number {
  return EXIT[outcome.kind];
}

export type RunReport = {
  attempts: Attempt[];
  outcome: Outcome;
  maxFixes: number;
  runDir: string;
  workerChanges: WorkerChanges;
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

  const changes =
    report.workerChanges.files.length > 0
      ? [
          '',
          '수정 워커가 바꾼 파일(자동으로 되돌리지 않음):',
          ...report.workerChanges.files.map((file) => `- ${file}`),
          ...report.workerChanges.diffPaths.map((path) => `diff: ${path}`),
        ]
      : [];

  return [
    '| # | 단계 | 결과 | 시간 | 토큰 입력/출력 (비용) |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    describeOutcome(report.outcome, report.maxFixes),
    ...changes,
    `기록: ${report.runDir}`,
    '',
  ].join('\n');
}

function describeOutcome(outcome: Outcome, maxFixes: number): string {
  switch (outcome.kind) {
    case 'pass':
      return `결과: 모든 게이트 통과 (종료 ${EXIT.pass})`;
    case 'human':
      return `결과: 사람 필요, ${REASONS[outcome.reason](maxFixes)} (종료 ${EXIT.human})`;
    case 'error':
      return `결과: gateflow 오류, ${outcome.message} (종료 ${EXIT.error})`;
  }
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function formatTokens(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}
