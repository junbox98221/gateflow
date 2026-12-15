import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { chargeCall, ClaudeError, editorArgs, readerArgs, runClaude, type ClaudeResult, type Session, type SessionCosts } from './claude.ts';
import { GateflowError, loadConfig } from './config.ts';
import { runGateLoop } from './gate-loop.ts';
import { runGates } from './gates.ts';
import { createPr, findPr, readIssue, referencedIssues, type Issue } from './github.ts';
import {
  branchExists,
  commitAll,
  createBranch,
  currentBranch,
  detachAt,
  diffTrees,
  fetchDefaultBranch,
  findRepo,
  isClean,
  isValidBranchName,
  push,
  revParse,
  snapshotTree,
} from './git.ts';
import {
  answerPrompt,
  askPrompt,
  branchProblem,
  checkImplementerOutput,
  IMPLEMENTER_SCHEMA,
  implementPrompt,
  parseQuestions,
  QUESTIONS_SCHEMA,
  renamePrompt,
  revisePrompt,
  type Checked,
  type ImplementerOutput,
} from './implementer.ts';
import type { HumanReason } from './loop.ts';
import {
  attemptsCost,
  callAttempt,
  formatDuration,
  outcomeExitCode,
  renderAttempts,
  renderReport,
  timestamp,
  type Attempt,
  type Outcome,
  type WorkerChanges,
} from './report.ts';
import {
  acceptanceCriteria,
  describeIssue,
  evidencePrompt,
  evidenceProblems,
  judgeReview,
  parseReview,
  REVIEW_SCHEMA,
  rereviewPrompt,
  reviewPrompt,
  type CriterionCheck,
  type Review,
  type ReviewIssue,
  type Round,
} from './review.ts';

/** 다음에 할 일. 멈출 때도 다시 실행하면 이어 갈 단계를 적어 둔다. */
export type Phase =
  /** 시작 커밋에서 게이트를 돌려 환경이 준비됐는지 본다 */
  | { at: 'baseline' }
  /** 파일을 고치기 전에, 사람이 정할 결정이 있는지 읽기만 하는 호출로 확인한다 */
  | { at: 'ask' }
  /** 질문 확인을 마친 세션에 구현을 맡긴다 */
  | { at: 'implement' }
  /** undecided로 멈췄다. 이슈의 새 코멘트(commentsSeen 이후)를 구현 워커에게 넘긴다. 답이 없으면 questions를 다시 보인다 */
  | { at: 'answer'; commentsSeen: number; review: Round; questions: string[] }
  /** 구현 워커의 JSON이 형식에 맞지 않았다. 같은 세션에 문제를 알려 다시 묻는다 */
  | { at: 'rename'; review: Round; problems: string[] }
  | { at: 'gates'; review: Round }
  | { at: 'review'; round: Round }
  | { at: 'revise'; issues: ReviewIssue[] }
  | { at: 'publish' }
  | { at: 'done'; url: string };

export type TicketState = {
  version: 1;
  issue: Issue;
  /** 이슈 본문이 가리키는 이슈(스펙 등). 시작할 때 한 번 읽는다 */
  references: Issue[];
  /** 시작할 때 옮겨 간 origin 기본 브랜치와 그 커밋 */
  base: { branch: string; commit: string };
  phase: Phase;
  stopped: { reason: HumanReason; detail: string[] } | null;
  /** 앞선 실행까지 포함한 claude 호출 비용 합계 */
  costUsd: number;
  /** 다음 실행에서 이어 쓸 세션의 누적 비용 */
  sessionCosts: SessionCosts;
  implementer: { sessionId: string; output: ImplementerOutput | null } | null;
  /** R2가 이어 쓸 R1 세션과, R1이 본 작업 트리 */
  reviewer: { sessionId: string; tree: string; issues: ReviewIssue[] } | null;
  /** 리뷰가 approve한 작업 트리. 커밋할 트리가 이와 다르면 다시 검사한다 */
  approvedTree: string | null;
  /** PR 본문에 붙일 게이트 루프 기록과 리뷰 결과. 둘 다 리뷰 R1을 새로 시작할 때 비운다 */
  gateLoops: GateLoop[];
  reviews: (Review & { round: Round })[];
};

