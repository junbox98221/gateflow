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
