import { fenced, READER_RULE } from './claude.ts';
import type { Gate } from './config.ts';
import { renderIssue, renderReferences, withoutFences, type Issue } from './github.ts';
import { gateOrder } from './worker.ts';

export const CATEGORIES = ['spec_miss', 'bug', 'out_of_scope'] as const;
export type Category = (typeof CATEGORIES)[number];

export type ReviewIssue = { file: string; line: number | null; category: Category; summary: string };
/** 완료 조건 하나에 대한 판정. evidence는 조건을 채우는(또는 못 채우는) 코드의 `파일:줄`이다 */
export type CriterionCheck = { criterion: string; met: boolean; evidence: string };
export type Review = { verdict: 'approve' | 'changes'; criteria: CriterionCheck[]; issues: ReviewIssue[] };
export type Round = 1 | 2;

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'criteria', 'issues'],
  properties: {
    verdict: { enum: ['approve', 'changes'] },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['criterion', 'met', 'evidence'],
        properties: {
          criterion: { type: 'string' },
          met: { type: 'boolean' },
          evidence: { type: 'string', description: '확인한 코드의 파일:줄' },
        },
      },
    },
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

/** 이슈 본문의 체크박스 줄(`- [ ] ...`). 리뷰어는 이 조건마다 판정을 내야 한다. */
export function acceptanceCriteria(body: string): string[] {
  return [...withoutFences(body).matchAll(/^\s*[-*] \[[ xX]\] (.+?)\s*$/gm)].map((match) => match[1]!);
}

/** 스키마를 통과했다고 믿지 않고 코드에서 다시 확인한다. 맞지 않으면 null. */
export function parseReview(raw: unknown): Review | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as { verdict?: unknown; criteria?: unknown; issues?: unknown };
  if (value.verdict !== 'approve' && value.verdict !== 'changes') return null;
  if (!Array.isArray(value.criteria) || !value.criteria.every(isCriterionCheck)) return null;
  if (!Array.isArray(value.issues) || !value.issues.every(isReviewIssue)) return null;
  return { verdict: value.verdict, criteria: value.criteria, issues: value.issues };
}