type Step = { next: Phase } | { stop: HumanReason; detail: string[]; resume: Phase };

/** 게이트·리뷰에서 사람에게 넘겼다면, 사람이 작업 트리를 고친 뒤 게이트부터 다시 돌리고 리뷰는 R1부터 한다. */
const RECHECK: Phase = { at: 'gates', review: 1 };

/** 이 필드가 생기기 전의 state.json으로 이어 가면 리뷰 기록에 criteria가 없다 */
function countMet(criteria: CriterionCheck[] | undefined): string {
  const checks = criteria ?? [];
  return `${checks.filter((check) => check.met).length}/${checks.length}`;
}

/** 리뷰 R`before` 직전에 통과한 게이트 루프. 수정 워커 호출도 함께 담긴다 */
export type GateLoop = { before: Round; attempts: Attempt[] };

/** 루프가 하나면 표만 보인다. 여럿이면 마지막 루프를 펼치고 앞선 루프는 접는다 */
function renderGateLoops(loops: GateLoop[]): string[] {
  if (loops.length <= 1) return renderAttempts(loops[0]?.attempts ?? []);
  const title = (loop: GateLoop) => `리뷰 R${loop.before} 전 게이트 루프`;
  const last = loops.at(-1)!;
  return [
    ...loops
      .slice(0, -1)
      .flatMap((loop) => ['<details>', `<summary>${title(loop)}</summary>`, '', ...renderAttempts(loop.attempts), '', '</details>', '']),
    `**${title(last)}**`,
    '',
    ...renderAttempts(last.attempts),
  ];
}

/** PR 본문: 워커가 쓴 본문에 이슈를 닫는 줄이 없으면 붙이고, 게이트 기록과 리뷰 결과를 끝에 덧붙인다. */
export function composePrBody(
  body: string,
  issue: number,
  loops: GateLoop[],
  reviews: TicketState['reviews'],
  humanTodos: string[] = [],
): string {
  const closes = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?) #${issue}\\b`, 'i').test(body)
    ? body.trim()
    : `Closes #${issue}\n\n${body.trim()}`;
  const reviewLines = reviews.flatMap((review) => [
    `- R${review.round}: ${review.verdict} (완료 조건 ${countMet(review.criteria)})`,
    ...review.issues.map((issue) => `  - ${describeIssue(issue)}`),
  ]);
  const todos = humanTodos.length > 0 ? ['## 병합 전에 할 일', '', ...humanTodos.map((todo) => `- [ ] ${todo}`), ''] : [];
  return [closes, '', ...todos, '## 검사 기록', '', ...renderGateLoops(loops), '', '## 리뷰', '', ...reviewLines, ''].join('\n');
}

type TicketOptions = { restart: boolean; log: (line: string) => void };

/** 같은 이슈를 두 실행이 동시에 돌면 상태 파일과 작업 트리를 함께 고치므로, 이슈마다 잠금 파일로 하나만 돌린다. */
export async function runTicket(issueNumber: number, options: TicketOptions): Promise<number> {
  const repo = await findRepo(process.cwd());
  const dir = join(repo.gitDir, 'gateflow', `issue-${issueNumber}`);
  await mkdir(dir, { recursive: true });
  const lock = join(dir, 'lock');
  await acquireLock(lock, issueNumber);
  try {
    return await runUnlocked(issueNumber, options);
  } finally {
    await rm(lock, { force: true });
  }
}

