import { describe, expect, it } from 'vitest';
import { checkImplementerOutput } from '../src/implementer.ts';
import { judgeReview, parseReview, type ReviewIssue } from '../src/review.ts';
import { composePrBody } from '../src/ticket.ts';

const issue = (category: ReviewIssue['category']): ReviewIssue => ({ file: 'a.ts', line: 3, category, summary: 's' });

describe('judgeReview', () => {
  it.each([
    ['approve, 지적 없음', { verdict: 'approve', issues: [] }, 1, { kind: 'approve' }],
    ['R1 changes', { verdict: 'changes', issues: [issue('bug')] }, 1, { kind: 'revise', issues: [issue('bug')] }],
    ['R2 changes', { verdict: 'changes', issues: [issue('bug')] }, 2, { kind: 'human', reason: 'review-changes' }],
    ['approve인데 지적 있음', { verdict: 'approve', issues: [issue('bug')] }, 1, { kind: 'human', reason: 'review-invalid' }],
    ['changes인데 지적 없음', { verdict: 'changes', issues: [] }, 1, { kind: 'human', reason: 'review-invalid' }],
    [
      '범위 밖 변경이 하나라도 있음',
      { verdict: 'changes', issues: [issue('bug'), issue('out_of_scope')] },
      1,
      { kind: 'human', reason: 'out-of-scope' },
    ],
  ] as const)('%s', (_label, review, round, decision) => {
    expect(judgeReview({ verdict: review.verdict, issues: [...review.issues] }, round)).toEqual(decision);
  });
});

describe('parseReview', () => {
  it('스키마에 맞는 판정만 받는다', () => {
    expect(parseReview({ verdict: 'approve', issues: [] })).toEqual({ verdict: 'approve', issues: [] });
    expect(parseReview({ verdict: 'changes', issues: [{ ...issue('bug'), line: null }] })?.issues[0]?.line).toBeNull();
    expect(parseReview(null)).toBeNull();
    expect(parseReview({ verdict: 'lgtm', issues: [] })).toBeNull();
    expect(parseReview({ verdict: 'changes', issues: [{ ...issue('bug'), category: 'style' }] })).toBeNull();
    expect(parseReview({ verdict: 'changes', issues: [{ ...issue('bug'), line: 1.5 }] })).toBeNull();
  });
});

describe('checkImplementerOutput', () => {
  const valid = { summary: 's', undecided: [], branch: 'b', commitTitle: 'c', prTitle: 'p', prBody: '' };

  it('필드가 모두 있고 제목이 한 줄이면 받는다', () => {
    expect(checkImplementerOutput(valid)).toEqual({ kind: 'ok', output: valid });
  });

  it('빠진 필드, 여러 줄이거나 빈 제목을 문제로 돌려준다', () => {
    expect(checkImplementerOutput(null)).toEqual({ kind: 'problems', problems: ['구조화 결과(JSON)가 없다'] });
    expect(checkImplementerOutput({ ...valid, branch: undefined, undecided: 'x' })).toEqual({
      kind: 'problems',
      problems: ['필드가 없거나 형식이 틀렸다: branch, undecided'],
    });
    expect(checkImplementerOutput({ ...valid, commitTitle: 'a\nb', prTitle: ' ' })).toEqual({
      kind: 'problems',
      problems: ['commitTitle는 빈칸이 아닌 한 줄이어야 한다', 'prTitle는 빈칸이 아닌 한 줄이어야 한다'],
    });
  });
});

describe('composePrBody', () => {
  const gates = [{ kind: 'gates' as const, round: 1, durationMs: 1000, passed: ['test'], failed: null }];

  it('이슈를 닫는 줄이 없으면 앞에 붙이고, 게이트 기록과 리뷰 결과를 끝에 붙인다', () => {
    const body = composePrBody('본문\n', 4, gates, [{ round: 1, verdict: 'changes', issues: [issue('bug')] }]);
    expect(body).toMatch(/^Closes #4\n\n본문\n\n## 검사 기록\n/);
    expect(body).toContain('| 1 | 게이트 1회차 | 모두 통과 | 1.0s | - |');
    expect(body).toContain('## 리뷰\n\n- R1: changes\n  - [bug] a.ts:3: s\n');
  });

  it('닫는 키워드가 이미 있으면 붙이지 않고, 다른 번호는 같은 이슈로 보지 않는다', () => {
    expect(composePrBody('Fixes #4', 4, [], [])).toMatch(/^Fixes #4\n/);
    expect(composePrBody('Closes #40', 4, [], [])).toMatch(/^Closes #4\n\nCloses #40/);
  });
});
