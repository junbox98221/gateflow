import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { GateflowError, type Role } from './config.ts';
import { lastLines } from './loop.ts';

/** 첫 호출은 새 세션을 만들고, 이어지는 호출은 같은 세션을 이어 쓴다. */
export type Session = { id: string; resume: boolean };

/**
 * 구현·수정 워커가 Bash로 실행하지 못하는 명령. 브랜치·커밋·PR은 프로그램만 만지고, 의존성 변경과
 * 네트워크, 재귀 삭제는 사람이 판단한다. 나머지 Bash는 모두 열어 둔다.
 */
export const DENIED_COMMANDS = [
  ...['commit', 'push', 'add', 'reset', 'restore', 'checkout', 'stash', 'switch', 'rebase', 'merge'].map((sub) => `git ${sub}`),
  'gh',
  ...['npm', 'pnpm', 'yarn'].flatMap((pm) => [`${pm} install`, `${pm} add`]),
  'curl',
  'wget',
  'rm -r',
  'rm -rf',
];

/** 읽기만 하는 호출(질문 확인, 리뷰)이 Bash로 실행할 수 있는 명령. */
export const READER_COMMANDS = ['git diff', 'git log', 'git show'];

/**
 * 읽기 호출에게 알리는 Bash 규칙. Claude Code는 목록 밖이어도 저장소 안을 읽기만 하는 명령은 실행하고,
 * 읽기만 하는지 판단할 수 없는 명령은 dontAsk 모드에서 거부한다. 거부된 호출은 턴만 쓰고 끝난다.
 */
export const READER_RULE =
  'Bash로는 이 저장소 안의 파일을 읽는 명령(cat, ls, grep, head, git status·diff·log·show 등)을 파이프와 `&&`로 이어 쓴다. ' +
  '셸 변수, `$(...)`, `<(...)`, 반복문, 중괄호 확장(`{a,b}`), 저장소 밖 경로, 파일 쓰기, ' +
  '스크립트 실행(pnpm, node -e 등), 네트워크(gh, curl)는 권한에서 거부된다.';

const EDITOR_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'];
const READER_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'];

/** 파일을 고치는 워커(구현·수정). 권한 우회 플래그는 쓰지 않는다. */
export function editorArgs(role: Role, session: Session, schema?: object): string[] {
  return claudeArgs(role, session, {
    tools: EDITOR_TOOLS,
    allowed: EDITOR_TOOLS,
    denied: DENIED_COMMANDS.map((command) => `Bash(${command}:*)`),
    schema,
  });
}

/** 파일을 고치지 않는 호출(구현 전 질문 확인, 리뷰). */
export function readerArgs(role: Role, session: Session, schema: object): string[] {
  return claudeArgs(role, session, {
    tools: READER_TOOLS,
    allowed: ['Read', 'Grep', 'Glob', ...READER_COMMANDS.map((command) => `Bash(${command}:*)`)],
    denied: [],
    schema,
  });
}

function claudeArgs(
  role: Role,
  session: Session,
  access: { tools: string[]; allowed: string[]; denied: string[]; schema: object | undefined },
): string[] {
  return [
    '-p',
    '--output-format',
    'json',
    '--model',
    role.model,
    '--effort',
    role.effort,
    '--permission-mode',
    'dontAsk',
    '--tools',
    access.tools.join(','),
    '--allowedTools',
    ...access.allowed,
    ...(access.denied.length > 0 ? ['--disallowedTools', ...access.denied] : []),
    ...(access.schema ? ['--json-schema', JSON.stringify(access.schema)] : []),
    // 사용자 전역 설정의 허용 목록과 훅이 섞이지 않게, 대상 저장소의 프로젝트 설정만 읽는다.
    '--setting-sources',
    'project',
    '--strict-mcp-config',
    ...(session.resume ? ['--resume', session.id] : ['--session-id', session.id]),
  ];
}

export type ClaudeResult = {
  sessionId: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  /** 세션 누적 비용. `--resume`한 호출도 이 호출만이 아니라 세션 전체 비용을 낸다 */
  sessionCostUsd: number;
  summary: string;
  /** `--json-schema`를 줬을 때 스키마를 통과한 결과. 없으면 null */
  structured: unknown;
};

/** claude가 비용을 쓰고 오류로 끝났다. 그 비용도 기록에 넣을 수 있게 결과를 함께 들고 간다. */
export class ClaudeError extends GateflowError {
  readonly result: ClaudeResult;
  constructor(message: string, result: ClaudeResult) {
    super(message);
    this.result = result;
  }
}

/** 세션별 직전 누적 비용. 세션 누적값에서 이 호출의 비용을 구하는 데 쓴다. */
export type SessionCosts = Record<string, number>;

/** 이 호출의 비용을 돌려주고, 세션의 누적값을 갱신한다. */
export function chargeCall(costs: SessionCosts, result: ClaudeResult): number {
  const cost = Math.max(0, result.sessionCostUsd - (costs[result.sessionId] ?? 0));
  costs[result.sessionId] = result.sessionCostUsd;
  return cost;
}

export function parseClaudeOutput(stdout: string): ClaudeResult {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new GateflowError(`claude 출력이 JSON이 아닙니다: ${stdout.slice(0, 500)}`);
  }
  const result = raw as {
    is_error?: boolean;
    subtype?: string;
    result?: string;
    session_id?: string;
    duration_ms?: number;
    total_cost_usd?: number;
    structured_output?: unknown;
    usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      output_tokens?: number;
    };
  };
  if (typeof result.session_id !== 'string') {
    throw new GateflowError(`claude 출력에 session_id가 없습니다: ${stdout.slice(0, 500)}`);
  }
  const usage = result.usage ?? {};
  const parsed: ClaudeResult = {
    sessionId: result.session_id,
    durationMs: result.duration_ms ?? 0,
    inputTokens:
      (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
    sessionCostUsd: result.total_cost_usd ?? 0,
    summary: result.result ?? '',
    structured: result.structured_output ?? null,
  };
  if (result.is_error) {
    throw new ClaudeError(`claude가 오류로 끝났습니다(${result.subtype ?? 'unknown'}): ${result.result ?? ''}`, parsed);
  }
  return parsed;
}

export async function runClaude(args: string[], prompt: string, cwd: string, outputPath: string): Promise<ClaudeResult> {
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
  return parseClaudeOutput(stdout);
}

/** 프롬프트에 넣을 텍스트를, 그 안의 백틱보다 긴 펜스로 감싼다. */
export function fenced(text: string, info = 'text'): string {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}${info}\n${text}\n${fence}`;
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return longest;
}