async function acquireLock(path: string, issueNumber: number): Promise<void> {
  for (;;) {
    try {
      await writeFile(path, String(process.pid), { flag: 'wx' });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const pid = Number(await readFile(path, 'utf8').catch(() => ''));
    if (isAlive(pid)) {
      throw new GateflowError(
        `이슈 #${issueNumber}를 이미 다른 gateflow가 돌리고 있습니다(pid ${pid}). 끝나기를 기다리거나 그 프로세스를 멈춘 뒤 다시 실행하세요`,
      );
    }
    // 강제로 끝난 실행이 남긴 잠금이다
    await rm(path, { force: true });
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function runUnlocked(issueNumber: number, options: TicketOptions): Promise<number> {
  const { log } = options;
  const repo = await findRepo(process.cwd());
  const root = repo.root;
  const config = await loadConfig(join(repo.commonDir, 'gateflow', 'config.json'));
  const dir = join(repo.gitDir, 'gateflow', `issue-${issueNumber}`);
  const statePath = join(dir, 'state.json');
  if (options.restart) await rm(statePath, { force: true });
  const runDir = join(dir, 'runs', timestamp());
  await mkdir(runDir, { recursive: true });
  log(`기록: ${runDir}`);

  const attempts: Attempt[] = [];
  const workerChanges: WorkerChanges = { files: [], diffPaths: [] };
  let state = await loadState(statePath);
  const costBefore = state?.costUsd ?? 0;
  const spent = () => costBefore + attemptsCost(attempts);
  let calls = 0;
  let gateLoops = 0;

  let outcome: Outcome;
  try {
    if (!state || state.phase.at === 'baseline') {
      // 시작 게이트를 넘기 전에 멈췄으면 워커가 한 일이 없다. 그사이 기본 브랜치와 이슈가 바뀌었을 수 있으니 새로 시작한다.
      if (state) log('시작 게이트를 넘지 못한 앞선 실행을 버리고 새로 시작합니다');
      state = await start();
      await save();
    } else if (state.stopped) {
      log(`앞선 실행이 멈춘 곳(${state.stopped.reason})에서 이어 갑니다`);
      state.stopped = null;
    }
    outcome = await drive(state);
  } catch (error) {
    if (!(error instanceof GateflowError)) throw error;
    log(`오류: ${error.message}`);
    outcome = { kind: 'error', message: error.message };
  }
  if (state) {
    state.costUsd = spent();
    await save();
  }

  const report = renderReport({ attempts, outcome, maxFixes: config.maxFixes, runDir, workerChanges, totalCostUsd: spent() });
  await writeFile(join(runDir, 'report.md'), report);
  await writeFile(join(runDir, 'run.json'), JSON.stringify({ outcome, attempts, workerChanges }, null, 2));
  process.stdout.write(report);
  return outcomeExitCode(outcome);

  async function save(): Promise<void> {
    await writeFile(statePath, JSON.stringify(state, null, 2));
  }

  async function start(): Promise<TicketState> {
    if (!(await isClean(root))) {
      throw new GateflowError('작업 트리가 깨끗하지 않습니다. 변경을 커밋하거나 치운 뒤 다시 실행하세요');
    }
    const issue = await readIssue(root, issueNumber);
    const references: Issue[] = [];
    for (const number of referencedIssues(issue.body, issue.number)) {
      try {
        references.push(await readIssue(root, number));
      } catch (error) {
        // PR 번호이거나 지워진 이슈일 수 있다. 참조는 보조 자료라 읽지 못해도 계속한다.
        if (!(error instanceof GateflowError)) throw error;
        log(`참조 #${number}를 읽지 못해 건너뜁니다: ${error.message}`);
      }
    }
    const branch = await fetchDefaultBranch(root);
    await detachAt(root, `origin/${branch}`);
    log(`이슈 #${issue.number} "${issue.title}"를 origin/${branch} 위에서 시작합니다`);
    return {
      version: 1,
      issue,
      references,
      base: { branch, commit: await revParse(root, 'HEAD') },
      phase: { at: 'baseline' },
      stopped: null,
      costUsd: 0,
      sessionCosts: {},
      implementer: null,
      reviewer: null,
      approvedTree: null,
      gateLoops: [],
      reviews: [],
    };
  }

  async function drive(state: TicketState): Promise<Outcome> {
    for (;;) {
      const phase = state.phase;
      if (phase.at === 'done') return { kind: 'pr', url: phase.url };
      const step = await run(state, phase);
      state.costUsd = spent();
      if ('stop' in step) {
        state.phase = step.resume;
        state.stopped = { reason: step.stop, detail: step.detail };
        await save();
        return { kind: 'human', reason: step.stop, detail: step.detail };
      }
      state.phase = step.next;
      await save();
    }
  }

  function run(state: TicketState, phase: Exclude<Phase, { at: 'done' }>): Promise<Step> {
    switch (phase.at) {
      case 'baseline':
        return baseline();
      case 'ask':
        return ask(state);
      case 'implement':
        return implement(state);
      case 'answer':
        return answer(state, phase);
      case 'rename':
        return rename(state, phase);
      case 'gates':
        return gates(state, phase);
      case 'review':
        return review(state, phase);
      case 'revise':
        return revise(state, phase);
      case 'publish':
        return publish(state);
    }
  }

  /** 워커나 리뷰어를 부르기 직전에 본다. 넘었으면 같은 단계에서 다시 시작하도록 멈춘다. */
  function overBudget(resume: Phase): Step | null {
    if (spent() <= config.maxCostUsd) return null;
    return { stop: 'cost-limit', detail: [`$${spent().toFixed(2)} > maxCostUsd $${config.maxCostUsd}`], resume };
  }

  /** claude를 부르고 기록 표에 한 줄을 남긴다. 오류로 끝난 호출의 비용도 남긴다. */
  async function callClaude(
    state: TicketState,
    call: { label: string; name: string; args: string[]; prompt: string; describe?: (result: ClaudeResult) => string },
  ): Promise<ClaudeResult> {
    const name = `${++calls}-${call.name}`;
    await writeFile(join(runDir, `${name}.prompt.md`), call.prompt);
    let result: ClaudeResult;
    try {
      result = await runClaude(call.args, call.prompt, root, join(runDir, `${name}.json`));
    } catch (error) {
      if (error instanceof ClaudeError) {
        attempts.push(callAttempt(call.label, error.result, chargeCall(state.sessionCosts, error.result), '오류'));
      }
      throw error;
    }
    attempts.push(callAttempt(call.label, result, chargeCall(state.sessionCosts, result), call.describe?.(result)));
    return result;
  }

  /** 질문 확인이 만든 세션을 구현, 되묻기, 답 반영, 리뷰 반영이 이어 쓴다. */
  function callImplementer(state: TicketState, label: string, prompt: string): Promise<ClaudeResult> {
    const session: Session = { id: requireImplementer(state).sessionId, resume: true };
    log(`${label}: ${config.implementer.model}(${config.implementer.effort})에 맡깁니다`);
    return callClaude(state, { label, name: 'implementer', args: editorArgs(config.implementer, session, IMPLEMENTER_SCHEMA), prompt });
  }

  async function check(state: TicketState, raw: unknown): Promise<Checked> {
    const checked = checkImplementerOutput(raw, state.issue.title);
    if (checked.kind === 'ok' && !(await isValidBranchName(root, config.branchPrefix + checked.output.branch))) {
      return { kind: 'problems', problems: [branchProblem(config.branchPrefix + checked.output.branch)] };
    }
    return checked;
  }

  /** 구현 워커의 결과를 받아들인다. 형식이 틀리면 같은 세션에 `retries`번까지 되묻는다. */
  async function accept(state: TicketState, result: ClaudeResult, review: Round, retries = 1): Promise<Step> {
    const checked = await check(state, result.structured);
    if (checked.kind === 'problems') {
      const resume: Phase = { at: 'rename', review, problems: checked.problems };
      if (retries === 0) return { stop: 'invalid-output', detail: checked.problems, resume };
      const stop = overBudget(resume);
      if (stop) return stop;
      return accept(state, await callImplementer(state, '형식 재요청', renamePrompt(checked.problems)), review, retries - 1);
    }
    requireImplementer(state).output = checked.output;
    if (checked.output.undecided.length > 0) {
      return {
        stop: 'undecided',
        detail: [...checked.output.undecided, `답할 곳: ${state.issue.url}`],
        resume: { at: 'answer', commentsSeen: state.issue.comments.length, review, questions: checked.output.undecided },
      };
    }
    return { next: { at: 'gates', review } };
  }

  /**
   * 시작 커밋에서 게이트가 실패하면 의존성·환경 파일이 없거나 기본 브랜치가 원래 깨진 것이다. 워커가
   * 환경을 스스로 메우거나 관계없는 실패를 쫓지 않도록, 워커를 부르기 전에 멈춘다.
   */
  async function baseline(): Promise<Step> {
    const started = Date.now();
    const dir = join(runDir, 'baseline');
    await mkdir(dir, { recursive: true });
    const { runs, failed } = await runGates(config.gates, root, dir, 1, (gate) =>
      log(`[시작 게이트] ${gate.gate.name} ${gate.exitCode === 0 ? '통과' : '실패'} (${formatDuration(gate.durationMs)})`),
    );
    attempts.push({
      kind: 'gates',
      round: 1,
      label: '시작 게이트',
      durationMs: Date.now() - started,
      passed: runs.filter((gate) => gate.exitCode === 0).map((gate) => gate.gate.name),
      failed: failed?.gate.name ?? null,
    });
    if (failed) {
      throw new GateflowError(
        `구현 전 시작 커밋에서 게이트 ${failed.gate.name}가 실패했습니다. 의존성과 환경 파일이 준비됐는지, ` +
          `기본 브랜치가 원래 실패하는지 확인한 뒤 다시 실행하세요. 로그: ${failed.logPath}`,
      );
    }
    // 파일을 쓰는 게이트(포매터, 코드 생성 등)의 결과가 워커의 변경에 섞이지 않게 한다
    if (!(await isClean(root))) {
      throw new GateflowError(
        '시작 게이트가 작업 트리를 바꿨습니다. 게이트가 파일을 쓰지 않게 하거나 그 출력을 .gitignore에 넣은 뒤 다시 실행하세요.',
      );
    }
    return { next: { at: 'ask' } };
  }

  async function ask(state: TicketState): Promise<Step> {
    const stop = overBudget(state.phase);
    if (stop) return stop;
    // 앞선 호출이 도중에 실패했으면 세션이 반쯤 생겼을 수 있으니, 질문 확인은 늘 새 세션으로 시작한다.
    state.implementer = { sessionId: randomUUID(), output: null };
    log(`질문 확인: ${config.implementer.model}(${config.implementer.effort})에 맡깁니다`);
    const result = await callClaude(state, {
      label: '질문 확인',
      name: 'ask',
      args: readerArgs(config.implementer, { id: state.implementer.sessionId, resume: false }, QUESTIONS_SCHEMA),
      prompt: askPrompt(state.issue, state.references ?? []),
    });
    const questions = parseQuestions(result.structured);
    if (!questions) return { stop: 'invalid-output', detail: ['질문 확인 결과가 형식에 맞지 않는다'], resume: { at: 'ask' } };
    if (questions.length > 0) {
      return {
        stop: 'undecided',
        detail: [...questions, `답할 곳: ${state.issue.url}`],
        resume: { at: 'answer', commentsSeen: state.issue.comments.length, review: 1, questions },
      };
    }
    return { next: { at: 'implement' } };
  }

  async function implement(state: TicketState): Promise<Step> {
    const stop = overBudget(state.phase);
    if (stop) return stop;
    if (!state.implementer) return { next: { at: 'ask' } };
    return accept(state, await callImplementer(state, '구현', implementPrompt(config.gates, config.branchPrefix)), 1);
  }

  async function answer(state: TicketState, phase: Extract<Phase, { at: 'answer' }>): Promise<Step> {
    const issue = await readIssue(root, issueNumber);
    const fresh = issue.comments.slice(phase.commentsSeen);
    if (fresh.length === 0) {
      // 이 필드가 생기기 전의 state.json에는 questions가 없다
      const questions = phase.questions ?? [];
      return { stop: 'undecided', detail: ['이슈에 새 코멘트가 없습니다', ...questions, `답할 곳: ${issue.url}`], resume: phase };
    }
    const stop = overBudget(phase);
    if (stop) return stop;
    state.issue = issue;
    return accept(state, await callImplementer(state, '답 반영', answerPrompt(fresh, config.gates, config.branchPrefix)), phase.review);
  }

  async function rename(state: TicketState, phase: Extract<Phase, { at: 'rename' }>): Promise<Step> {
    const stop = overBudget(phase);
    if (stop) return stop;
    return accept(state, await callImplementer(state, '형식 재요청', renamePrompt(phase.problems)), phase.review, 0);
  }

  async function gates(state: TicketState, phase: Extract<Phase, { at: 'gates' }>): Promise<Step> {
    const first = attempts.length;
    const result = await runGateLoop({
      config,
      root,
      dir: join(runDir, `gates-${++gateLoops}`),
      log,
      attempts,
      workerChanges,
      beforeWorker: () => (spent() > config.maxCostUsd ? 'cost-limit' : null),
    });
    if (result.kind === 'pass') {
      // 이 필드가 생기기 전의 state.json에는 gateLoops가 없다
      const earlier = phase.review === 1 ? [] : (state.gateLoops ?? []);
      state.gateLoops = [...earlier, { before: phase.review, attempts: attempts.slice(first) }];
      return { next: { at: 'review', round: phase.review } };
    }
    if (result.reason === 'cost-limit') return { stop: 'cost-limit', detail: [`$${spent().toFixed(2)} > maxCostUsd $${config.maxCostUsd}`], resume: phase };
    return { stop: result.reason, detail: [], resume: RECHECK };
  }

  async function review(state: TicketState, phase: Extract<Phase, { at: 'review' }>): Promise<Step> {
    await assertAtBase(state);
    const stop = overBudget(phase);
    if (stop) return stop;
    const tree = await snapshotTree(root, join(runDir, 'index.tmp'));
    const whole = await diffTrees(root, state.base.commit, tree, { binary: false });
    if (whole.files.length === 0) return { stop: 'no-changes', detail: [], resume: RECHECK };
    const previous = phase.round === 2 ? state.reviewer : null;
    if (phase.round === 2 && !previous) throw new GateflowError('R2에 이어 쓸 리뷰어 세션이 상태 파일에 없습니다. --restart로 다시 시작하세요');
    const session: Session = previous ? { id: previous.sessionId, resume: true } : { id: randomUUID(), resume: false };
    const prompt = previous
      ? rereviewPrompt(state.issue, previous.issues, (await diffTrees(root, previous.tree, tree, { binary: false })).patch, config.gates)
      : reviewPrompt(state.issue, state.references ?? [], `origin/${state.base.branch}`, whole.patch, config.gates);
    if (phase.round === 1) state.reviews = [];

    log(`리뷰 R${phase.round}: ${config.reviewer.model}(${config.reviewer.effort})에 맡깁니다`);
    const result = await callClaude(state, {
      label: `리뷰 R${phase.round}`,
      name: `review-r${phase.round}`,
      args: readerArgs(config.reviewer, session, REVIEW_SCHEMA),
      prompt,
      describe: (call) => parseReview(call.structured)?.verdict ?? '형식 오류',
    });
    let parsed = parseReview(result.structured);
    if (!parsed) return { stop: 'review-invalid', detail: [`리뷰어 출력: ${runDir}`], resume: RECHECK };
    // 충족했다는 조건의 근거가 실제 파일·줄이 아니면 같은 세션에 한 번 되묻는다
    const problems = await evidenceProblems(parsed.criteria, (file) => lineCount(root, file));
    if (problems.length > 0) {
      const stop = overBudget(phase);
      if (stop) return stop;
      log(`리뷰 R${phase.round} 근거 재요청: 근거 ${problems.length}개가 실제 파일·줄을 가리키지 않습니다`);
      const retry = await callClaude(state, {
        label: `리뷰 R${phase.round} 근거 재요청`,
        name: `review-r${phase.round}-evidence`,
        args: readerArgs(config.reviewer, { id: session.id, resume: true }, REVIEW_SCHEMA),
        prompt: evidencePrompt(problems),
        describe: (call) => parseReview(call.structured)?.verdict ?? '형식 오류',
      });
      parsed = parseReview(retry.structured);
      if (!parsed) return { stop: 'review-invalid', detail: [`리뷰어 출력: ${runDir}`], resume: RECHECK };
      const remaining = await evidenceProblems(parsed.criteria, (file) => lineCount(root, file));
      if (remaining.length > 0) return { stop: 'review-invalid', detail: remaining, resume: RECHECK };
    }
    state.reviews.push({ round: phase.round, ...parsed });

    const decision = judgeReview(parsed, phase.round, acceptanceCriteria(state.issue.body).length);
    switch (decision.kind) {
      case 'approve':
        state.approvedTree = tree;
        return { next: { at: 'publish' } };
      case 'revise':
        state.reviewer = { sessionId: session.id, tree, issues: decision.issues };
        return { next: { at: 'revise', issues: decision.issues } };
      case 'human':
        return { stop: decision.reason, detail: parsed.issues.map(describeIssue), resume: RECHECK };
    }
  }

  async function revise(state: TicketState, phase: Extract<Phase, { at: 'revise' }>): Promise<Step> {
    const stop = overBudget(phase);
    if (stop) return stop;
    return accept(state, await callImplementer(state, '리뷰 반영', revisePrompt(phase.issues)), 2);
  }

  /** 다시 실행해도 같은 결과가 되도록, 이미 끝난 git·PR 단계는 실제 상태를 보고 건너뛴다. */
  async function publish(state: TicketState): Promise<Step> {
    const output = requireImplementer(state).output;
    if (!output) throw new GateflowError('상태 파일에 구현 워커의 결과가 없습니다. --restart로 다시 시작하세요');
    const branch = config.branchPrefix + output.branch;
    const committed = (await revParse(root, 'HEAD')) !== state.base.commit;
    if (!committed && (await snapshotTree(root, join(runDir, 'index.tmp'))) !== state.approvedTree) {
      log('리뷰한 뒤 작업 트리가 바뀌어 게이트부터 다시 검사합니다');
      return { next: RECHECK };
    }
    if ((await currentBranch(root)) !== branch) {
      await assertAtBase(state);
      if (await branchExists(root, branch)) {
        return { stop: 'branch-exists', detail: [`${branch}: 로컬이나 origin의 브랜치를 치운 뒤 다시 실행`], resume: { at: 'publish' } };
      }
      await createBranch(root, branch);
    }
    if (!committed) await commitAll(root, output.commitTitle);
    await push(root, branch);
    let url = await findPr(root, branch);
    if (!url) {
      const bodyPath = join(runDir, 'pr-body.md');
      // 이 칸이 생기기 전에 저장한 상태 파일에는 humanTodos가 없다
      await writeFile(bodyPath, composePrBody(output.prBody, issueNumber, state.gateLoops ?? [], state.reviews, output.humanTodos ?? []));
      url = await createPr(root, { title: output.prTitle, bodyPath, base: state.base.branch, head: branch });
    }
    log(`PR: ${url}`);
    for (const todo of output.humanTodos ?? []) log(`병합 전에 할 일: ${todo}`);
    return { next: { at: 'done', url } };
  }

  /** 금지 목록을 빠져나가 워커가 커밋하거나 브랜치를 옮겼으면 리뷰와 커밋의 기준이 틀어진다. */
  async function assertAtBase(state: TicketState): Promise<void> {
    const [head, branch] = await Promise.all([revParse(root, 'HEAD'), currentBranch(root)]);
    if (head !== state.base.commit || branch !== '') {
      throw new GateflowError(
        `HEAD가 시작한 커밋(${state.base.commit.slice(0, 7)}, 브랜치 없음)에서 벗어났습니다. 워커가 커밋하거나 브랜치를 옮겼을 수 있습니다. ` +
          `git switch --detach ${state.base.commit.slice(0, 7)} 등으로 되돌린 뒤 다시 실행하세요`,
      );
    }
  }
}

function requireImplementer(state: TicketState): NonNullable<TicketState['implementer']> {
  if (!state.implementer) throw new GateflowError('상태 파일에 구현 워커 세션이 없습니다. --restart로 다시 시작하세요');
  return state.implementer;
}

async function loadState(path: string): Promise<TicketState | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  let state: TicketState;
  try {
    state = JSON.parse(text) as TicketState;
  } catch {
    throw new GateflowError(`상태 파일이 올바른 JSON이 아닙니다: ${path}. --restart로 다시 시작하세요`);
  }
  if (state.version !== 1) throw new GateflowError(`상태 파일 형식을 알 수 없습니다: ${path}. --restart로 다시 시작하세요`);
  return state;
}

/** 저장소 안 파일의 줄 수. 파일이 아니거나, 심볼릭 링크를 따라가서라도 저장소 밖을 가리키면 null */
async function lineCount(root: string, file: string): Promise<number | null> {
  try {
    const path = await realpath(resolve(root, file));
    const inside = relative(await realpath(root), path);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
    if (!(await stat(path)).isFile()) return null;
    const text = await readFile(path, 'utf8');
    return text === '' ? 0 : text.replace(/\n$/, '').split('\n').length;
  } catch {
    return null;
  }
}
