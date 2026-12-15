import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GateflowError, type Gate } from './config.ts';

export type GateRun = {
  gate: Gate;
  exitCode: number;
  /** timeoutSec 안에 끝나지 않아 멈췄다. exitCode는 124다 */
  timedOut: boolean;
  durationMs: number;
  logPath: string;
  output: string;
};

/** 게이트를 순서대로 돌리고, 처음 실패한 게이트에서 멈춘다. */
export async function runGates(
  gates: Gate[],
  cwd: string,
  logDir: string,
  round: number,
  onDone: (run: GateRun) => void,
): Promise<{ runs: GateRun[]; failed: GateRun | null }> {
  const runs: GateRun[] = [];
  for (const gate of gates) {
    const run = await runGate(gate, cwd, join(logDir, `round-${round}-${gate.name}.log`));
    runs.push(run);
    onDone(run);
    if (run.exitCode !== 0) return { runs, failed: run };
  }
  return { runs, failed: null };
}

/** 시간 초과로 멈춘 게이트의 종료 코드. timeout(1)과 같은 값이다 */
export const TIMEOUT_EXIT = 124;
/** SIGTERM 뒤 이만큼 기다려도 남아 있으면 SIGKILL로 끝낸다 */
const KILL_GRACE_MS = 5000;
/** SIGKILL 뒤에도 그룹을 벗어난 자손이 출력 파이프를 쥐고 있으면 이만큼 뒤에 파이프를 닫고 끝낸다 */
const PIPE_GRACE_MS = 1000;
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

async function runGate(gate: Gate, cwd: string, logPath: string): Promise<GateRun> {
  const started = Date.now();
  const chunks: Buffer[] = [];
  let timedOut = false;
  const code = await new Promise<number>((resolve, reject) => {
    // 셸이 띄운 손자 프로세스(pnpm, 브라우저 등)까지 한 번에 멈추도록 새 프로세스 그룹으로 띄운다
    const child = spawn(gate.run, { cwd, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // 이미 끝난 그룹
      }
    };
    // 새 그룹은 터미널의 Ctrl+C나 창 닫기를 받지 못하므로, gateflow가 멈출 때 게이트도 함께 멈춘다
    const onSignal = (signal: NodeJS.Signals) => {
      killGroup('SIGKILL');
      process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143);
    };
    for (const signal of STOP_SIGNALS) process.once(signal, onSignal);
    const timers: NodeJS.Timeout[] = [];
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
      finish();
    };
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        timers.push(
          setTimeout(() => {
            killGroup('SIGKILL');
            timers.push(
              setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
                settle(() => resolve(1));
              }, PIPE_GRACE_MS),
            );
          }, KILL_GRACE_MS),
        );
      }, gate.timeoutSec * 1000),
    );
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', (error) => settle(() => reject(new GateflowError(`게이트 ${gate.name}를 실행하지 못했습니다: ${error.message}`))));
    // 시그널로 끝나면 code가 null이다. 실패로 다룬다.
    child.on('close', (exit) => settle(() => resolve(exit ?? 1)));
  });
  // 시간이 다 된 순간 스스로 성공하고 끝났으면 성공으로 본다
  if (code === 0) timedOut = false;
  const exitCode = timedOut ? TIMEOUT_EXIT : code;
  const output =
    Buffer.concat(chunks).toString('utf8') +
    (timedOut ? `\n[gateflow] ${gate.timeoutSec}초 안에 끝나지 않아 멈췄습니다. 멈춘 테스트나 끝나지 않는 서버를 찾는다.\n` : '');
  await writeFile(logPath, output);
  // sh가 명령을 찾지 못하거나(127) 실행하지 못한(126) 경우는 코드를 고쳐서 풀리지 않는 설정 오류다.
  if (exitCode === 126 || exitCode === 127) {
    throw new GateflowError(`게이트 ${gate.name}의 명령을 실행할 수 없습니다(종료 ${exitCode}): ${gate.run}\n로그: ${logPath}`);
  }
  return { gate, exitCode, timedOut, durationMs: Date.now() - started, logPath, output };
}

/** 실패 지문에 쓸 출력. 시간 초과는 멈추기 전 출력이 매번 달라도 같은 실패로 본다 */
export function failureText(run: GateRun): string {
  return run.timedOut ? `timeout ${run.gate.timeoutSec}s` : run.output;
}

export function gateStatus(run: GateRun): string {
  if (run.exitCode === 0) return '통과';
  return run.timedOut ? `실패(${run.gate.timeoutSec}초 초과)` : '실패';
}
