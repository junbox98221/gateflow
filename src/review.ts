import { fenced, REVIEWER_COMMANDS } from './claude.ts';
import { renderIssue, type Issue } from './github.ts';

export const CATEGORIES = ['spec_miss', 'bug', 'out_of_scope'] as const;
export type Category = (typeof CATEGORIES)[number];

export type ReviewIssue = { file: string; line: number | null; category: Category; summary: string };
export type Review = { verdict: 'approve' | 'changes'; issues: ReviewIssue[] };
export type Round = 1 | 2;

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'issues'],
  properties: {
    verdict: { enum: ['approve', 'changes'] },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'line', 'category', 'summary'],
        properties: {
          file: { type: 'string' },
          line: { type: ['integer', 'null'] },
          category: { enum: [...CATEGORIES] },
          summary: { type: 'string' },
        },
      },
    },
  },
};

/** 스키마를 통과했다고 믿지 않고 코드에서 다시 확인한다. 맞지 않으면 null. */
export function parseReview(raw: unknown): Review | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as { verdict?: unknown; issues?: unknown };
  if (value.verdict !== 'approve' && value.verdict !== 'changes') return null;
  if (!Array.isArray(value.issues) || !value.issues.every(isReviewIssue)) return null;
  return { verdict: value.verdict, issues: value.issues };
}

function isReviewIssue(raw: unknown): raw is ReviewIssue {
  if (typeof raw !== 'object' || raw === null) return false;
  const issue = raw as Record<string, unknown>;
  return (
    typeof issue.file === 'string' &&
    (issue.line === null || Number.isInteger(issue.line)) &&
    CATEGORIES.includes(issue.category as Category) &&
    typeof issue.summary === 'string'
  );
}

export type ReviewDecision =
  | { kind: 'approve' }
  | { kind: 'revise'; issues: ReviewIssue[] }
  | { kind: 'human'; reason: 'review-invalid' | 'out-of-scope' | 'review-changes' };

/**
 * 판정 규칙. 통과라면서 지적을 남기거나 수정 요청이라면서 지적이 없으면 모순이라 믿지 않는다.
 * 범위 밖 변경은 워커에게 돌려보내지 않고 사람에게 넘긴다. 수정은 한 번만 맡긴다.
 */
export function judgeReview(review: Review, round: Round): ReviewDecision {
  if ((review.verdict === 'approve') !== (review.issues.length === 0)) return { kind: 'human', reason: 'review-invalid' };
  if (review.issues.some((issue) => issue.category === 'out_of_scope')) return { kind: 'human', reason: 'out-of-scope' };
  if (review.verdict === 'approve') return { kind: 'approve' };
  return round === 1 ? { kind: 'revise', issues: review.issues } : { kind: 'human', reason: 'review-changes' };
}

export function describeIssue(issue: ReviewIssue): string {
  return `[${issue.category}] ${issue.file}${issue.line === null ? '' : `:${issue.line}`}: ${issue.summary}`;
}

const VERDICT_RULES = `판정 기준:
- spec_miss: 이슈가 요구한 것을 빠뜨리거나 어겼다.
- bug: 변경이 틀린 동작을 만든다. 실제로 틀리는 입력이나 상황을 summary에 적는다.
- out_of_scope: 이슈와 관계없는 파일이나 동작을 바꿨다.
- 취향, 이름, 사소한 스타일은 지적하지 않는다.
- 지적이 없으면 verdict는 approve, issues는 빈 배열이다. 지적이 하나라도 있으면 changes다.
- line은 지적한 줄 번호이고, 특정 줄이 없으면 null이다.`;

export function reviewPrompt(issue: Issue, baseRef: string, diff: string): string {
  return `아래 GitHub 이슈를 구현한 변경을 리뷰하라. 파일은 고치지 않는다.

${renderIssue(issue)}

기본 브랜치(${baseRef}) 대비 변경(새 파일 포함):
${fenced(diff, 'diff')}

주변 코드는 Read, Grep, Glob과 ${REVIEWER_COMMANDS.join(', ')}로 읽을 수 있다.

${VERDICT_RULES}
`;
}

export function rereviewPrompt(previous: ReviewIssue[], diff: string): string {
  return `구현 워커가 지적을 반영했다. 지난 리뷰 뒤 바뀐 부분은 아래와 같다.

지난 지적:
${previous.map((issue) => `- ${describeIssue(issue)}`).join('\n')}

지난 리뷰 뒤 변경:
${fenced(diff, 'diff')}

지난 지적이 해결됐는지와 이번 변경이 만든 회귀만 본다. 지난번에 보고 지적하지 않은 부분은 다시 지적하지 않는다.

${VERDICT_RULES}
`;
}
