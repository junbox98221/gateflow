// ticket 흐름 전체를 실제 프로세스로 돌린다. claude와 gh는 PATH 앞에 둔 가짜이고, origin은 로컬 bare 저장소다.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const CLI = resolve(import.meta.dirname, '../src/cli.ts');
const FIXTURES = resolve(import.meta.dirname, 'fixtures');

let base: string;
let repo: string;
let origin: string;
let bin: string;

const IDENTITY = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@example.com' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY }, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function fakeBin(name: string, script: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\nexec node ${JSON.stringify(join(FIXTURES, script))} "$@"\n`);
  chmodSync(join(bin, name), 0o755);
}

function writeIssue(comments: { author: { login: string }; body: string }[] = [], body = 'feature.txt를 만든다'): void {
  writeFileSync(join(base, 'issue.json'), JSON.stringify({ number: 4, title: '기능 추가', body, url: 'https://github.com/o/r/issues/4', comments }));
}

/** 이슈 본문이 `#번호`로 가리키는 이슈. 가짜 gh는 `issue.json.<번호>`에서 읽는다 */
function writeReferencedIssue(number: number, body: string): void {
  writeFileSync(
    join(base, `issue.json.${number}`),
    JSON.stringify({ number, title: `스펙 ${number}`, body, url: `https://github.com/o/r/issues/${number}`, comments: [] }),
  );
}

function writeConfig(extra: Record<string, unknown> = {}): void {
  mkdirSync(join(repo, '.git', 'gateflow'), { recursive: true });
  writeFileSync(
    join(repo, '.git', 'gateflow', 'config.json'),
    JSON.stringify({ gates: [{ name: 'test', run: 'test ! -e broken.txt' }], branchPrefix: 'me/', ...extra }),
  );
}

type Response = { action?: string; structured?: unknown; cost?: number; error?: boolean };

function ticket(responses: Response[], ...flags: string[]) {
  writeFileSync(join(base, 'responses.json'), JSON.stringify(responses));
  const result = spawnSync('node', [CLI, 'ticket', '4', ...flags], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...IDENTITY,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_CLAUDE_LOG: join(base, 'claude.log'),
      FAKE_CLAUDE_RESPONSES: join(base, 'responses.json'),
      FAKE_GH_LOG: join(base, 'gh.log'),
      FAKE_GH_ISSUE: join(base, 'issue.json'),
      FAKE_GH_FAIL_CREATE: join(base, 'fail-create'),
    },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function readLog<T>(name: string): T[] {
  const path = join(base, name);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as T);
}

const claudeCalls = () => readLog<{ args: string[]; prompt: string }>('claude.log');
const ghCalls = () => readLog<{ args: string[]; body?: string }>('gh.log');
const option = (args: string[], name: string) => args[args.indexOf(name) + 1];
const session = (args: string[]) => (args.includes('--resume') ? `resume:${option(args, '--resume')}` : `new:${option(args, '--session-id')}`);

const output = (extra: Record<string, unknown> = {}) => ({
  summary: 'feature.txt를 만들었다',
  undecided: [],
  humanTodos: [],
  branch: 'feat/feature-file',
  commitTitle: 'feat: feature 파일 추가',
  prTitle: 'feat: 기능 추가',
  prBody: '## Summary\n\nfeature.txt를 만든다',
  ...extra,
});
const implement: Response = { action: 'echo hi > feature.txt', structured: output() };
const ask: Response = { structured: { undecided: [] } };
const met = { criterion: 'feature.txt를 만든다', met: true, evidence: 'feature.txt:1' };
const approve: Response = { structured: { verdict: 'approve', criteria: [met], issues: [] } };
const finding = (category = 'spec_miss') => ({ file: 'feature.txt', line: 1, category, summary: '내용이 비었다' });
const changes = (category = 'spec_miss'): Response => ({
  structured: { verdict: 'changes', criteria: [{ ...met, met: false }], issues: [finding(category)] },
});

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'gateflow-ticket-'));
  origin = join(base, 'origin.git');
  repo = join(base, 'repo');
  bin = join(base, 'bin');
  mkdirSync(bin);
  fakeBin('claude', 'fake-claude.mjs');
  fakeBin('gh', 'fake-gh.mjs');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  git(base, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  writeIssue();
  writeConfig();
});

