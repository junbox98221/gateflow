#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GateflowError, loadConfig } from './config.ts';
import { runGates } from './gates.ts';
import { changedFiles, diffTrees, findRepo, snapshotTree } from './git.ts';
import { advance, EXIT, fingerprint, initialState } from './loop.ts';
import { formatDuration, outcomeExitCode, renderReport, type Attempt, type Outcome, type WorkerChanges } from './report.ts';
import { buildPrompt, runWorker, workerArgs, type WorkerResult } from './worker.ts';

const USAGE = `사용법: gateflow

현재 작업 트리에서 게이트를 순서대로 돌리고, 실패하면 수정 워커(claude)를 불러 고친 뒤 다시 돌립니다.
설정: <git 공통 디렉터리>/gateflow/config.json
종료 코드: 0 모두 통과, 1 gateflow 오류, 2 사람 필요
`;

async function main(argv: string[]): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(USAGE);
    return EXIT.pass;
  }
  if (argv.length > 0) throw new GateflowError(`알 수 없는 인자: ${argv.join(' ')}\n\n${USAGE}`);

  const repo = await findRepo(process.cwd());
  const config = await loadConfig(join(repo.commonDir, 'gateflow', 'config.json'));
  const runDir = join(repo.gitDir, 'gateflow', 'runs', new Date().toISOString().replace(/[:.]/g, '-'));
  await mkdir(runDir, { recursive: true });
  const log = (line: string) => process.stderr.write(`gateflow: ${line}\n`);
  log(`기록: ${runDir}`);

  const attempts: Attempt[] = [];
  const workerChanges: WorkerChanges = { files: [], diffPaths: [] };
  const sessionId = randomUUID();
  let outcome: Outcome;
  try {
    outcome = await loop();
  } catch (error) {
    // 워커가 이미 파일을 바꿨을 수 있으니, 도중에 실패해도 기록과 diff 경로는 남긴다.
    if (!(error instanceof GateflowError)) throw error;
    log(`오류: ${error.message}`);
    outcome = { kind: 'error', message: error.message };
  }

  const report = renderReport({ attempts, outcome, maxFixes: config.maxFixes, runDir, workerChanges });
  await writeFile(join(runDir, 'report.md'), report);
  await writeFile(join(runDir, 'run.json'), JSON.stringify({ sessionId, outcome, attempts, workerChanges }, null, 2));
  process.stdout.write(report);
  return outcomeExitCode(outcome);

  async function loop(): Promise<Outcome> {
    let state = initialState;
    for (let round = 1; ; round++) {
      const started = Date.now();
      const { runs, failed } = await runGates(config.gates, repo.root, runDir, round, (run) =>
        log(`[${round}회차] ${run.gate.name} ${run.exitCode === 0 ? '통과' : '실패'} (${formatDuration(run.durationMs)})`),
      );
      attempts.push({
        kind: 'gates',
        round,
        durationMs: Date.now() - started,
        passed: runs.filter((run) => run.exitCode === 0).map((run) => run.gate.name),
        failed: failed?.gate.name ?? null,
      });
      if (!failed) return { kind: 'pass' };

      const step = advance(state, fingerprint(failed.gate.name, failed.output), config.maxFixes);
      if (step.decision.kind !== 'fix') return step.decision;
      state = step.state;
      const fix = state.fixes;

      const prompt = buildPrompt({
        gate: failed.gate,
        exitCode: failed.exitCode,
        output: failed.output,
        logPath: failed.logPath,
        changedFiles: await changedFiles(repo.root),
        gates: config.gates,
        retry: fix > 1,
      });
      await writeFile(join(runDir, `fix-${fix}.prompt.md`), prompt);
      log(`수정 ${fix}회차: ${failed.gate.name} 실패를 ${config.worker.model}(${config.worker.effort})에 맡깁니다`);

      // 게이트가 쓰는 파일(생성물, 캐시)이 섞이지 않도록 워커 실행 직전과 직후만 비교한다.
      const indexPath = join(runDir, 'index.tmp');
      const before = await snapshotTree(repo.root, indexPath);
      let worker: WorkerResult;
      try {
        worker = await runWorker(
          workerArgs(config, { id: sessionId, resume: fix > 1 }),
          prompt,
          repo.root,
          join(runDir, `fix-${fix}.json`),
        );
      } finally {
        const diff = await diffTrees(repo.root, before, await snapshotTree(repo.root, indexPath));
        if (diff.files.length > 0) {
          const diffPath = join(runDir, `fix-${fix}.diff`);
          await writeFile(diffPath, diff.patch);
          workerChanges.files = [...new Set([...workerChanges.files, ...diff.files])].sort();
          workerChanges.diffPaths.push(diffPath);
        }
      }
      attempts.push({
        kind: 'fix',
        index: fix,
        durationMs: worker.durationMs,
        inputTokens: worker.inputTokens,
        outputTokens: worker.outputTokens,
        costUsd: worker.costUsd,
      });
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof GateflowError ? error.message : (error as Error).stack ?? String(error);
    process.stderr.write(`gateflow: 오류: ${message}\n`);
    process.exit(EXIT.error);
  },
);
