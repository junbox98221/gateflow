import { createHash } from 'node:crypto';

/** 게이트를 처음부터 한 바퀴 돌린 결과. 실패하면 처음 실패한 게이트에서 멈춘다. */
export type RoundResult = { passed: true } | { passed: false; gate: string; fingerprint: string };

export type LoopState = { fixes: number; lastFingerprint: string | null };

export type HumanReason = 'max-fixes' | 'repeated-failure';

export type Decision = { kind: 'pass' } | { kind: 'fix' } | { kind: 'human'; reason: HumanReason };

export const initialState: LoopState = { fixes: 0, lastFingerprint: null };

export const EXIT = { pass: 0, error: 1, human: 2 } as const;

/**
 * 한 바퀴의 결과로 다음 행동을 정한다. 같은 실패가 연달아 두 번 나오면 수정 상한보다 먼저 멈춘다.
 * 상태는 수정 워커를 부르기로 했을 때만 바뀐다.
 */
export function advance(
  state: LoopState,
  result: RoundResult,
  maxFixes: number,
): { decision: Decision; state: LoopState } {
  if (result.passed) return { decision: { kind: 'pass' }, state };
  if (result.fingerprint === state.lastFingerprint) {
    return { decision: { kind: 'human', reason: 'repeated-failure' }, state };
  }
  if (state.fixes >= maxFixes) return { decision: { kind: 'human', reason: 'max-fixes' }, state };
  return {
    decision: { kind: 'fix' },
    state: { fixes: state.fixes + 1, lastFingerprint: result.fingerprint },
  };
}

export function exitCode(decision: Exclude<Decision, { kind: 'fix' }>): number {
  return decision.kind === 'pass' ? EXIT.pass : EXIT.human;
}

/** 실패 지문: 게이트 이름과, 실행마다 달라지는 시간 값을 지운 출력의 해시. */
export function fingerprint(gate: string, output: string): string {
  return createHash('sha256').update(gate).update('\0').update(normalizeOutput(output)).digest('hex');
}

export function normalizeOutput(output: string): string {
  return stripAnsi(output)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<time>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m)\b/g, '<duration>')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function lastLines(text: string, count: number): string {
  const lines = text.replace(/\n+$/, '').split('\n');
  return lines.slice(-count).join('\n');
}
