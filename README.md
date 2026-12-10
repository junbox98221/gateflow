# gateflow

코딩 에이전트의 작업 흐름을 모델이 아니라 코드가 쥐는 워크플로입니다. 게이트(검사 명령)를 정해진 순서로 돌리고, 실패하면 수정 워커(Claude)를 불러 고치게 한 뒤 다시 검사합니다. 통과 여부는 모델이 아니라 게이트의 종료 코드가 정합니다.

> [!NOTE]
> 1차 범위(게이트 루프)를 구현했습니다. 다음 단계는 아래 [단계](#단계)에 있습니다.

## 사용법

Node 22.18 이상과 `claude` CLI가 필요합니다. 실행 의존성은 없습니다.

1. 대상 저장소의 `<git 공통 디렉터리>/gateflow/config.json`에 게이트를 적습니다. 형식은 [설정과 상태](#설정과-상태)에 있습니다.
2. 구현을 마친 작업 트리에서 실행합니다.

   ```sh
   node <gateflow 경로>/src/cli.ts
   ```

3. 끝나면 시도별 기록 표가 출력되고, [종료 코드](#종료-코드)로 결과를 알립니다.

에이전트가 쓸 수 있도록 [SKILL.md](SKILL.md)를 함께 둡니다. 개발할 때는 `pnpm install` 뒤 `pnpm check`(타입 검사)와 `pnpm test`(Vitest)를 돌립니다.

## 왜 만드나

에이전트 방식(모델이 지침 문서를 읽고 스스로 진행)은 유연하지만, 모델이 규칙을 잊거나 단계를 건너뛰거나 "통과했다"고 스스로 선언할 수 있습니다. gateflow는 기계로 판정할 수 있는 부분(순서, 재시도, 통과 판정)만 코드로 옮깁니다. 무엇을 고칠지는 여전히 모델이 정합니다.

## 1차 범위: 게이트 루프

```text
구현 끝 ─► 게이트 1 ─► 게이트 2 ─► 게이트 3 ─► 통과: 종료 0
              │           │           │
              └───────────┴───────────┘
                    실패 ─► 수정 워커 ─► 처음부터 다시
              상한 초과 또는 같은 실패 반복 ─► 사람에게: 종료 2
```

| 항목 | 결정 |
|---|---|
| 게이트 | 저장소 설정의 명령을 순서대로 실행. 실패하면 뒤 게이트는 건너뜀 |
| 반복 | 수정은 최대 3회. 같은 실패 지문(게이트와 오류 내용의 해시)이 2번 연속이면 멈춤 |
| 수정 워커 | `claude -p`. 한 번 실행하는 동안 같은 세션을 `--resume`으로 이어 씀. 기본 모델 sonnet(medium) |
| 권한 | `--permission-mode dontAsk`와 허용 목록(읽기·편집, 게이트 명령, `git diff`·`git status`, 읽기 전용 셸 명령 `head`·`tail`·`grep`·`wc`·`cat`·`ls`). 권한 우회 플래그는 쓰지 않음. 사용자 전역 설정과 MCP 서버는 읽지 않고 대상 저장소의 프로젝트 설정만 읽음 |
| 워커 입력 | 실패한 게이트, 출력 마지막 80줄, 원문 로그 경로, 바뀐 파일 목록, 게이트 순서 |
| 원복 | 자동으로 되돌리지 않음. 바뀐 파일과 diff 경로를 보고만 함 |
| 기록 | 끝나면 시도별 시간·토큰·결과를 표로 출력 |

## 종료 코드

| 코드 | 뜻 | 다음 행동 |
|---|---|---|
| 0 | 모든 게이트 통과 | 다음 단계로 |
| 1 | gateflow 자체 오류(설정 없음, 명령 실행 실패 등) | 오류 메시지를 보고 고친 뒤 다시 실행 |
| 2 | 사람 필요(수정 상한 초과, 같은 실패 반복) | 기록을 읽고 사람이 판단 |

## 설정과 상태

- 저장소별 설정: `<git 공통 디렉터리>/gateflow/config.json`. 대상 저장소에는 파일을 추가하지 않습니다.
- 실행 상태와 로그: `<워크트리의 git 디렉터리>/gateflow/`. 커밋 대상에서 저절로 빠집니다.

```json
{
  "gates": [
    { "name": "check", "run": "pnpm check" },
    { "name": "test", "run": "pnpm test" },
    { "name": "e2e", "run": "pnpm e2e" }
  ],
  "maxFixes": 3,
  "worker": { "model": "sonnet", "effort": "medium" }
}
```

- `maxFixes`와 `worker`는 생략할 수 있고, 위 값이 기본값입니다.
- `run`은 `pnpm test`처럼 단순한 명령 하나로 둡니다. 수정 워커의 허용 목록에는 `run`으로 시작하는 명령만 들어가므로, `cd x && ...`나 파이프를 쓰면 워커가 그 게이트를 직접 돌려 볼 수 없습니다.
- 셸이 명령을 찾지 못하거나 실행하지 못하면(종료 126·127) 게이트 실패가 아니라 설정 오류(종료 1)로 봅니다.

## 구현 방침

- TypeScript, Node 22 이상에서 빌드 없이 실행합니다.
- 판정과 상태 전이는 입출력과 분리된 순수 함수로 둡니다.
- 판정 로직은 Vitest로, 흐름 전체는 가짜 `claude`와 가짜 게이트로 모델 없이 검증합니다.

## 단계

1. 게이트 루프(지금)
2. 티켓 하나 → PR: 구현, 게이트 루프, 리뷰, PR 생성
3. 스펙 단계: 필요해질 때

미뤄 둔 개선은 이슈의 `backlog` 라벨로 관리합니다.

## 참고

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents): 워크플로와 에이전트의 구분
- [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
- [feature-skill](https://github.com/DEV-asdf-516/feature-skill): 상태 파일, 종료 코드 규약, 자동 원복 금지 설계를 참고
- [Ralph](https://github.com/snarktank/ralph)

## 라이선스

[MIT](LICENSE)
