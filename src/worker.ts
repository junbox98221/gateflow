import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { GateflowError, type Config, type Gate } from './config.ts';
import { lastLines } from './loop.ts';

export const TAIL_LINES = 80;

/** 수정 워커가 쓸 수 있는 내장 도구. 이 밖의 도구(웹, 하위 에이전트 등)는 아예 주지 않는다. */
const TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'];

/** 게이트 명령 말고 Bash로 허용하는 명령. 로그와 변경을 읽기만 한다. */
const READ_COMMANDS = ['git diff', 'git status', 'head', 'tail', 'grep', 'wc', 'cat', 'ls'];

export type FailureReport = {
  gate: Gate;
  exitCode: number;
  output: string;
  logPath: string;
  changedFiles: string[];
  gates: Gate[];
  /** 앞선 수정 뒤에 다시 실패했는지 */
  retry: boolean;
};

export function buildPrompt(failure: FailureReport): string {
  const order = failure.gates.map((gate, index) => `${index + 1}. ${gate.name}: \`${gate.run}\``).join('\n');
  const files = failure.changedFiles.length > 0 ? failure.changedFiles.map((file) => `- ${file}`).join('\n') : '(없음)';
  const tail = lastLines(failure.output, TAIL_LINES);
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(tail) + 1));
  const opening = failure.retry
    ? '앞선 수정 뒤 게이트를 처음부터 다시 돌렸고, 다시 실패했다.'
    : '구현을 마친 작업 트리에서 게이트 검사가 실패했다.';

  return `${opening} 실패 원인을 고쳐 모든 게이트가 통과하게 하라.

실패한 게이트: ${failure.gate.name} (\`${failure.gate.run}\`), 종료 코드 ${failure.exitCode}
원문 로그: ${failure.logPath}

게이트 순서(앞 게이트가 실패하면 뒤 게이트는 돌지 않았다):
${order}

HEAD와 다른 파일:
${files}

출력 마지막 ${TAIL_LINES}줄:
${fence}text
${tail}
${fence}

규칙:
- 실패의 원인을 고친다. 테스트를 지우거나 건너뛰게 하거나 검사 설정을 느슨하게 해서 통과시키지 않는다.
- 커밋, 브랜치 이동, 변경 되돌리기(git checkout, git restore, git stash, git reset)를 하지 않는다.
- 고친 뒤에는 실패한 게이트 명령(\`${failure.gate.run}\`)을 직접 실행해 통과하는지 확인한다. 끝나면 gateflow가 모든 게이트를 처음부터 다시 돌린다.
- Bash로 실행할 수 있는 명령은 게이트 명령과 ${READ_COMMANDS.join(', ')}뿐이다. 다른 명령이 거부돼도 이 명령들은 계속 쓸 수 있다. 로그는 Read나 Grep 도구로 읽어도 된다.
- 마지막 답에는 무엇을 왜 바꿨는지 세 줄 이내로 적는다.
`;
}

/** 수정 워커 권한: 읽기·편집, 게이트 명령, 읽기 전용 명령. 권한 우회 플래그는 쓰지 않는다. */
export function allowedTools(gates: Gate[]): string[] {
  return [
    'Read',
    'Edit',
    'Write',
    'Glob',
    'Grep',
    ...READ_COMMANDS.map((command) => `Bash(${command}:*)`),
    ...gates.map((gate) => `Bash(${gate.run}:*)`),
  ];
}

/** 첫 수정은 새 세션을 만들고, 이후 수정은 같은 세션을 이어 쓴다. */
export function workerArgs(config: Config, session: { id: string; resume: boolean }): string[] {
  return [
    '-p',
    '--output-format',
    'json',
    '--model',
    config.worker.model,
    '--effort',
    config.worker.effort,
    '--permission-mode',
    'dontAsk',
    '--tools',
    TOOLS.join(','),
    '--allowedTools',
    ...allowedTools(config.gates),
    // 사용자 전역 설정의 허용 목록과 훅이 섞이지 않게, 대상 저장소의 프로젝트 설정만 읽는다.
    '--setting-sources',
    'project',
    '--strict-mcp-config',
    ...(session.resume ? ['--resume', session.id] : ['--session-id', session.id]),
  ];
}

export type WorkerResult = {
  sessionId: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  summary: string;
};

export function parseWorkerOutput(stdout: string): WorkerResult {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new GateflowError(`수정 워커 출력이 JSON이 아닙니다: ${stdout.slice(0, 500)}`);
  }
  const result = raw as {
    is_error?: boolean;
    subtype?: string;
    result?: string;
    session_id?: string;
    duration_ms?: number;
    total_cost_usd?: number;
    usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      output_tokens?: number;
    };
  };
  if (typeof result.session_id !== 'string') {
    throw new GateflowError(`수정 워커 출력에 session_id가 없습니다: ${stdout.slice(0, 500)}`);
  }
  if (result.is_error) {
    throw new GateflowError(`수정 워커가 오류로 끝났습니다(${result.subtype ?? 'unknown'}): ${result.result ?? ''}`);
  }
  const usage = result.usage ?? {};
  return {
    sessionId: result.session_id,
    durationMs: result.duration_ms ?? 0,
    inputTokens:
      (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
    costUsd: result.total_cost_usd ?? 0,
    summary: result.result ?? '',
  };
}

export async function runWorker(args: string[], prompt: string, cwd: string, outputPath: string): Promise<WorkerResult> {
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn('claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', (error) => reject(new GateflowError(`claude를 실행하지 못했습니다: ${error.message}`)));
      child.on('close', (exit) =>
        resolve({ code: exit, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }),
      );
      // claude가 입력을 다 읽기 전에 끝나면 EPIPE가 난다. 종료 코드와 stderr로 판단하므로 무시한다.
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    },
  );
  await writeFile(outputPath, stdout);
  if (code !== 0 && stdout.trim() === '') {
    throw new GateflowError(`claude가 종료 코드 ${code}로 끝났습니다: ${lastLines(stderr, 20)}`);
  }
  return parseWorkerOutput(stdout);
}

function longestBacktickRun(text: string): number {
  return Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
}
