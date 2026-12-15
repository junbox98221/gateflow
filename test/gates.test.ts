import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gateStatus, runGates, TIMEOUT_EXIT } from '../src/gates.ts';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('runGates', () => {
  it('시간 안에 끝나지 않은 게이트는 셸이 띄운 프로세스까지 멈추고 시간 초과 실패로 돌려준다', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateflow-gates-'));
    const pidFile = join(dir, 'child.pid');
    const started = Date.now();
    const { runs, failed } = await runGates(
      [
        { name: 'hang', run: `echo start; sleep 30 & echo $! > ${pidFile}; wait`, timeoutSec: 0.5 },
        { name: 'after', run: 'echo never', timeoutSec: 5 },
      ],
      dir,
      dir,
      1,
      () => {},
    );

    expect(Date.now() - started).toBeLessThan(5000);
    expect(runs.map((run) => run.gate.name)).toEqual(['hang']);
    expect(failed).toMatchObject({ exitCode: TIMEOUT_EXIT, timedOut: true });
    expect(failed!.output).toContain('start');
    expect(failed!.output).toContain('0.5초 안에 끝나지 않아 멈췄습니다');
    expect(gateStatus(failed!)).toBe('실패(0.5초 초과)');
    expect(isAlive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });

  it('시간 안에 끝난 게이트는 종료 코드 그대로 판정한다', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateflow-gates-'));
    const { runs, failed } = await runGates(
      [
        { name: 'ok', run: 'echo ok', timeoutSec: 5 },
        { name: 'bad', run: 'echo bad; exit 3', timeoutSec: 5 },
      ],
      dir,
      dir,
      1,
      () => {},
    );

    expect(runs.map((run) => [run.gate.name, run.exitCode, run.timedOut])).toEqual([
      ['ok', 0, false],
      ['bad', 3, false],
    ]);
    expect(gateStatus(failed!)).toBe('실패');
  });
});
