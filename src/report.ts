import type { ClaudeResult } from './claude.ts';
import { EXIT, type HumanReason } from './loop.ts';

export type Attempt =
  | {
      kind: 'gates';
      round: number;
      /** 표에 보일 단계 이름. 없으면 "게이트 N회차" */
      label?: string;
      durationMs: number;
      passed: string[];
      failed: string | null;
    }
  | {
      kind: 'call';
      /** 표에 보일 단계 이름. 예: 수정 1회차, 구현, 리뷰 R1 */
      label: string;
      result: string;
      durationMs: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
    };

export type Outcome =
  | { kind: 'pass' }
  | { kind: 'pr'; url: string }
  | { kind: 'human'; reason: HumanReason; detail?: string[] }
  | { kind: 'error'; message: string };

/** 수정 워커가 바꾼 파일과 수정 회차별 diff. 게이트가 쓴 파일은 들어가지 않는다. */
export type WorkerChanges = { files: string[]; diffPaths: string[] };

/** costUsd는 이 호출만의 비용이다(`chargeCall`로 구함). */
export function callAttempt(label: string, call: ClaudeResult, costUsd: number, result = '완료'): Attempt {
  return {
    kind: 'call',
    label,
    result,
    durationMs: call.durationMs,
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    costUsd,
  };
}

export function attemptsCost(attempts: Attempt[]): number {
  return attempts.reduce((sum, attempt) => sum + (attempt.kind === 'call' ? attempt.costUsd : 0), 0);
}

export function outcomeExitCode(outcome: Outcome): number {
  return outcome.kind === 'pr' ? EXIT.pass : EXIT[outcome.kind];
}

export type RunReport = {
  attempts: Attempt[];
  outcome: Outcome;
  maxFixes: number;
  runDir: string;
  workerChanges: WorkerChanges;
  /** 있으면 비용 합계 줄을 보인다. 앞선 실행의 비용까지 더한 값 */
  totalCostUsd?: number;
};

const REASONS: Record<HumanReason, (maxFixes: number) => string> = {
  'max-fixes': (maxFixes) => `수정 ${maxFixes}회 뒤에도 실패`,
  'repeated-failure': () => '같은 실패가 연달아 반복됨',
  'cost-limit': () => '비용 상한을 넘음',
  undecided: () => '이슈가 정하지 않은 결정이 있음. 이슈에 코멘트로 답한 뒤 다시 실행',
  'invalid-output': () => '구현 워커의 출력 형식이 두 번 연속 틀림',
  'review-invalid': () => '리뷰 판정 JSON이 형식에 맞지 않거나 서로 모순됨',
  'review-changes': () => '리뷰 R2에서도 수정 요청',
  'out-of-scope': () => '리뷰어가 이슈 범위 밖 변경을 찾음',
  'no-changes': () => '기본 브랜치 대비 바뀐 파일이 없음',
  'branch-exists': () => '같은 이름의 브랜치가 이미 있음',
};

export function renderAttempts(attempts: Attempt[]): string[] {
  const rows = attempts.map((attempt, index) => {
    const cells =
      attempt.kind === 'gates'
        ? [
            attempt.label ?? `게이트 ${attempt.round}회차`,
            attempt.failed === null ? '모두 통과' : `${attempt.failed} 실패`,
            formatDuration(attempt.durationMs),
            '-',
          ]
        : [
            attempt.label,
            attempt.result,
            formatDuration(attempt.durationMs),
            `${formatTokens(attempt.inputTokens)} / ${formatTokens(attempt.outputTokens)} ($${attempt.costUsd.toFixed(2)})`,
          ];
    return `| ${index + 1} | ${cells.join(' | ')} |`;
  });
  return ['| # | 단계 | 결과 | 시간 | 토큰 입력/출력 (비용) |', '|---|---|---|---|---|', ...rows];
}

export function renderReport(report: RunReport): string {
  const changes =
    report.workerChanges.files.length > 0
      ? [
          '',
          '수정 워커가 바꾼 파일(자동으로 되돌리지 않음):',
          ...report.workerChanges.files.map((file) => `- ${file}`),
          ...report.workerChanges.diffPaths.map((path) => `diff: ${path}`),
        ]
      : [];
  const detail = report.outcome.kind === 'human' ? (report.outcome.detail ?? []).map((line) => `- ${line}`) : [];

  return [
    ...renderAttempts(report.attempts),
    '',
    ...(report.totalCostUsd === undefined ? [] : [`비용 합계: $${report.totalCostUsd.toFixed(2)}`]),
    describeOutcome(report.outcome, report.maxFixes),
    ...detail,
    ...changes,
    `기록: ${report.runDir}`,
    '',
  ].join('\n');
}

function describeOutcome(outcome: Outcome, maxFixes: number): string {
  switch (outcome.kind) {
    case 'pass':
      return `결과: 모든 게이트 통과 (종료 ${EXIT.pass})`;
    case 'pr':
      return `결과: PR을 열었음 ${outcome.url} (종료 ${EXIT.pass})`;
    case 'human':
      return `결과: 사람 필요, ${REASONS[outcome.reason](maxFixes)} (종료 ${EXIT.human})`;
    case 'error':
      return `결과: gateflow 오류, ${outcome.message} (종료 ${EXIT.error})`;
  }
}

/** 실행 기록 폴더 이름. */
export function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function formatTokens(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}
