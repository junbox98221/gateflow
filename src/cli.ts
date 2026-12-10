#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GateflowError, loadConfig } from './config.ts';
import { runGates } from './gates.ts';
import { changedFiles, diffTrees, findRepo, snapshotTree } from './git.ts';
import { advance, EXIT, exitCode, fingerprint, initialState, type RoundResult } from './loop.ts';
import { formatDuration, renderReport, type Attempt, type Outcome } from './report.ts';
import { buildPrompt, runWorker, workerArgs } from './worker.ts';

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

  const before = await snapshotTree(repo.root, join(runDir, 'index.tmp'));
  const attempts: Attempt[] = [];
  const sessionId = randomUUID();
  let state = initialState;
  let outcome: Outcome;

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

    const result: RoundResult = failed
      ? { passed: false, gate: failed.gate.name, fingerprint: fingerprint(failed.gate.name, failed.output) }
      : { passed: true };
    const step = advance(state, result, config.maxFixes);
    if (step.decision.kind !== 'fix') {
      outcome = step.decision;
      break;
    }
    state = step.state;

    // advance가 fix를 고르는 경우는 실패했을 때뿐이다.
    const failure = failed!;
    const prompt = buildPrompt({
      gate: failure.gate,
      exitCode: failure.exitCode,
      output: failure.output,
      logPath: failure.logPath,
      changedFiles: await changedFiles(repo.root),
      gates: config.gates,
      retry: state.fixes > 1,
    });
    await writeFile(join(runDir, `fix-${state.fixes}.prompt.md`), prompt);
    log(`수정 ${state.fixes}회차: ${failure.gate.name} 실패를 ${config.worker.model}(${config.worker.effort})에 맡깁니다`);
    const worker = await runWorker(
      workerArgs(config, { id: sessionId, resume: state.fixes > 1 }),
      prompt,
      repo.root,
      join(runDir, `fix-${state.fixes}.json`),
    );
    attempts.push({
      kind: 'fix',
      index: state.fixes,
      durationMs: worker.durationMs,
      inputTokens: worker.inputTokens,
      outputTokens: worker.outputTokens,
      costUsd: worker.costUsd,
    });
  }

  let workerChanges = null;
  if (state.fixes > 0) {
    const after = await snapshotTree(repo.root, join(runDir, 'index.tmp'));
    const diff = await diffTrees(repo.root, before, after);
    if (diff.files.length > 0) {
      const diffPath = join(runDir, 'worker.diff');
      await writeFile(diffPath, diff.patch);
      workerChanges = { files: diff.files, diffPath };
    }
  }

  const report = renderReport({ attempts, outcome, maxFixes: config.maxFixes, runDir, workerChanges });
  await writeFile(join(runDir, 'report.md'), report);
  await writeFile(join(runDir, 'run.json'), JSON.stringify({ sessionId, outcome, attempts, workerChanges }, null, 2));
  process.stdout.write(report);
  return exitCode(outcome);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof GateflowError ? error.message : (error as Error).stack ?? String(error);
    process.stderr.write(`gateflow: 오류: ${message}\n`);
    process.exit(EXIT.error);
  },
);
