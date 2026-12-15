import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { GateflowError } from './config.ts';

const exec = promisify(execFile);

async function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await exec('git', ['-c', 'core.quotePath=false', ...args], { cwd, env: env ?? process.env, maxBuffer: 256 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new GateflowError(`git ${args.join(' ')} 실패: ${stderr || (error as Error).message}`);
  }
}

export type Repo = { root: string; gitDir: string; commonDir: string };

/** 작업 트리 최상위와, 워크트리별 git 디렉터리, 워크트리들이 함께 쓰는 공통 디렉터리. */
export async function findRepo(cwd: string): Promise<Repo> {
  const [root, gitDir, commonDir] = (
    await git(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], cwd)
  )
    .trim()
    .split('\n');
  if (!root || !gitDir || !commonDir) throw new GateflowError('git 저장소 안에서 실행해야 합니다');
  return { root, gitDir, commonDir: resolve(cwd, commonDir) };
}

/** HEAD와 다른 파일과 추적하지 않는 새 파일. */
export async function changedFiles(root: string): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    git(['diff', '--name-only', 'HEAD'], root),
    git(['ls-files', '--others', '--exclude-standard'], root),
  ]);
  return [...new Set([...lines(tracked), ...lines(untracked)])].sort();
}

/**
 * 작업 트리 전체(추적하지 않는 새 파일 포함)를 트리 객체로 남긴다. 임시 인덱스를 쓰므로 사용자의
 * 인덱스와 stash는 건드리지 않는다.
 */
export async function snapshotTree(root: string, indexPath: string): Promise<string> {
  await rm(indexPath, { force: true });
  const env = { ...process.env, GIT_INDEX_FILE: indexPath };
  await git(['add', '-A'], root, env);
  const tree = (await git(['write-tree'], root, env)).trim();
  await rm(indexPath, { force: true });
  return tree;
}

/**
 * `binary: false`는 바이너리 파일을 `Binary files ... differ` 한 줄로만 남긴다. 모델에게 보낼 diff는
 * 이쪽을 쓴다. 영상 같은 큰 파일이 base85로 프롬프트를 채우기 때문이다.
 */
export async function diffTrees(
  root: string,
  from: string,
  to: string,
  { binary = true }: { binary?: boolean } = {},
): Promise<{ files: string[]; patch: string }> {
  const [names, patch] = await Promise.all([
    git(['diff', '--name-only', from, to], root),
    git(['diff', '--no-ext-diff', ...(binary ? ['--binary'] : []), from, to], root),
  ]);
  return { files: lines(names), patch };
}

/** 추적하지 않는 새 파일까지 없어야 깨끗하다. */
export async function isClean(root: string): Promise<boolean> {
  return (await git(['status', '--porcelain'], root)).trim() === '';
}

/** origin을 받아 오고, origin의 기본 브랜치 이름을 돌려준다. */
export async function fetchDefaultBranch(root: string): Promise<string> {
  await git(['fetch', '--quiet', 'origin'], root);
  const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(await git(['ls-remote', '--symref', 'origin', 'HEAD'], root));
  if (!match?.[1]) throw new GateflowError('origin의 기본 브랜치를 알 수 없습니다');
  return match[1];
}

/** 브랜치를 만들지 않고 ref로 옮긴다. 원래 브랜치는 그대로 남는다. */
export async function detachAt(root: string, ref: string): Promise<void> {
  await git(['switch', '--quiet', '--detach', ref], root);
}

export async function revParse(root: string, ref: string): Promise<string> {
  return (await git(['rev-parse', '--verify', ref], root)).trim();
}

/** 브랜치에 있지 않으면 빈 문자열. */
export async function currentBranch(root: string): Promise<string> {
  return (await git(['branch', '--show-current'], root)).trim();
}

export async function isValidBranchName(root: string, name: string): Promise<boolean> {
  try {
    await git(['check-ref-format', '--branch', name], root);
    return true;
  } catch {
    return false;
  }
}

/** 로컬이나 origin에 같은 이름의 브랜치가 있는지. */
export async function branchExists(root: string, name: string): Promise<boolean> {
  const [local, remote] = await Promise.all([
    git(['branch', '--list', name], root),
    git(['ls-remote', '--heads', 'origin', `refs/heads/${name}`], root),
  ]);
  return local.trim() !== '' || remote.trim() !== '';
}

export async function createBranch(root: string, name: string): Promise<void> {
  await git(['switch', '--quiet', '-c', name], root);
}

export async function commitAll(root: string, title: string): Promise<void> {
  await git(['add', '-A'], root);
  await git(['commit', '--quiet', '-m', title], root);
}

export async function push(root: string, branch: string): Promise<void> {
  await git(['push', '--quiet', '-u', 'origin', branch], root);
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}
