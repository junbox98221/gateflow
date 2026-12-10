import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GateflowError, type Gate } from './config.ts';

export type GateRun = {
  gate: Gate;
  exitCode: number;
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

async function runGate(gate: Gate, cwd: string, logPath: string): Promise<GateRun> {
  const started = Date.now();
  const chunks: Buffer[] = [];
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(gate.run, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', (error) => reject(new GateflowError(`게이트 ${gate.name}를 실행하지 못했습니다: ${error.message}`)));
    // 시그널로 끝나면 code가 null이다. 실패로 다룬다.
    child.on('close', (code) => resolve(code ?? 1));
  });
  const output = Buffer.concat(chunks).toString('utf8');
  await writeFile(logPath, output);
  // sh가 명령을 찾지 못하거나(127) 실행하지 못한(126) 경우는 코드를 고쳐서 풀리지 않는 설정 오류다.
  if (exitCode === 126 || exitCode === 127) {
    throw new GateflowError(`게이트 ${gate.name}의 명령을 실행할 수 없습니다(종료 ${exitCode}): ${gate.run}\n로그: ${logPath}`);
  }
  return { gate, exitCode, durationMs: Date.now() - started, logPath, output };
}
