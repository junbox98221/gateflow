import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fenced } from './claude.ts';
import { GateflowError } from './config.ts';

const exec = promisify(execFile);

async function gh(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await exec('gh', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new GateflowError(`gh ${args.slice(0, 2).join(' ')} 실패: ${stderr || (error as Error).message}`);
  }
}

export type IssueComment = { author: string; body: string };
export type Issue = { number: number; title: string; body: string; url: string; comments: IssueComment[] };

export async function readIssue(cwd: string, number: number): Promise<Issue> {
  const raw = JSON.parse(await gh(['issue', 'view', String(number), '--json', 'number,title,body,url,comments'], cwd)) as {
    number: number;
    title: string;
    body: string;
    url: string;
    comments: { author?: { login?: string }; body: string }[];
  };
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body,
    url: raw.url,
    comments: raw.comments.map((comment) => ({ author: comment.author?.login ?? 'unknown', body: comment.body })),
  };
}

/** 이 브랜치에서 이미 만든 PR(닫히거나 머지된 것 포함). 다시 실행했을 때 PR을 두 번 만들지 않으려고 본다. */
export async function findPr(cwd: string, branch: string): Promise<string | null> {
  const prs = JSON.parse(await gh(['pr', 'list', '--head', branch, '--state', 'all', '--json', 'url'], cwd)) as { url: string }[];
  return prs[0]?.url ?? null;
}

export async function createPr(
  cwd: string,
  pr: { title: string; bodyPath: string; base: string; head: string },
): Promise<string> {
  const stdout = await gh(
    ['pr', 'create', '--title', pr.title, '--body-file', pr.bodyPath, '--base', pr.base, '--head', pr.head, '--assignee', '@me'],
    cwd,
  );
  const url = stdout.trim().split('\n').at(-1);
  if (!url) throw new GateflowError('gh pr create가 PR 주소를 출력하지 않았습니다');
  return url;
}

/** 참조 이슈는 이 개수까지만 읽는다. 본문이 이슈 목록을 길게 나열해도 프롬프트가 불어나지 않게 한다. */
export const MAX_REFERENCES = 5;

/**
 * 이슈 본문이 가리키는 같은 저장소의 이슈 번호. 스펙이나 부모 이슈를 `#1`처럼 적는 티켓이 많아서,
 * 워커가 `gh`를 쓰지 못해도 읽을 수 있게 프로그램이 한 단계만 따라간다.
 */
export function referencedIssues(body: string, self: number): number[] {
  const numbers = [...withoutCode(body).matchAll(/(?<![\w/&#])#(\d+)\b/g)].map((match) => Number(match[1]));
  return [...new Set(numbers)].filter((number) => number !== self && number > 0).slice(0, MAX_REFERENCES);
}

/** 펜스 코드 블록은 예시일 뿐이라 참조나 완료 조건으로 읽지 않는다 */
export function withoutFences(markdown: string): string {
  return markdown.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '');
}

/** 펜스 블록과 인라인 코드를 뺀다. 본문에 그냥 쓴 `#333` 같은 색상값은 거르지 못한다. */
function withoutCode(markdown: string): string {
  return withoutFences(markdown).replace(/`[^`\n]*`/g, '');
}

/** 참조 이슈는 본문만 넣는다. 코멘트까지 넣으면 스펙 이슈의 긴 토론이 프롬프트를 채운다. */
export function renderReferences(references: Issue[]): string {
  if (references.length === 0) return '';
  const blocks = references.map(
    (issue) => `참조 이슈 #${issue.number}: ${issue.title}\n${issue.url}\n${fenced(issue.body, 'markdown')}`,
  );
  return `\n\n이슈 본문이 가리키는 이슈(본문만):\n\n${blocks.join('\n\n')}`;
}

export function renderIssue(issue: Issue): string {
  const comments =
    issue.comments.length > 0
      ? issue.comments.map((comment) => `@${comment.author}:\n${fenced(comment.body, 'markdown')}`).join('\n\n')
      : '(없음)';
  return `이슈 #${issue.number}: ${issue.title}
${issue.url}

본문:
${fenced(issue.body, 'markdown')}

코멘트:
${comments}`;
}