function isCriterionCheck(raw: unknown): raw is CriterionCheck {
  if (typeof raw !== 'object' || raw === null) return false;
  const check = raw as Record<string, unknown>;
  return typeof check.criterion === 'string' && typeof check.met === 'boolean' && typeof check.evidence === 'string';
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
 * 판정 규칙. 다음은 모순이라 믿지 않는다.
 * - 통과라면서 지적을 남기거나, 수정 요청이라면서 지적이 없다
 * - 완료 조건 판정이 없거나, 이슈의 체크박스 수(`expected`)와 다르거나, 근거가 비었다
 * - 채우지 못한 조건이 있는데 통과라고 한다
 * 범위 밖 변경은 워커에게 돌려보내지 않고 사람에게 넘긴다. 수정은 한 번만 맡긴다.
 */
export function judgeReview(review: Review, round: Round, expected: number): ReviewDecision {
  const approve = review.verdict === 'approve';
  const criteriaInvalid =
    review.criteria.length === 0 ||
    (expected > 0 && review.criteria.length !== expected) ||
    review.criteria.some((check) => check.evidence.trim() === '');
  const unmet = review.criteria.some((check) => !check.met);
  if (approve !== (review.issues.length === 0) || criteriaInvalid || (approve && unmet)) {
    return { kind: 'human', reason: 'review-invalid' };
  }
  if (review.issues.some((issue) => issue.category === 'out_of_scope')) return { kind: 'human', reason: 'out-of-scope' };
  if (approve) return { kind: 'approve' };
  return round === 1 ? { kind: 'revise', issues: review.issues } : { kind: 'human', reason: 'review-changes' };
}

/** 근거 문자열에서 뽑은 `파일:줄` 또는 `파일:시작-끝` 하나 */
export type EvidenceRef = { file: string; line: number; end: number };

/**
 * `src/a.ts:12`, `src/a.ts:12-20`, `src/a.ts#L12`, `src/a.ts:L12-L20`과 백틱·쉼표로 둘러싼 여러 근거를 뽑는다.
 * 열 번호(`:12:5`)는 버린다. 시각(`10:30`)처럼 파일이 아닌 것도 뽑히므로, 판정은 evidenceProblems가 파일 존재로 거른다.
 */
export function evidenceRefs(evidence: string): EvidenceRef[] {
  return [...evidence.matchAll(/([^\s`'"(),;:#]+)(?::L?|#L)(\d+)(?:\s*[-–~]\s*L?(\d+))?/g)].map((match) => {
    const line = Number(match[2]);
    return { file: match[1]!, line, end: match[3] === undefined ? line : Number(match[3]) };
  });
}

/**
 * 충족했다고 한 조건의 근거가 작업 트리의 실제 파일과 줄을 가리키는지 확인한다. 문제 목록을 돌려준다.
 * 저장소 파일을 가리키는 근거가 하나는 있어야 하고, 그런 근거의 줄은 모두 파일 안이어야 한다.
 * 파일이 아닌 `단어:숫자`(시각, 비율, URL)는 다른 근거가 있으면 무시한다.
 * lineCount는 저장소 안 파일의 줄 수를, 파일이 아니거나 저장소 밖이면 null을 돌려준다.
 */
export async function evidenceProblems(
  criteria: CriterionCheck[],
  lineCount: (file: string) => Promise<number | null>,
): Promise<string[]> {
  const problems: string[] = [];
  for (const check of criteria.filter((check) => check.met)) {
    const label = `조건 "${check.criterion}"의 근거 "${check.evidence}"`;
    const refs = evidenceRefs(check.evidence);
    if (refs.length === 0) {
      problems.push(`${label}: \`파일:줄\` 형식이 없다`);
      continue;
    }
    const counted = await Promise.all(refs.map(async (ref) => ({ ref, count: await lineCount(ref.file) })));
    const found = counted.filter((item): item is { ref: EvidenceRef; count: number } => item.count !== null);
    if (found.length === 0) {
      for (const { ref } of counted) problems.push(`${label}: ${ref.file}는 이 저장소의 파일이 아니다`);
      continue;
    }
    for (const { ref, count } of found) {
      if (ref.line < 1 || ref.end < ref.line || ref.end > count) {
        problems.push(`${label}: ${ref.file}는 ${count}줄이라 ${ref.line}${ref.end === ref.line ? '' : `-${ref.end}`}줄이 없다`);
      }
    }
  }
  return problems;
}

export function evidencePrompt(problems: string[]): string {
  return `방금 낸 판정에서 충족했다고 한 조건의 근거가 실제 코드를 가리키지 않는다.

${problems.map((problem) => `- ${problem}`).join('\n')}

해당 조건을 채우는 코드를 실제로 열어 다시 확인하고, 판정 전체를 같은 형식으로 다시 낸다. evidence에는 작업 트리에 있는 파일의 저장소 기준 경로와 줄 번호를 \`파일:줄\`로 적는다. 확인해 보니 채우지 못했으면 met을 false로 하고 spec_miss 지적을 남긴다.
`;
}

export function describeIssue(issue: ReviewIssue): string {
  return `[${issue.category}] ${issue.file}${issue.line === null ? '' : `:${issue.line}`}: ${issue.summary}`;
}

function criteriaRules(criteria: string[]): string {
  const list =
    criteria.length > 0
      ? `완료 조건(이 순서대로 하나씩 criteria에 판정한다):\n${criteria.map((criterion, index) => `${index + 1}. ${criterion}`).join('\n')}`
      : '이슈에 체크박스 완료 조건이 없다. 이슈와 참조 이슈에서 완료 조건을 뽑아 criteria에 하나씩 판정한다.';
  return `${list}

조건마다 그 조건을 채우는 코드를 실제로 열어 확인하고, evidence에 \`파일:줄\`을 적는다. diff만 보고 판정하지 않는다.
채우지 못한 조건은 met을 false로 하고 spec_miss 지적을 남긴다.`;
}

const VERDICT_RULES = `지적 기준:
- spec_miss: 이슈가 요구한 것을 빠뜨리거나 어겼다.
- bug: 변경이 틀린 동작을 만든다. 실제로 틀리는 입력이나 상황을 summary에 적는다.
- out_of_scope: 이슈와 관계없는 파일이나 동작을 바꿨다.
- 취향, 이름, 사소한 스타일은 지적하지 않는다.
- 지적이 없으면 verdict는 approve, issues는 빈 배열이다. 지적이 하나라도 있으면 changes다.
- line은 지적한 줄 번호이고, 특정 줄이 없으면 null이다.`;

/** 리뷰는 설정의 게이트가 모두 통과한 직후에 시작한다. 비용 한도로 멈춘 리뷰를 이어 갈 때만 게이트를 다시 돌리지 않는다. */
function gatesPassed(gates: Gate[]): string {
  return `리뷰 직전에 이 작업 트리에서 아래 게이트가 모두 통과했다. 검사 통과는 확인된 것으로 보고, 리뷰는 변경이 이슈를 채우는지에 쓴다.
${gateOrder(gates)}`;
}

export function reviewPrompt(issue: Issue, references: Issue[], baseRef: string, diff: string, gates: Gate[]): string {
  return `아래 GitHub 이슈를 구현한 변경을 리뷰하라. 파일은 고치지 않는다.

${renderIssue(issue)}${renderReferences(references)}

기본 브랜치(${baseRef}) 대비 변경(새 파일 포함):
${fenced(diff, 'diff')}

${gatesPassed(gates)}

주변 코드는 Read, Grep, Glob 도구로 읽는다. ${READER_RULE}

${criteriaRules(acceptanceCriteria(issue.body))}

${VERDICT_RULES}
`;
}

export function rereviewPrompt(issue: Issue, previous: ReviewIssue[], diff: string, gates: Gate[]): string {
  return `구현 워커가 지적을 반영했다. 지난 리뷰 뒤 바뀐 부분은 아래와 같다.

지난 지적:
${previous.map((issue) => `- ${describeIssue(issue)}`).join('\n')}

지난 리뷰 뒤 변경:
${fenced(diff, 'diff')}

${gatesPassed(gates)}

지난 지적이 해결됐는지와 이번 변경이 만든 회귀만 본다. 지난번에 보고 지적하지 않은 부분은 다시 지적하지 않는다.

${criteriaRules(acceptanceCriteria(issue.body))}

${VERDICT_RULES}
`;
}
