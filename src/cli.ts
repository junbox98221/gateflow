#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GateflowError, loadConfig } from './config.ts';
import { runGateLoop } from './gate-loop.ts';
import { findRepo } from './git.ts';
import { EXIT } from './loop.ts';
import { outcomeExitCode, renderReport, timestamp, type Attempt, type Outcome, type WorkerChanges } from './report.ts';
import { runTicket } from './ticket.ts';

const USAGE = `사용법: gateflow
       gateflow ticket <이슈 번호> [--restart]

gateflow: 현재 작업 트리에서 게이트를 순서대로 돌리고, 실패하면 수정 워커(claude)를 불러 고친 뒤 다시 돌립니다.
gateflow ticket: GitHub 이슈 하나를 구현하고 게이트 루프와 리뷰를 거쳐 PR을 엽니다.
  멈춘 뒤 다시 실행하면 멈춘 곳에서 이어 가고, --restart는 상태를 지우고 구현부터 다시 시작합니다.
설정: <git 공통 디렉터리>/gateflow/config.json
종료 코드: 0 모두 통과(ticket은 PR 열림), 1 gateflow 오류, 2 사람 필요
`;

async function main(argv: string[]): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(USAGE);
    return EXIT.pass;
  }
  if (argv[0] === 'ticket') {
    const [number, ...flags] = argv.slice(1);
    const restart = flags.length === 1 && flags[0] === '--restart';
    if (!number || !/^[1-9]\d*$/.test(number) || (flags.length > 0 && !restart)) {
      throw new GateflowError(`잘못된 인자: ${argv.join(' ')}\n\n${USAGE}`);
    }
    return runTicket(Number(number), { restart, log });
  }
  if (argv.length > 0) throw new GateflowError(`알 수 없는 인자: ${argv.join(' ')}\n\n${USAGE}`);

  const repo = await findRepo(process.cwd());
  const config = await loadConfig(join(repo.commonDir, 'gateflow', 'config.json'));
  const runDir = join(repo.gitDir, 'gateflow', 'runs', timestamp());
  await mkdir(runDir, { recursive: true });
  log(`기록: ${runDir}`);

  const attempts: Attempt[] = [];
  const workerChanges: WorkerChanges = { files: [], diffPaths: [] };
  let outcome: Outcome;
  try {
    outcome = await runGateLoop({ config, root: repo.root, dir: runDir, log, attempts, workerChanges });
  } catch (error) {
    // 워커가 이미 파일을 바꿨을 수 있으니, 도중에 실패해도 기록과 diff 경로는 남긴다.
    if (!(error instanceof GateflowError)) throw error;
    log(`오류: ${error.message}`);
    outcome = { kind: 'error', message: error.message };
  }

  const report = renderReport({ attempts, outcome, maxFixes: config.maxFixes, runDir, workerChanges });
  await writeFile(join(runDir, 'report.md'), report);
  await writeFile(join(runDir, 'run.json'), JSON.stringify({ outcome, attempts, workerChanges }, null, 2));
  process.stdout.write(report);
  return outcomeExitCode(outcome);
}

function log(line: string): void {
  process.stderr.write(`gateflow: ${line}\n`);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof GateflowError ? error.message : (error as Error).stack ?? String(error);
    process.stderr.write(`gateflow: 오류: ${message}\n`);
    process.exit(EXIT.error);
  },
);
