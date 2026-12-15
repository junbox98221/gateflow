import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chargeCall, ClaudeError, editorArgs, runClaude, type ClaudeResult, type SessionCosts } from './claude.ts';
import type { Config } from './config.ts';
import { failureText, gateStatus, runGates } from './gates.ts';
import { changedFiles, diffTrees, snapshotTree } from './git.ts';
import { advance, fingerprint, initialState, type HumanReason } from './loop.ts';
import { callAttempt, formatDuration, type Attempt, type WorkerChanges } from './report.ts';
import { buildPrompt } from './worker.ts';

export type GateLoopRun = {
  config: Config;
  root: string;
  /** 게이트 로그, 워커 프롬프트·출력, 수정 회차별 diff를 남길 폴더 */
  dir: string;
  log: (line: string) => void;
  /** 진행하면서 채운다. 도중에 오류가 나도 호출한 쪽이 기록을 남길 수 있게 밖에서 받는다. */
  attempts: Attempt[];
  workerChanges: WorkerChanges;
  /** 수정 워커를 부르기 직전에 확인한다. 이유를 돌려주면 부르지 않고 멈춘다. */
  beforeWorker?: () => HumanReason | null;
};

export type GateLoopResult = { kind: 'pass' } | { kind: 'human'; reason: HumanReason };

/** 게이트를 처음부터 돌리고, 실패하면 수정 워커에게 맡긴 뒤 다시 돌린다. 수정 워커는 한 세션을 이어 쓴다. */
export async function runGateLoop(run: GateLoopRun): Promise<GateLoopResult> {
  const { config, root, dir, log, attempts, workerChanges } = run;
  await mkdir(dir, { recursive: true });
  const sessionId = randomUUID();
  const costs: SessionCosts = {};
  let state = initialState;
  for (let round = 1; ; round++) {
    const started = Date.now();
    const { runs, failed } = await runGates(config.gates, root, dir, round, (gate) =>
      log(`[${round}회차] ${gate.gate.name} ${gateStatus(gate)} (${formatDuration(gate.durationMs)})`),
    );
    attempts.push({
      kind: 'gates',
      round,
      durationMs: Date.now() - started,
      passed: runs.filter((gate) => gate.exitCode === 0).map((gate) => gate.gate.name),
      failed: failed?.gate.name ?? null,
    });
    if (!failed) return { kind: 'pass' };

    const step = advance(state, fingerprint(failed.gate.name, failureText(failed)), config.maxFixes);
    if (step.decision.kind !== 'fix') return step.decision;
    const stop = run.beforeWorker?.() ?? null;
    if (stop) return { kind: 'human', reason: stop };
    state = step.state;
    const fix = state.fixes;

    const prompt = buildPrompt({
      gate: failed.gate,
      exitCode: failed.exitCode,
      output: failed.output,
      logPath: failed.logPath,
      changedFiles: await changedFiles(root),
      gates: config.gates,
      retry: fix > 1,
    });
    await writeFile(join(dir, `fix-${fix}.prompt.md`), prompt);
    log(`수정 ${fix}회차: ${failed.gate.name} 실패를 ${config.worker.model}(${config.worker.effort})에 맡깁니다`);

    // 게이트가 쓰는 파일(생성물, 캐시)이 섞이지 않도록 워커 실행 직전과 직후만 비교한다.
    const indexPath = join(dir, 'index.tmp');
    const before = await snapshotTree(root, indexPath);
    const label = `수정 ${fix}회차`;
    let worker: ClaudeResult;
    try {
      worker = await runClaude(
        editorArgs(config.worker, { id: sessionId, resume: fix > 1 }),
        prompt,
        root,
        join(dir, `fix-${fix}.json`),
      );
    } catch (error) {
      if (error instanceof ClaudeError) attempts.push(callAttempt(label, error.result, chargeCall(costs, error.result), '오류'));
      throw error;
    } finally {
      const diff = await diffTrees(root, before, await snapshotTree(root, indexPath));
      if (diff.files.length > 0) {
        const diffPath = join(dir, `fix-${fix}.diff`);
        await writeFile(diffPath, diff.patch);
        workerChanges.files = [...new Set([...workerChanges.files, ...diff.files])].sort();
        workerChanges.diffPaths.push(diffPath);
      }
    }
    attempts.push(callAttempt(label, worker, chargeCall(costs, worker)));
  }
}
