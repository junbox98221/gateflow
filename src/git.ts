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

export async function diffTrees(root: string, from: string, to: string): Promise<{ files: string[]; patch: string }> {
  const [names, patch] = await Promise.all([
    git(['diff', '--name-only', from, to], root),
    git(['diff', '--no-ext-diff', '--binary', from, to], root),
  ]);
  return { files: lines(names), patch };
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}
