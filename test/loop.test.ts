import { describe, expect, it } from 'vitest';
import { advance, fingerprint, initialState, lastLines, normalizeOutput, type LoopState } from '../src/loop.ts';

const fail = (fp: string) => ({ passed: false as const, gate: 'test', fingerprint: fp });

describe('advance', () => {
  it('통과하면 끝낸다', () => {
    expect(advance(initialState, { passed: true }, 3).decision).toEqual({ kind: 'pass' });
  });

  it('실패하면 수정 워커를 부르고 수정 횟수와 지문을 남긴다', () => {
    const step = advance(initialState, fail('a'), 3);
    expect(step.decision).toEqual({ kind: 'fix' });
    expect(step.state).toEqual({ fixes: 1, lastFingerprint: 'a' });
  });

  it('수정 3회 뒤에도 실패하면 사람에게 넘긴다', () => {
    let state: LoopState = initialState;
    const decisions = ['a', 'b', 'c', 'd'].map((fp) => {
      const step = advance(state, fail(fp), 3);
      state = step.state;
      return step.decision;
    });
    expect(decisions).toEqual([
      { kind: 'fix' },
      { kind: 'fix' },
      { kind: 'fix' },
      { kind: 'human', reason: 'max-fixes' },
    ]);
  });

  it('같은 지문이 연달아 두 번 나오면 상한 전에 멈춘다', () => {
    const first = advance(initialState, fail('a'), 3);
    expect(advance(first.state, fail('a'), 3).decision).toEqual({ kind: 'human', reason: 'repeated-failure' });
  });

  it('같은 지문이라도 사이에 다른 실패가 있었으면 계속 고친다', () => {
    const first = advance(initialState, fail('a'), 3);
    const second = advance(first.state, fail('b'), 3);
    expect(advance(second.state, fail('a'), 3).decision).toEqual({ kind: 'fix' });
  });

  it('maxFixes가 0이면 첫 실패에서 바로 사람에게 넘긴다', () => {
    expect(advance(initialState, fail('a'), 0).decision).toEqual({ kind: 'human', reason: 'max-fixes' });
  });
});

describe('fingerprint', () => {
  it('실행 시간과 색상 코드만 다른 출력은 같은 지문이다', () => {
    const one = '\u001b[31mFAIL\u001b[39m src/a.test.ts\n Duration 1.23s (transform 120ms)\n at 10:01:02';
    const two = 'FAIL src/a.test.ts  \n Duration 4.5s (transform 98ms)\n at 11:22:33';
    expect(fingerprint('test', one)).toBe(fingerprint('test', two));
  });

  it('오류 내용이나 게이트가 다르면 지문이 다르다', () => {
    expect(fingerprint('test', 'expected 1')).not.toBe(fingerprint('test', 'expected 2'));
    expect(fingerprint('check', 'error')).not.toBe(fingerprint('test', 'error'));
  });

  it('ISO 시각을 지운다', () => {
    expect(normalizeOutput('at 2026-12-10T06:38:43.123Z done')).toBe('at <time> done');
  });
});

describe('lastLines', () => {
  it('끝 줄바꿈을 무시하고 마지막 N줄만 남긴다', () => {
    expect(lastLines('1\n2\n3\n4\n', 2)).toBe('3\n4');
  });
});
