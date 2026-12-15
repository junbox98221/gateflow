import { fenced, READER_RULE } from './claude.ts';
import type { Gate } from './config.ts';
import { renderIssue, renderReferences, type Issue, type IssueComment } from './github.ts';
import { describeIssue, type ReviewIssue } from './review.ts';
import { deniedRule, gateOrder } from './worker.ts';

/** 구현 워커가 호출마다 내는 결과. 브랜치·커밋·PR 문장은 저장소 관례를 아는 워커가 쓰고, 언제 쓰는지는 프로그램이 정한다. */
export type ImplementerOutput = {
  summary: string;
  undecided: string[];
  /** 구현은 끝났고 병합·배포 전에 사람이 할 일. 실행을 멈추지 않고 PR 본문에 남긴다 */
  humanTodos: string[];
  branch: string;
  commitTitle: string;
  prTitle: string;
  prBody: string;
};

const FIELDS = ['summary', 'branch', 'commitTitle', 'prTitle', 'prBody'] as const;

export const IMPLEMENTER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [...FIELDS, 'undecided', 'humanTodos'],
  properties: {
    summary: { type: 'string', description: '무엇을 바꿨는지' },
    undecided: {
      type: 'array',
      items: { type: 'string' },
      description: '이슈가 정하지 않아 사람이 정해야 할 결정. 없으면 빈 배열',
    },
    humanTodos: {
      type: 'array',
      items: { type: 'string' },
      description: '구현은 끝났고 병합·배포 전에 사람이 할 일. 없으면 빈 배열',
    },
    branch: { type: 'string', description: '브랜치 이름(접두사 제외)' },
    commitTitle: { type: 'string', description: '커밋 제목 한 줄' },
    prTitle: { type: 'string', description: 'PR 제목 한 줄' },
    prBody: { type: 'string', description: 'PR 본문(Markdown)' },
  },
};

export type Checked = { kind: 'ok'; output: ImplementerOutput } | { kind: 'problems'; problems: string[] };

/** 구현 워커의 구조화 결과를 검사한다. 브랜치 이름이 git 규칙에 맞는지는 git에 물어야 하므로 호출한 쪽이 본다. */
export function checkImplementerOutput(raw: unknown, issueTitle: string): Checked {
  if (typeof raw !== 'object' || raw === null) return { kind: 'problems', problems: ['구조화 결과(JSON)가 없다'] };
  const value = raw as Record<string, unknown>;
  const missing: string[] = FIELDS.filter((field) => typeof value[field] !== 'string');
  for (const field of ['undecided', 'humanTodos'] as const) {
    const list = value[field];
    if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) missing.push(field);
  }
  if (missing.length > 0) return { kind: 'problems', problems: [`필드가 없거나 형식이 틀렸다: ${missing.join(', ')}`] };

  const output = value as ImplementerOutput;
  const problems = (['commitTitle', 'prTitle'] as const)
    .filter((field) => !isOneLine(output[field]))
    .map((field) => `${field}는 빈칸이 아닌 한 줄이어야 한다`);
  if (problems.length === 0 && !output.prTitle.includes(issueTitle)) problems.push(prTitleProblem(issueTitle));
  return problems.length > 0 ? { kind: 'problems', problems } : { kind: 'ok', output };
}

/** 이슈를 닫는 PR은 이슈 제목을 그대로 쓴다. 워커가 제목을 새로 지으면 이슈와 PR 목록을 맞춰 읽기 어렵다. */
function prTitleProblem(issueTitle: string): string {
  return `prTitle에 이슈 제목 "${issueTitle}"를 그대로 넣는다(예: \`feat: ${issueTitle}\`)`;
}

export function branchProblem(branch: string): string {
  return `branch "${branch}"는 git 브랜치 이름 규칙에 맞지 않는다`;
}

function isOneLine(text: string): boolean {
  return text.trim() !== '' && !/[\r\n]/.test(text);
}

const OUTPUT_RULES = `마지막 답은 JSON 스키마에 맞춰 낸다.
- summary: 무엇을 바꿨는지 세 줄 이내.
- undecided: 구현하다 새로 드러난, 사람이 정해야 할 결정. 답에 따라 코드가 달라지는 것만 적는다. 없으면 빈 배열.
- humanTodos: 코드는 그대로이고 병합·배포 전에 사람이 할 일(배포 환경 변수 넣기, 백엔드 요청, 외부 설정). 실행을 멈추지 않고 PR 본문에 체크박스로 들어간다. 코드가 달라질 여지가 조금이라도 있으면 undecided에 적는다. 없으면 빈 배열.
- branch, commitTitle, prTitle, prBody: 저장소 문서(AGENTS.md, CLAUDE.md, CONTRIBUTING 등), PR 틀(.github/pull_request_template.md 등), 최근 \`git log\`의 관례를 따른다. 제목은 한 줄이다.
- prTitle에는 이슈 제목을 고치지 않고 그대로 넣는다. 접두어(\`feat: \` 등)는 관례대로 붙인다.
- 저장소에 PR 틀이 없으면 prBody는 아래 세 절로 쓴다. 서론 없이 짧게 쓴다.
  - \`## Summary\`: 변경의 요점을 가장 작은 그림 하나로 보인다(의사코드, 호출 트리, 파일 트리, Mermaid, diff 중 하나).
  - \`## Evidence\`: 동작한다는 근거를 전후로 보인다(실패하다 통과하는 테스트, 명령 출력).
  - \`## Merge Danger\`: \`**Door:**\` 되돌리기 쉬우면 two-way, 아니면 one-way. \`**Blast Radius:**\` 영향 범위를 한 단어로.
- 이 작업을 돌리는 도구의 이름과 생성 서명(Generated with ..., Co-Authored-By 등)은 어디에도 쓰지 않는다.`;

