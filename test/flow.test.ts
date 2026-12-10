// 흐름 전체를 실제 프로세스로 돌린다. claude는 PATH 앞에 둔 가짜로 바꾸고, 게이트는 셸 명령이다.
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const CLI = resolve(import.meta.dirname, '../src/cli.ts');
const FAKE_CLAUDE = resolve(import.meta.dirname, 'fixtures/fake-claude.mjs');

let base: string;
let repo: string;
let bin: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function writeConfig(config: unknown): void {
  mkdirSync(join(repo, '.git', 'gateflow'), { recursive: true });
  writeFileSync(join(repo, '.git', 'gateflow', 'config.json'), JSON.stringify(config));
}

function run(env: Record<string, string> = {}, cwd = repo) {
  const result = spawnSync('node', [CLI], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_LOG: join(base, 'claude.log'), ...env },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function claudeCalls(): { args: string[]; prompt: string }[] {
  const path = join(base, 'claude.log');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'gateflow-flow-'));
  repo = join(base, 'repo');
  bin = join(base, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec node ${JSON.stringify(FAKE_CLAUDE)} "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  // 구현을 마친 상태: 커밋하지 않은 변경이 하나 있다
  writeFileSync(join(repo, 'app.txt'), 'v2\n');
});

describe('gateflow 흐름', () => {
  it('모든 게이트가 통과하면 종료 0이고 수정 워커를 부르지 않는다', () => {
    writeConfig({ gates: [{ name: 'check', run: 'echo ok' }, { name: 'test', run: 'echo ok' }] });
    const result = run();
    expect(result.code).toBe(0);
    expect(claudeCalls()).toEqual([]);
    expect(result.stdout).toContain('| 1 | 게이트 1회차 | 모두 통과 |');
    expect(result.stdout).toContain('결과: 모든 게이트 통과 (종료 0)');
  });

  it('실패하면 뒤 게이트를 건너뛰고, 워커가 고치면 처음부터 다시 돌려 종료 0', () => {
    const marker = join(base, 'test-ran');
    writeConfig({
      gates: [
        { name: 'check', run: 'test -f fixed.txt || { echo "missing fixed.txt"; exit 1; }' },
        { name: 'test', run: `echo ran >> ${marker}` },
      ],
    });
    const result = run({ FAKE_CLAUDE_ACTION: 'echo ok > fixed.txt' });

    expect(result.code).toBe(0);
    // 1회차에는 check가 실패해 test가 돌지 않았고, 2회차에 한 번 돌았다
    expect(readFileSync(marker, 'utf8')).toBe('ran\n');
    const calls = claudeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(['--permission-mode', 'dontAsk', '--session-id']));
    expect(calls[0]!.args.join(' ')).not.toMatch(/dangerously|bypassPermissions/);
    expect(calls[0]!.prompt).toContain('실패한 게이트: check');
    expect(calls[0]!.prompt).toContain('missing fixed.txt');
    expect(calls[0]!.prompt).toContain('- app.txt');
    expect(calls[0]!.prompt).toMatch(/원문 로그: .*round-1-check\.log/);
    expect(result.stdout).toContain('| 2 | 수정 1회차 | 완료 | 1.5s | 1.0k / 20 ($0.01) |');
    expect(result.stdout).toContain('| 3 | 게이트 2회차 | 모두 통과 |');
    expect(result.stdout).toMatch(/수정 워커가 바꾼 파일\(자동으로 되돌리지 않음\):\n- fixed\.txt\ndiff: .*fix-1\.diff/);
    // 원복하지 않는다
    expect(readFileSync(join(repo, 'fixed.txt'), 'utf8')).toBe('ok\n');
  });

  it('수정 3회 뒤에도 실패하면 종료 2이고, 워커는 한 세션을 이어 쓴다', () => {
    const counter = join(base, 'count');
    writeConfig({ gates: [{ name: 'test', run: `echo x >> ${counter}; echo "attempt $(wc -l < ${counter})"; exit 1` }] });
    const result = run({ FAKE_CLAUDE_ACTION: 'echo try >> work.txt' });

    expect(result.code).toBe(2);
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(4);
    const calls = claudeCalls();
    expect(calls).toHaveLength(3);
    const sessionId = calls[0]!.args[calls[0]!.args.indexOf('--session-id') + 1];
    expect(calls[1]!.args.slice(-2)).toEqual(['--resume', sessionId]);
    expect(calls[2]!.args.slice(-2)).toEqual(['--resume', sessionId]);
    expect(calls[1]!.prompt).toContain('다시 실패했다');
    expect(result.stdout).toContain('결과: 사람 필요, 수정 3회 뒤에도 실패 (종료 2)');
    expect(result.stdout).toContain('- work.txt');
  });

  it('게이트가 쓴 파일은 워커가 바꾼 파일로 세지 않는다', () => {
    writeConfig({
      gates: [{ name: 'check', run: 'echo gen > generated.txt; test -f fixed.txt || { echo missing; exit 1; }' }],
    });
    const result = run({ FAKE_CLAUDE_ACTION: 'echo ok > fixed.txt' });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('- fixed.txt\n');
    expect(result.stdout).not.toContain('generated.txt');
  });

  it('워커가 고친 뒤 다음 워커 실행이 실패해도 기록 표와 diff 경로를 남기고 종료 1', () => {
    const counter = join(base, 'count');
    writeConfig({ gates: [{ name: 'test', run: `echo x >> ${counter}; echo "attempt $(wc -l < ${counter})"; exit 1` }] });
    const result = run({ FAKE_CLAUDE_ACTION: 'echo try >> 한글.txt', FAKE_CLAUDE_EXIT: '3', FAKE_CLAUDE_EXIT_FROM_CALL: '2' });

    expect(result.code).toBe(1);
    expect(claudeCalls()).toHaveLength(2);
    expect(result.stdout).toContain('| 2 | 수정 1회차 | 완료 |');
    expect(result.stdout).toContain('결과: gateflow 오류, claude가 종료 코드 3로 끝났습니다');
    // 따옴표나 8진수로 바뀌지 않은 원래 파일 이름
    expect(result.stdout).toContain('- 한글.txt\n');
    expect(result.stdout).toMatch(/diff: .*fix-1\.diff\ndiff: .*fix-2\.diff/);
  });

  it('같은 실패가 연달아 나오면 상한 전에 종료 2', () => {
    writeConfig({ gates: [{ name: 'test', run: 'echo "same failure (took 12ms)"; exit 1' }] });
    const result = run();

    expect(result.code).toBe(2);
    expect(claudeCalls()).toHaveLength(1);
    expect(result.stdout).toContain('결과: 사람 필요, 같은 실패가 연달아 반복됨 (종료 2)');
    expect(result.stdout).not.toContain('수정 워커가 바꾼 파일');
  });

  it('설정이 없으면 종료 1', () => {
    const result = run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('설정 파일이 없습니다');
  });

  it('설정이 잘못되면 종료 1', () => {
    writeConfig({ gates: [{ name: 'check' }] });
    expect(run().code).toBe(1);
  });

  it('게이트 명령을 찾을 수 없으면 워커를 부르지 않고 종료 1', () => {
    writeConfig({ gates: [{ name: 'check', run: 'no-such-command-xyz' }] });
    const result = run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('명령을 실행할 수 없습니다');
    expect(claudeCalls()).toEqual([]);
  });

  it('수정 워커 실행이 실패하면 종료 1', () => {
    writeConfig({ gates: [{ name: 'test', run: 'exit 1' }] });
    const result = run({ FAKE_CLAUDE_EXIT: '3' });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('fake claude crashed');
  });

  it('워크트리에서는 공통 디렉터리의 설정을 읽고 기록은 그 워크트리의 git 디렉터리에 남긴다', () => {
    writeConfig({ gates: [{ name: 'check', run: 'echo ok' }] });
    git(repo, 'commit', '-q', '-am', 'v2');
    const worktree = join(base, 'wt');
    git(repo, 'worktree', 'add', '-q', worktree);

    expect(run({}, worktree).code).toBe(0);
    expect(readdirSync(join(repo, '.git', 'worktrees', 'wt', 'gateflow', 'runs'))).toHaveLength(1);
    expect(existsSync(join(repo, '.git', 'gateflow', 'runs'))).toBe(false);
  });
});
