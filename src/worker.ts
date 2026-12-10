import { DENIED_COMMANDS, fenced } from './claude.ts';
import type { Gate } from './config.ts';
import { lastLines } from './loop.ts';

export const TAIL_LINES = 80;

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

/** 수정 워커에게 줄 프롬프트. */
export function buildPrompt(failure: FailureReport): string {
  const files = failure.changedFiles.length > 0 ? failure.changedFiles.map((file) => `- ${file}`).join('\n') : '(없음)';
  const opening = failure.retry
    ? '앞선 수정 뒤 게이트를 처음부터 다시 돌렸고, 다시 실패했다.'
    : '구현을 마친 작업 트리에서 게이트 검사가 실패했다.';

  return `${opening} 실패 원인을 고쳐 모든 게이트가 통과하게 하라.

실패한 게이트: ${failure.gate.name} (\`${failure.gate.run}\`), 종료 코드 ${failure.exitCode}
원문 로그: ${failure.logPath}

게이트 순서(앞 게이트가 실패하면 뒤 게이트는 돌지 않았다):
${gateOrder(failure.gates)}

HEAD와 다른 파일:
${files}

출력 마지막 ${TAIL_LINES}줄:
${fenced(lastLines(failure.output, TAIL_LINES))}

규칙:
- 실패의 원인을 고친다. 테스트를 지우거나 건너뛰게 하거나 검사 설정을 느슨하게 해서 통과시키지 않는다.
- 실패와 관계없는 파일은 고치지 않는다.
- 고친 뒤에는 실패한 게이트 명령(\`${failure.gate.run}\`)을 직접 실행해 통과하는지 확인한다. 끝나면 gateflow가 모든 게이트를 처음부터 다시 돌린다.
- ${deniedRule()}
- 마지막 답에는 무엇을 왜 바꿨는지 세 줄 이내로 적는다.
`;
}

export function gateOrder(gates: Gate[]): string {
  return gates.map((gate, index) => `${index + 1}. ${gate.name}: \`${gate.run}\``).join('\n');
}

/** 구현·수정 워커에게 알리는 Bash 금지 목록. */
export function deniedRule(): string {
  return `Bash는 대부분 쓸 수 있지만 ${DENIED_COMMANDS.join(', ')}는 막혀 있다. 커밋, 브랜치 이동, 변경 되돌리기는 하지 않는다.`;
}