/** 구현 전 질문 확인의 결과. 파일을 고치기 전에 사람에게 물을 것만 낸다. */
export const QUESTIONS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['undecided'],
  properties: {
    undecided: { type: 'array', items: { type: 'string' }, description: '사람이 정해야 할 결정. 없으면 빈 배열' },
  },
};

export function parseQuestions(raw: unknown): string[] | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const undecided = (raw as { undecided?: unknown }).undecided;
  return Array.isArray(undecided) && undecided.every((item) => typeof item === 'string') ? undecided : null;
}

/** 구현 전에 읽기만 하는 첫 호출. 같은 세션이 이어서 구현하므로, 여기서 읽은 내용은 구현에 그대로 쓰인다. */
export function askPrompt(issue: Issue, references: Issue[]): string {
  return `아래 GitHub 이슈를 이 저장소에 구현하기 전에, 사람이 정해야 할 결정이 있는지 확인하라. 이번 호출에서는 파일을 고치지 않는다.

${renderIssue(issue)}${renderReferences(references)}

순서:
1. 저장소의 AGENTS.md·CLAUDE.md, 이슈와 참조 이슈가 가리키는 문서, 관련 코드를 읽는다. ${READER_RULE}
2. 이슈, 참조 이슈, 저장소 문서와 코드로 정할 수 없는 결정만 undecided에 질문으로 적는다.

적지 않는 것:
- 위 자료에서 답을 찾을 수 있는 것. 답을 찾았으면 그대로 따른다.
- 저장소 관례대로 정하면 되는 사소한 것(문구, 간격, 이름).
- 읽을 수 없는 외부 자료(디자인 도구 등) 그 자체. 그 자료 없이는 정할 수 없는 결정이 있을 때만 그 결정을 적는다.
`;
}

function implementRules(gates: Gate[], branchPrefix: string): string {
  const prefix = branchPrefix === '' ? '' : ` 프로그램이 앞에 "${branchPrefix}"를 붙이므로 branch에는 넣지 않는다.`;
  return `구현 규칙:
- 이슈가 요구하는 것만 바꾼다. 이슈와 관계없는 파일은 고치지 않는다.
- 바꾼 부분과 관련된 테스트만 돌려 확인한다. 끝나면 프로그램이 아래 게이트를 모두 돌리고, 실패하면 따로 고친다.
${gateOrder(gates)}
- 바꾸지 않은 부분의 테스트가 실패하면 원인을 쫓지 않는다. 원래부터 실패하거나 흔들리는 테스트일 수 있다.
- 의존성(node_modules 등)이나 환경 파일(.env 등)이 없으면 직접 만들거나 복사하지 말고 undecided에 적는다.
- ${deniedRule()} 커밋, 브랜치, PR은 프로그램이 만든다.
- 패키지 설치가 필요하면 설치하지 말고 undecided에 적는다.

${OUTPUT_RULES}${prefix}`;
}

/** 질문 확인을 마친 같은 세션에 구현을 맡긴다. */
export function implementPrompt(gates: Gate[], branchPrefix: string): string {
  return `확인할 결정이 없다. 이제 이슈를 구현하라.

${implementRules(gates, branchPrefix)}
`;
}

export function answerPrompt(comments: IssueComment[], gates: Gate[], branchPrefix: string): string {
  const answers = comments.map((comment) => `@${comment.author}:\n${fenced(comment.body, 'markdown')}`).join('\n\n');
  return `이슈에 새 코멘트가 달렸다. 앞서 undecided로 남긴 결정에 대한 답이다.

${answers}

답에 따라 구현하고 같은 형식의 JSON을 낸다. 답이 정하지 않은 결정이 남았으면 undecided에 다시 적는다.

${implementRules(gates, branchPrefix)}
`;
}

export function revisePrompt(issues: ReviewIssue[]): string {
  const list = issues.map((issue) => `- ${describeIssue(issue)}`).join('\n');
  return `리뷰어가 수정을 요청했다. 아래 지적을 고친다.

${list}

지적과 관계없는 파일은 고치지 않는다. 고친 부분과 관련된 테스트만 돌려 확인하고, 같은 형식의 JSON을 다시 낸다.
브랜치 이름과 제목은 바꿀 까닭이 없으면 그대로 둔다.
`;
}

export function renamePrompt(problems: string[]): string {
  return `마지막 JSON에 문제가 있다.

${problems.map((problem) => `- ${problem}`).join('\n')}

파일은 더 고치지 말고, 문제를 고친 JSON만 다시 낸다.
`;
}