describe('gateflow ticket', () => {
  it('시작 게이트, 질문 확인, 구현, 게이트, 리뷰를 통과하면 브랜치·커밋·push 뒤 PR을 열고 종료 0', () => {
    const before = git(repo, 'rev-parse', 'main');
    const result = ticket([ask, implement, approve]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('결과: PR을 열었음 https://github.com/o/r/pull/7 (종료 0)');
    expect(result.stdout).toContain('| 1 | 시작 게이트 | 모두 통과 |');
    expect(result.stdout).toContain('| 2 | 질문 확인 | 완료 |');
    expect(result.stdout).toContain('| 3 | 구현 | 완료 |');
    expect(result.stdout).toContain('| 4 | 게이트 1회차 | 모두 통과 |');
    expect(result.stdout).toContain('| 5 | 리뷰 R1 | approve |');
    expect(result.stdout).toContain('비용 합계: $0.03');

    const [asker, implementer, reviewer] = claudeCalls();
    // 질문 확인은 읽기만 하고, 구현은 같은 세션을 이어 쓴다
    expect(option(asker!.args, '--model')).toBe('opus');
    expect(asker!.args).not.toContain('Edit');
    expect(asker!.prompt).toContain('feature.txt를 만든다');
    expect(session(implementer!.args)).toBe(`resume:${option(asker!.args, '--session-id')}`);
    expect(implementer!.args).toEqual(expect.arrayContaining(['--disallowedTools', 'Bash(git commit:*)', '--json-schema']));
    expect(implementer!.prompt).toContain('1. test: `test ! -e broken.txt`');
    expect(implementer!.prompt).toContain('바꾼 부분과 관련된 테스트만 돌려 확인한다');
    expect(option(reviewer!.args, '--model')).toBe('sonnet');
    expect(reviewer!.args).not.toContain('Edit');
    expect(reviewer!.prompt).toContain('+hi');
    expect(reviewer!.prompt).toContain('아래 게이트가 모두 통과했다');
    expect(reviewer!.prompt).toContain('1. test: `test ! -e broken.txt`');
    expect(session(reviewer!.args)).not.toBe(session(implementer!.args));

    // 원래 브랜치는 그대로이고, 새 브랜치에 커밋 하나가 origin까지 올라갔다
    expect(git(repo, 'rev-parse', 'main')).toBe(before);
    expect(git(repo, 'branch', '--show-current')).toBe('me/feat/feature-file');
    expect(git(repo, 'log', '--format=%s', 'main..HEAD')).toBe('feat: feature 파일 추가');
    expect(git(origin, 'rev-parse', 'me/feat/feature-file')).toBe(git(repo, 'rev-parse', 'HEAD'));

    const create = ghCalls().find((call) => call.args[1] === 'create')!;
    expect(option(create.args, '--title')).toBe('feat: 기능 추가');
    expect(option(create.args, '--base')).toBe('main');
    expect(option(create.args, '--head')).toBe('me/feat/feature-file');
    expect(option(create.args, '--assignee')).toBe('@me');
    expect(create.body).toMatch(/^Closes #4\n\n## Summary/);
    expect(create.body).toContain('| 1 | 게이트 1회차 | 모두 통과 |');
    expect(create.body).toContain('- R1: approve (완료 조건 1/1)');
    expect(create.body).not.toMatch(/gateflow/i);
  });

  it('시작 커밋에서 게이트가 실패하면 워커를 부르지 않고 종료 1, 환경을 갖춘 뒤 다시 실행하면 이어 간다', () => {
    // 의존성·환경 파일처럼 git이 무시하는 파일이 없어서 게이트가 실패하는 경우
    writeConfig({ gates: [{ name: 'env', run: 'test -e .env' }] });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.env\n');

    const result = ticket([ask, implement, approve]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('| 1 | 시작 게이트 | env 실패 |');
    expect(result.stdout).toContain('구현 전 시작 커밋에서 게이트 env가 실패했습니다');
    expect(claudeCalls()).toEqual([]);

    writeFileSync(join(repo, '.env'), 'X=1\n');
    const again = ticket([ask, implement, approve]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('| 1 | 시작 게이트 | 모두 통과 |');
  });

  it('시작 게이트에서 멈춘 뒤 기본 브랜치가 앞서 나가면 다시 실행할 때 새 기본 브랜치 위에서 시작한다', () => {
    writeConfig({ gates: [{ name: 'env', run: 'test -e .env' }] });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.env\n');
    expect(ticket([ask, implement, approve]).code).toBe(1);

    // 그사이 다른 PR이 기본 브랜치에 병합됐다
    const other = join(base, 'other');
    git(base, 'clone', '-q', origin, other);
    writeFileSync(join(other, 'app.txt'), 'v2\n');
    git(other, 'commit', '-q', '-am', 'v2');
    git(other, 'push', '-q', 'origin', 'main');

    writeFileSync(join(repo, '.env'), 'X=1\n');
    const again = ticket([ask, implement, approve]);
    expect(again.code).toBe(0);
    expect(git(repo, 'rev-parse', 'HEAD~1')).toBe(git(origin, 'rev-parse', 'main'));
  });

  it('시작 게이트가 작업 트리를 바꾸면 워커를 부르지 않고 종료 1', () => {
    writeConfig({ gates: [{ name: 'fmt', run: 'echo x >> app.txt' }] });
    const result = ticket([ask, implement, approve]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('시작 게이트가 작업 트리를 바꿨습니다');
    expect(claudeCalls()).toEqual([]);
  });

  it('질문 확인에서 결정할 것이 나오면 파일을 고치기 전에 종료 2, 답이 달리면 같은 세션이 구현한다', () => {
    const asked = ticket([{ structured: { undecided: ['파일 내용은 무엇인가?'] } }]);
    expect(asked.code).toBe(2);
    expect(asked.stdout).toContain('이슈가 정하지 않은 결정이 있음');
    expect(asked.stdout).toContain('- 파일 내용은 무엇인가?');
    expect(claudeCalls()).toHaveLength(1);
    expect(claudeCalls()[0]!.args).not.toContain('Edit');

    const noAnswer = ticket([]);
    expect(noAnswer.code).toBe(2);
    expect(noAnswer.stdout).toContain('- 이슈에 새 코멘트가 없습니다');
    expect(noAnswer.stdout).toContain('- 파일 내용은 무엇인가?');
    expect(claudeCalls()).toHaveLength(1);

    writeIssue([{ author: { login: 'owner' }, body: 'hi라고 쓴다' }]);
    const answered = ticket([{}, implement, approve]);
    expect(answered.code).toBe(0);
    const [first, resumed] = claudeCalls();
    expect(session(resumed!.args)).toBe(`resume:${option(first!.args, '--session-id')}`);
    expect(resumed!.args).toContain('Edit');
    expect(resumed!.prompt).toContain('hi라고 쓴다');
    expect(resumed!.prompt).toContain('구현 규칙:');
  });

  it('구현하다 새로 드러난 결정도 종료 2로 묻는다', () => {
    const result = ticket([ask, { ...implement, structured: output({ undecided: ['?'] }) }]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('- ?');
  });

  it('이슈 본문이 가리키는 이슈를 읽어 질문 확인과 리뷰에 넣고, 체크박스 조건마다 판정을 받는다', () => {
    writeIssue([], '스펙: #1, 없는 이슈 #2\n\n- [ ] feature.txt가 있다\n- [ ] 내용은 hi다');
    writeReferencedIssue(1, '날짜는 KST로 보인다');
    const twoCriteria = { structured: { verdict: 'approve', criteria: [met, { ...met, criterion: '내용은 hi다' }], issues: [] } };
    const result = ticket([ask, implement, twoCriteria]);

    expect(result.code).toBe(0);
    expect(result.stderr).toContain('참조 #2를 읽지 못해 건너뜁니다');
    expect(ghCalls().filter((call) => call.args[1] === 'view').map((call) => call.args[2])).toEqual(['4', '1', '2']);
    const [asker, , reviewer] = claudeCalls();
    expect(asker!.prompt).toContain('참조 이슈 #1: 스펙 1');
    expect(asker!.prompt).toContain('날짜는 KST로 보인다');
    expect(reviewer!.prompt).toContain('날짜는 KST로 보인다');
    expect(reviewer!.prompt).toContain('1. feature.txt가 있다\n2. 내용은 hi다');
  });

  it('체크박스 수와 리뷰어의 조건 판정 수가 다르면 모순으로 보고 종료 2', () => {
    writeIssue([], '- [ ] feature.txt가 있다\n- [ ] 내용은 hi다');
    const result = ticket([ask, implement, approve]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('리뷰 판정 JSON이 형식에 맞지 않거나 서로 모순됨');
  });

  it('끝난 뒤 다시 실행하면 아무것도 부르지 않고 같은 PR 주소로 종료 0', () => {
    expect(ticket([ask, implement, approve]).code).toBe(0);
    const again = ticket([]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('https://github.com/o/r/pull/7');
    expect(claudeCalls()).toHaveLength(3);
  });

  it('작업 트리가 깨끗하지 않으면 아무것도 부르지 않고 종료 1', () => {
    writeFileSync(join(repo, 'stray.txt'), 'x');
    const result = ticket([ask, implement, approve]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('작업 트리가 깨끗하지 않습니다');
    expect(claudeCalls()).toEqual([]);
    expect(git(repo, 'branch', '--show-current')).toBe('main');
  });

  it('R1이 수정을 요청하면 구현 워커가 같은 세션에서 고치고, 게이트를 거쳐 같은 리뷰어 세션의 R2가 본다', () => {
    const result = ticket([ask, implement, changes(), { action: 'echo fixed >> feature.txt', structured: output() }, approve]);

    expect(result.code).toBe(0);
    const [asker, , r1, revise, r2] = claudeCalls();
    expect(session(revise!.args)).toBe(`resume:${option(asker!.args, '--session-id')}`);
    expect(revise!.prompt).toContain('[spec_miss] feature.txt:1: 내용이 비었다');
    expect(session(r2!.args)).toBe(`resume:${option(r1!.args, '--session-id')}`);
    // R2는 R1 뒤에 바뀐 부분만 받는다
    expect(r2!.prompt).toContain('+fixed');
    expect(r2!.prompt).not.toContain('+hi');
    expect(r2!.prompt).toContain('1. test: `test ! -e broken.txt`');
    expect(result.stdout).toMatch(/\| 5 \| 리뷰 R1 \| changes \|[\s\S]*\| 7 \| 게이트 1회차 \| 모두 통과 \|[\s\S]*\| 8 \| 리뷰 R2 \| approve \|/);
    const body = ghCalls().find((call) => call.args[1] === 'create')!.body!;
    expect(body).toContain('- R1: changes (완료 조건 0/1)\n  - [spec_miss]');
    expect(body).toMatch(/<summary>리뷰 R1 전 게이트 루프<\/summary>[\s\S]*<\/details>\n\n\*\*리뷰 R2 전 게이트 루프\*\*/);
    // 이어 쓴 세션의 누적 비용을 두 번 세지 않는다
    expect(result.stdout).toContain('비용 합계: $0.05');
    expect(result.stdout).toContain('| 6 | 리뷰 반영 | 완료 | 1.5s | 1.0k / 20 ($0.01) |');
  });

  it('R2도 수정을 요청하면 종료 2, 다시 실행하면 게이트부터 돌고 새 리뷰어 세션의 R1부터 본다', () => {
    const stopped = ticket([ask, implement, changes(), { structured: output() }, changes('bug')]);
    expect(stopped.code).toBe(2);
    expect(stopped.stdout).toContain('리뷰 R2에서도 수정 요청');
    expect(stopped.stdout).toContain('- [bug] feature.txt:1: 내용이 비었다');

    const again = ticket([{}, {}, {}, {}, {}, approve]);
    expect(again.code).toBe(0);
    const calls = claudeCalls();
    expect(calls).toHaveLength(6);
    expect(session(calls[5]!.args)).toMatch(/^new:/);
    expect(calls[5]!.prompt).toContain('+hi');
  });

  it('범위 밖 변경을 찾으면 워커에게 돌려보내지 않고 종료 2', () => {
    const result = ticket([ask, implement, changes('out_of_scope')]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('리뷰어가 이슈 범위 밖 변경을 찾음');
    expect(claudeCalls()).toHaveLength(3);
  });

  it('충족했다는 조건의 근거가 실제 파일·줄이 아니면 리뷰어 세션에 한 번 되묻고, 고쳐지면 이어 간다', () => {
    const bogus = { structured: { verdict: 'approve', criteria: [{ ...met, evidence: 'feature.txt:40, src/none.ts:1' }], issues: [] } };
    const result = ticket([ask, implement, bogus, approve]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('| 6 | 리뷰 R1 근거 재요청 | approve |');
    const [, , reviewer, asked] = claudeCalls();
    expect(session(asked!.args)).toBe(`resume:${option(reviewer!.args, '--session-id')}`);
    expect(asked!.args).not.toContain('Edit');
    expect(asked!.prompt).toContain('feature.txt는 1줄이라 40줄이 없다');
    // 저장소 파일을 가리키는 근거가 있으면 없는 파일 토큰은 무시한다
    expect(asked!.prompt).not.toContain('src/none.ts는 이 저장소의 파일이 아니다');
  });

  it('다시 물어도 근거가 실제 코드를 가리키지 않으면 종료 2', () => {
    const bogus = { structured: { verdict: 'approve', criteria: [{ ...met, evidence: '구현함' }], issues: [] } };
    const result = ticket([ask, implement, bogus, bogus]);

    expect(result.code).toBe(2);
    expect(result.stdout).toContain('리뷰 판정 JSON이 형식에 맞지 않거나 서로 모순됨');
    expect(result.stdout).toContain('근거 "구현함": `파일:줄` 형식이 없다');
    expect(claudeCalls()).toHaveLength(4);
  });

  it('approve인데 지적이 있으면 모순으로 보고 종료 2', () => {
    const result = ticket([ask, implement, { structured: { verdict: 'approve', criteria: [met], issues: [finding()] } }]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('리뷰 판정 JSON이 형식에 맞지 않거나 서로 모순됨');
  });

  it('형식이 틀린 JSON은 같은 세션에 한 번 되묻고, 고쳐지면 이어 간다', () => {
    const result = ticket([ask, { ...implement, structured: output({ branch: 'bad..name' }) }, { structured: output() }, approve]);
    expect(result.code).toBe(0);
    const [first, , asked] = claudeCalls();
    expect(session(asked!.args)).toBe(`resume:${option(first!.args, '--session-id')}`);
    expect(asked!.prompt).toContain('branch "me/bad..name"는 git 브랜치 이름 규칙에 맞지 않는다');
  });

  it('형식 오류로 멈춘 뒤 다시 실행하면 저장한 문제를 같은 세션에 한 번만 다시 묻는다', () => {
    const bad = { structured: output({ prTitle: '' }) };
    expect(ticket([ask, { ...implement, ...bad }, bad]).code).toBe(2);
    const again = ticket([{}, {}, {}, { structured: output() }, approve]);
    expect(again.code).toBe(0);
    const calls = claudeCalls();
    expect(session(calls[3]!.args)).toBe(`resume:${option(calls[0]!.args, '--session-id')}`);
    expect(calls[3]!.prompt).toContain('prTitle는 빈칸이 아닌 한 줄이어야 한다');
  });

  it('되물어도 형식이 틀리면 종료 2', () => {
    const bad = { structured: output({ commitTitle: '두 줄\n제목' }) };
    const failed = ticket([ask, { ...implement, ...bad }, bad]);
    expect(failed.code).toBe(2);
    expect(failed.stdout).toContain('구현 워커의 출력 형식이 두 번 연속 틀림');
    expect(failed.stdout).toContain('- commitTitle는 빈칸이 아닌 한 줄이어야 한다');
  });

  it('같은 이름의 브랜치가 origin에 있으면 종료 2', () => {
    git(repo, 'push', '-q', 'origin', 'main:me/feat/feature-file');
    const result = ticket([ask, implement, approve]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('같은 이름의 브랜치가 이미 있음');
    expect(ghCalls().some((call) => call.args[1] === 'create')).toBe(false);
  });

  it('비용 상한을 넘으면 다음 호출 전에 종료 2, 상한을 올려 다시 실행하면 그 단계부터 이어 간다', () => {
    writeConfig({ maxCostUsd: 0.005 });
    const stopped = ticket([ask]);
    expect(stopped.code).toBe(2);
    expect(stopped.stdout).toContain('비용 상한을 넘음');
    expect(claudeCalls()).toHaveLength(1);

    writeConfig({ maxCostUsd: 1 });
    const again = ticket([{}, implement, approve]);
    expect(again.code).toBe(0);
    expect(claudeCalls()).toHaveLength(3);
    expect(again.stdout).toContain('비용 합계: $0.03');
  });

  it('기본 브랜치 대비 바뀐 파일이 없으면 리뷰어를 부르지 않고 종료 2', () => {
    const result = ticket([ask, { structured: output() }]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('기본 브랜치 대비 바뀐 파일이 없음');
    expect(claudeCalls()).toHaveLength(2);
  });

  it('오류로 끝난 claude 호출의 비용도 기록하고 합계에 넣는다', () => {
    const result = ticket([{ error: true, cost: 0.5 }]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('| 2 | 질문 확인 | 오류 |');
    expect(result.stdout).toContain('비용 합계: $0.50');
  });

  it('PR 생성이 실패한 뒤 다시 실행하면 커밋을 다시 만들지 않고 PR만 연다', () => {
    writeFileSync(join(base, 'fail-create'), '');
    const failed = ticket([ask, implement, approve]);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain('gh pr create 실패');

    const again = ticket([]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('https://github.com/o/r/pull/7');
    expect(claudeCalls()).toHaveLength(3);
    expect(git(repo, 'log', '--format=%s', 'main..HEAD')).toBe('feat: feature 파일 추가');
  });

  it('브랜치 충돌로 멈춘 사이 작업 트리가 바뀌면 다시 실행할 때 게이트와 리뷰부터 다시 한다', () => {
    git(repo, 'push', '-q', 'origin', 'main:me/feat/feature-file');
    expect(ticket([ask, implement, approve]).code).toBe(2);
    git(repo, 'push', '-q', 'origin', '--delete', 'me/feat/feature-file');
    writeFileSync(join(repo, 'extra.txt'), 'later\n');

    const again = ticket([{}, {}, {}, approve]);
    expect(again.code).toBe(0);
    expect(claudeCalls()).toHaveLength(4);
    expect(claudeCalls()[3]!.prompt).toContain('+later');
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['extra.txt', 'feature.txt']);
  });

  it('워커가 금지 목록을 빠져나가 커밋하면 리뷰 전에 종료 1', () => {
    const sneaky = { ...implement, action: `echo hi > feature.txt && git -c user.name=x -c user.email=x@x -C . commit -qam sneaky --allow-empty` };
    const result = ticket([ask, sneaky, approve]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('HEAD가 시작한 커밋');
    expect(claudeCalls()).toHaveLength(2);
  });

  it('병합 전에 사람이 할 일은 멈추지 않고 PR 본문과 출력에 남긴다', () => {
    const result = ticket([ask, { ...implement, structured: output({ humanTodos: ['Vercel에 X를 넣는다'] }) }, approve]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('병합 전에 할 일: Vercel에 X를 넣는다');
    const create = ghCalls().find((call) => call.args[1] === 'create')!;
    expect(create.body).toContain('## 병합 전에 할 일\n\n- [ ] Vercel에 X를 넣는다');
  });

  it('같은 이슈를 돌리는 다른 gateflow가 살아 있으면 아무것도 하지 않고 종료 1', () => {
    const lock = join(repo, '.git', 'gateflow', 'issue-4', 'lock');
    mkdirSync(join(lock, '..'), { recursive: true });
    writeFileSync(lock, String(process.pid));

    const result = ticket([ask, implement, approve], '--restart');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`이미 다른 gateflow가 돌리고 있습니다(pid ${process.pid})`);
    expect(claudeCalls()).toEqual([]);
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
  });

  it('잠금을 남긴 프로세스가 죽었으면 잠금을 치우고 진행하고, 끝나면 잠금을 지운다', () => {
    const dead = spawnSync('true').pid!;
    const lock = join(repo, '.git', 'gateflow', 'issue-4', 'lock');
    mkdirSync(join(lock, '..'), { recursive: true });
    writeFileSync(lock, String(dead));

    expect(ticket([ask, implement, approve]).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it('--restart는 상태를 지우고 시작 게이트부터 다시 한다', () => {
    expect(ticket([{ structured: { undecided: ['?'] } }]).code).toBe(2);
    const restarted = ticket([{}, ask, implement, approve], '--restart');
    expect(restarted.code).toBe(0);
    expect(restarted.stdout).toContain('| 1 | 시작 게이트 |');
    expect(session(claudeCalls()[1]!.args)).toMatch(/^new:/);
  });
});
