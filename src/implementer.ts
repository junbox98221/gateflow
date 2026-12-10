import { fenced } from './claude.ts';
import type { Gate } from './config.ts';
import { renderIssue, type Issue, type IssueComment } from './github.ts';
import { describeIssue, type ReviewIssue } from './review.ts';
import { deniedRule, gateOrder } from './worker.ts';

/** 구현 워커가 호출마다 내는 결과. 브랜치·커밋·PR 문장은 저장소 관례를 아는 워커가 쓰고, 언제 쓰는지는 프로그램이 정한다. */
export type ImplementerOutput = {
  summary: string;
  undecided: string[];
  branch: string;
  commitTitle: string;
  prTitle: string;
  prBody: string;
};

const FIELDS = ['summary', 'branch', 'commitTitle', 'prTitle', 'prBody'] as const;

export const IMPLEMENTER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [...FIELDS, 'undecided'],
  properties: {
    summary: { type: 'string', description: '무엇을 바꿨는지' },
    undecided: {
      type: 'array',
      items: { type: 'string' },
      description: '이슈가 정하지 않아 사람이 정해야 할 결정. 없으면 빈 배열',
    },
    branch: { type: 'string', description: '브랜치 이름(접두사 제외)' },
    commitTitle: { type: 'string', description: '커밋 제목 한 줄' },
    prTitle: { type: 'string', description: 'PR 제목 한 줄' },
    prBody: { type: 'string', description: 'PR 본문(Markdown)' },
  },
};

export type Checked = { kind: 'ok'; output: ImplementerOutput } | { kind: 'problems'; problems: string[] };

/** 구현 워커의 구조화 결과를 검사한다. 브랜치 이름이 git 규칙에 맞는지는 git에 물어야 하므로 호출한 쪽이 본다. */
export function checkImplementerOutput(raw: unknown): Checked {
  if (typeof raw !== 'object' || raw === null) return { kind: 'problems', problems: ['구조화 결과(JSON)가 없다'] };
  const value = raw as Record<string, unknown>;
  const missing: string[] = FIELDS.filter((field) => typeof value[field] !== 'string');
  const undecided = value.undecided;
  if (!Array.isArray(undecided) || !undecided.every((item) => typeof item === 'string')) missing.push('undecided');
  if (missing.length > 0) return { kind: 'problems', problems: [`필드가 없거나 형식이 틀렸다: ${missing.join(', ')}`] };

  const output = value as ImplementerOutput;
  const problems = (['commitTitle', 'prTitle'] as const)
    .filter((field) => !isOneLine(output[field]))
    .map((field) => `${field}는 빈칸이 아닌 한 줄이어야 한다`);
  return problems.length > 0 ? { kind: 'problems', problems } : { kind: 'ok', output };
}

export function branchProblem(branch: string): string {
  return `branch "${branch}"는 git 브랜치 이름 규칙에 맞지 않는다`;
}

function isOneLine(text: string): boolean {
  return text.trim() !== '' && !/[\r\n]/.test(text);
}

const OUTPUT_RULES = `마지막 답은 JSON 스키마에 맞춰 낸다.
- summary: 무엇을 바꿨는지 세 줄 이내.
- undecided: 이슈가 정하지 않아 사람이 정해야 할 결정. 추측해서 구현하지 말고 질문으로 적는다. 없으면 빈 배열.
- branch, commitTitle, prTitle, prBody: 저장소 문서(AGENTS.md, CLAUDE.md, CONTRIBUTING 등), PR 틀(.github/pull_request_template.md 등), 최근 \`git log\`의 관례를 따른다. 제목은 한 줄이다.
- 이 작업을 돌리는 도구의 이름과 생성 서명(Generated with ..., Co-Authored-By 등)은 어디에도 쓰지 않는다.`;

export function implementPrompt(issue: Issue, gates: Gate[], branchPrefix: string): string {
  const prefix = branchPrefix === '' ? '' : ` 프로그램이 앞에 "${branchPrefix}"를 붙이므로 branch에는 넣지 않는다.`;
  return `아래 GitHub 이슈를 이 저장소에 구현하라.

${renderIssue(issue)}

순서:
1. 저장소의 AGENTS.md·CLAUDE.md와 이슈가 가리키는 문서를 먼저 읽는다.
2. 이슈가 요구하는 것만 바꾼다. 이슈와 관계없는 파일은 고치지 않는다.
3. 끝나면 프로그램이 아래 게이트를 순서대로 돌린다. 끝내기 전에 직접 돌려 확인한다.
${gateOrder(gates)}

규칙:
- ${deniedRule()} 커밋, 브랜치, PR은 프로그램이 만든다.
- 패키지 설치가 필요하면 설치하지 말고 undecided에 적는다.

${OUTPUT_RULES}${prefix}
`;
}

export function answerPrompt(comments: IssueComment[]): string {
  const answers = comments.map((comment) => `@${comment.author}:\n${fenced(comment.body, 'markdown')}`).join('\n\n');
  return `이슈에 새 코멘트가 달렸다. 앞서 undecided로 남긴 결정에 대한 답이다.

${answers}

답에 따라 구현을 마저 하고, 같은 형식의 JSON을 다시 낸다. 답이 정하지 않은 결정이 남았으면 undecided에 다시 적는다.
`;
}

export function revisePrompt(issues: ReviewIssue[]): string {
  const list = issues.map((issue) => `- ${describeIssue(issue)}`).join('\n');
  return `리뷰어가 수정을 요청했다. 아래 지적을 고친다.

${list}

지적과 관계없는 파일은 고치지 않는다. 고친 뒤 게이트를 직접 돌려 확인하고, 같은 형식의 JSON을 다시 낸다.
브랜치 이름과 제목은 바꿀 까닭이 없으면 그대로 둔다.
`;
}

export function renamePrompt(problems: string[]): string {
  return `마지막 JSON에 문제가 있다.

${problems.map((problem) => `- ${problem}`).join('\n')}

파일은 더 고치지 말고, 문제를 고친 JSON만 다시 낸다.
`;
}
