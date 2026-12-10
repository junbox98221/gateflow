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

function writeIssue(comments: { author: { login: string }; body: string }[] = []): void {
  writeFileSync(
    join(base, 'issue.json'),
    JSON.stringify({ number: 4, title: '기능 추가', body: 'feature.txt를 만든다', url: 'https://github.com/o/r/issues/4', comments }),
  );
}

function writeConfig(extra: Record<string, unknown> = {}): void {
  mkdirSync(join(repo, '.git', 'gateflow'), { recursive: true });
  writeFileSync(
    join(repo, '.git', 'gateflow', 'config.json'),
    JSON.stringify({ gates: [{ name: 'test', run: 'test -f feature.txt' }], branchPrefix: 'me/', ...extra }),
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
  branch: 'feat/feature-file',
  commitTitle: 'feat: feature 파일 추가',
  prTitle: 'feat: feature 파일 추가',
  prBody: '## Summary\n\nfeature.txt를 만든다',
  ...extra,
});
const implement: Response = { action: 'echo hi > feature.txt', structured: output() };
const approve: Response = { structured: { verdict: 'approve', issues: [] } };
const finding = (category = 'spec_miss') => ({ file: 'feature.txt', line: 1, category, summary: '내용이 비었다' });
const changes = (category = 'spec_miss'): Response => ({ structured: { verdict: 'changes', issues: [finding(category)] } });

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
  it('구현, 게이트, 리뷰를 통과하면 브랜치·커밋·push 뒤 PR을 열고 종료 0', () => {
    const before = git(repo, 'rev-parse', 'main');
    const result = ticket([implement, approve]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('결과: PR을 열었음 https://github.com/o/r/pull/7 (종료 0)');
    expect(result.stdout).toContain('| 1 | 구현 | 완료 |');
    expect(result.stdout).toContain('| 2 | 게이트 1회차 | 모두 통과 |');
    expect(result.stdout).toContain('| 3 | 리뷰 R1 | approve |');
    expect(result.stdout).toContain('비용 합계: $0.02');

    const [implementer, reviewer] = claudeCalls();
    expect(option(implementer!.args, '--model')).toBe('opus');
    expect(implementer!.args).toEqual(expect.arrayContaining(['--disallowedTools', 'Bash(git commit:*)', '--json-schema']));
    expect(implementer!.prompt).toContain('feature.txt를 만든다');
    expect(implementer!.prompt).toContain('1. test: `test -f feature.txt`');
    expect(option(reviewer!.args, '--model')).toBe('sonnet');
    expect(reviewer!.args).not.toContain('Edit');
    expect(reviewer!.prompt).toContain('+hi');
    expect(session(reviewer!.args)).not.toBe(session(implementer!.args));

    // 원래 브랜치는 그대로이고, 새 브랜치에 커밋 하나가 origin까지 올라갔다
    expect(git(repo, 'rev-parse', 'main')).toBe(before);
    expect(git(repo, 'branch', '--show-current')).toBe('me/feat/feature-file');
    expect(git(repo, 'log', '--format=%s', 'main..HEAD')).toBe('feat: feature 파일 추가');
    expect(git(origin, 'rev-parse', 'me/feat/feature-file')).toBe(git(repo, 'rev-parse', 'HEAD'));

    const create = ghCalls().find((call) => call.args[1] === 'create')!;
    expect(option(create.args, '--title')).toBe('feat: feature 파일 추가');
    expect(option(create.args, '--base')).toBe('main');
    expect(option(create.args, '--head')).toBe('me/feat/feature-file');
    expect(option(create.args, '--assignee')).toBe('@me');
    expect(create.body).toMatch(/^Closes #4\n\n## Summary/);
    expect(create.body).toContain('| 1 | 게이트 1회차 | 모두 통과 |');
    expect(create.body).toContain('- R1: approve');
    expect(create.body).not.toMatch(/gateflow/i);
  });

  it('끝난 뒤 다시 실행하면 아무것도 부르지 않고 같은 PR 주소로 종료 0', () => {
    expect(ticket([implement, approve]).code).toBe(0);
    const again = ticket([]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('https://github.com/o/r/pull/7');
    expect(claudeCalls()).toHaveLength(2);
  });

  it('작업 트리가 깨끗하지 않으면 아무것도 부르지 않고 종료 1', () => {
    writeFileSync(join(repo, 'stray.txt'), 'x');
    const result = ticket([implement, approve]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('작업 트리가 깨끗하지 않습니다');
    expect(claudeCalls()).toEqual([]);
    expect(git(repo, 'branch', '--show-current')).toBe('main');
  });

  it('undecided면 질문을 보이고 종료 2, 새 코멘트가 달리면 같은 세션에 넘겨 이어 간다', () => {
    const asked = ticket([{ structured: output({ undecided: ['파일 내용은 무엇인가?'] }) }]);
    expect(asked.code).toBe(2);
    expect(asked.stdout).toContain('이슈가 정하지 않은 결정이 있음');
    expect(asked.stdout).toContain('- 파일 내용은 무엇인가?');

    const noAnswer = ticket([]);
    expect(noAnswer.code).toBe(2);
    expect(noAnswer.stdout).toContain('- 이슈에 새 코멘트가 없습니다');
    expect(claudeCalls()).toHaveLength(1);

    writeIssue([{ author: { login: 'owner' }, body: 'hi라고 쓴다' }]);
    const answered = ticket([{}, implement, approve]);
    expect(answered.code).toBe(0);
    const [first, resumed] = claudeCalls();
    expect(session(resumed!.args)).toBe(`resume:${option(first!.args, '--session-id')}`);
    expect(resumed!.prompt).toContain('hi라고 쓴다');
  });

  it('R1이 수정을 요청하면 구현 워커가 같은 세션에서 고치고, 게이트를 거쳐 같은 리뷰어 세션의 R2가 본다', () => {
    const result = ticket([implement, changes(), { action: 'echo fixed >> feature.txt', structured: output() }, approve]);

    expect(result.code).toBe(0);
    const [implementer, r1, revise, r2] = claudeCalls();
    expect(session(revise!.args)).toBe(`resume:${option(implementer!.args, '--session-id')}`);
    expect(revise!.prompt).toContain('[spec_miss] feature.txt:1: 내용이 비었다');
    expect(session(r2!.args)).toBe(`resume:${option(r1!.args, '--session-id')}`);
    // R2는 R1 뒤에 바뀐 부분만 받는다
    expect(r2!.prompt).toContain('+fixed');
    expect(r2!.prompt).not.toContain('+hi');
    expect(result.stdout).toMatch(/\| 3 \| 리뷰 R1 \| changes \|[\s\S]*\| 5 \| 게이트 1회차 \| 모두 통과 \|[\s\S]*\| 6 \| 리뷰 R2 \| approve \|/);
    expect(ghCalls().find((call) => call.args[1] === 'create')!.body).toContain('- R1: changes\n  - [spec_miss]');
    // 이어 쓴 세션의 누적 비용을 두 번 세지 않는다
    expect(result.stdout).toContain('비용 합계: $0.04');
    expect(result.stdout).toContain('| 4 | 리뷰 반영 | 완료 | 1.5s | 1.0k / 20 ($0.01) |');
  });

  it('R2도 수정을 요청하면 종료 2, 다시 실행하면 게이트부터 돌고 새 리뷰어 세션의 R1부터 본다', () => {
    const stopped = ticket([implement, changes(), { structured: output() }, changes('bug')]);
    expect(stopped.code).toBe(2);
    expect(stopped.stdout).toContain('리뷰 R2에서도 수정 요청');
    expect(stopped.stdout).toContain('- [bug] feature.txt:1: 내용이 비었다');

    const again = ticket([{}, {}, {}, {}, approve]);
    expect(again.code).toBe(0);
    const calls = claudeCalls();
    expect(calls).toHaveLength(5);
    expect(session(calls[4]!.args)).toMatch(/^new:/);
    expect(calls[4]!.prompt).toContain('+hi');
  });

  it('범위 밖 변경을 찾으면 워커에게 돌려보내지 않고 종료 2', () => {
    const result = ticket([implement, changes('out_of_scope')]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('리뷰어가 이슈 범위 밖 변경을 찾음');
    expect(claudeCalls()).toHaveLength(2);
  });

  it('approve인데 지적이 있으면 모순으로 보고 종료 2', () => {
    const result = ticket([implement, { structured: { verdict: 'approve', issues: [finding()] } }]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('리뷰 판정 JSON이 형식에 맞지 않거나 서로 모순됨');
  });

  it('형식이 틀린 JSON은 같은 세션에 한 번 되묻고, 고쳐지면 이어 간다', () => {
    const result = ticket([{ ...implement, structured: output({ branch: 'bad..name' }) }, { structured: output() }, approve]);
    expect(result.code).toBe(0);
    const [first, asked] = claudeCalls();
    expect(session(asked!.args)).toBe(`resume:${option(first!.args, '--session-id')}`);
    expect(asked!.prompt).toContain('branch "me/bad..name"는 git 브랜치 이름 규칙에 맞지 않는다');
  });

  it('형식 오류로 멈춘 뒤 다시 실행하면 저장한 문제를 같은 세션에 한 번만 다시 묻는다', () => {
    const bad = { structured: output({ prTitle: '' }) };
    expect(ticket([{ ...implement, ...bad }, bad]).code).toBe(2);
    const again = ticket([{}, {}, { structured: output() }, approve]);
    expect(again.code).toBe(0);
    const calls = claudeCalls();
    expect(session(calls[2]!.args)).toBe(`resume:${option(calls[0]!.args, '--session-id')}`);
    expect(calls[2]!.prompt).toContain('prTitle는 빈칸이 아닌 한 줄이어야 한다');
  });

  it('되물어도 형식이 틀리면 종료 2', () => {
    const bad = { structured: output({ commitTitle: '두 줄\n제목' }) };
    const failed = ticket([{ ...implement, ...bad }, bad]);
    expect(failed.code).toBe(2);
    expect(failed.stdout).toContain('구현 워커의 출력 형식이 두 번 연속 틀림');
    expect(failed.stdout).toContain('- commitTitle는 빈칸이 아닌 한 줄이어야 한다');
  });

  it('같은 이름의 브랜치가 origin에 있으면 종료 2', () => {
    git(repo, 'push', '-q', 'origin', 'main:me/feat/feature-file');
    const result = ticket([implement, approve]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('같은 이름의 브랜치가 이미 있음');
    expect(ghCalls().some((call) => call.args[1] === 'create')).toBe(false);
  });

  it('비용 상한을 넘으면 다음 호출 전에 종료 2, 상한을 올려 다시 실행하면 그 단계부터 이어 간다', () => {
    writeConfig({ maxCostUsd: 0.005 });
    const stopped = ticket([implement]);
    expect(stopped.code).toBe(2);
    expect(stopped.stdout).toContain('비용 상한을 넘음');
    expect(claudeCalls()).toHaveLength(1);

    writeConfig({ maxCostUsd: 1 });
    const again = ticket([{}, approve]);
    expect(again.code).toBe(0);
    expect(claudeCalls()).toHaveLength(2);
    expect(again.stdout).toContain('비용 합계: $0.02');
  });

  it('기본 브랜치 대비 바뀐 파일이 없으면 리뷰어를 부르지 않고 종료 2', () => {
    writeConfig({ gates: [{ name: 'test', run: 'true' }] });
    const result = ticket([{ structured: output() }]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('기본 브랜치 대비 바뀐 파일이 없음');
    expect(claudeCalls()).toHaveLength(1);
  });

  it('오류로 끝난 claude 호출의 비용도 기록하고 합계에 넣는다', () => {
    const result = ticket([{ error: true, cost: 0.5 }]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('| 1 | 구현 | 오류 |');
    expect(result.stdout).toContain('비용 합계: $0.50');
  });

  it('PR 생성이 실패한 뒤 다시 실행하면 커밋을 다시 만들지 않고 PR만 연다', () => {
    writeFileSync(join(base, 'fail-create'), '');
    const failed = ticket([implement, approve]);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain('gh pr create 실패');

    const again = ticket([]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('https://github.com/o/r/pull/7');
    expect(claudeCalls()).toHaveLength(2);
    expect(git(repo, 'log', '--format=%s', 'main..HEAD')).toBe('feat: feature 파일 추가');
  });

  it('브랜치 충돌로 멈춘 사이 작업 트리가 바뀌면 다시 실행할 때 게이트와 리뷰부터 다시 한다', () => {
    git(repo, 'push', '-q', 'origin', 'main:me/feat/feature-file');
    expect(ticket([implement, approve]).code).toBe(2);
    git(repo, 'push', '-q', 'origin', '--delete', 'me/feat/feature-file');
    writeFileSync(join(repo, 'extra.txt'), 'later\n');

    const again = ticket([{}, {}, approve]);
    expect(again.code).toBe(0);
    expect(claudeCalls()).toHaveLength(3);
    expect(claudeCalls()[2]!.prompt).toContain('+later');
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['extra.txt', 'feature.txt']);
  });

  it('워커가 금지 목록을 빠져나가 커밋하면 리뷰 전에 종료 1', () => {
    const sneaky = { ...implement, action: `echo hi > feature.txt && git -c user.name=x -c user.email=x@x -C . commit -qam sneaky --allow-empty` };
    const result = ticket([sneaky, approve]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('HEAD가 시작한 커밋');
    expect(claudeCalls()).toHaveLength(1);
  });

  it('--restart는 상태를 지우고 구현부터 다시 시작한다', () => {
    expect(ticket([{ structured: output({ undecided: ['?'] }) }]).code).toBe(2);
    const restarted = ticket([{}, implement, approve], '--restart');
    expect(restarted.code).toBe(0);
    expect(session(claudeCalls()[1]!.args)).toMatch(/^new:/);
  });
});

