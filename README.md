# gateflow

코딩 에이전트의 작업 흐름을 모델이 아니라 코드가 쥐는 워크플로입니다. 게이트(검사 명령)를 정해진 순서로 돌리고, 실패하면 수정 워커(Claude)를 불러 고치게 한 뒤 다시 검사합니다. 통과 여부는 모델이 아니라 게이트의 종료 코드가 정합니다.

> [!NOTE]
> 1차 범위(게이트 루프)를 구현했습니다. [2차 범위](#2차-범위-티켓-하나--pr)는 설계만 정했고 아직 구현하지 않았습니다.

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
| 권한 | `--permission-mode dontAsk`와 허용 목록(읽기·편집, 게이트 명령, `git diff`·`git status`, 읽기 전용 셸 명령 `head`·`tail`·`grep`·`wc`·`cat`·`ls`). 권한 우회 플래그는 쓰지 않음. 사용자 전역 설정과 MCP 서버는 읽지 않고 대상 저장소의 프로젝트 설정만 읽음. 2차에서 [금지 목록 방식](#워커-권한)으로 바꿈 |
| 워커 입력 | 실패한 게이트, 출력 마지막 80줄, 원문 로그 경로, 바뀐 파일 목록, 게이트 순서 |
| 원복 | 자동으로 되돌리지 않음. 바뀐 파일과 diff 경로를 보고만 함 |
| 기록 | 끝나면 시도별 시간·토큰·결과를 표로 출력 |

## 2차 범위: 티켓 하나 → PR

> [!NOTE]
> 설계만 정했습니다. 구현 전입니다.

구현할 준비가 된 GitHub 이슈(티켓) 하나를 받아, 구현부터 PR 생성까지 진행합니다. 머지는 사람이 합니다.

```sh
node <gateflow 경로>/src/cli.ts ticket <이슈 번호>
```

```text
시작 ─► 구현 워커 ─► 게이트 루프(1차) ─► 리뷰 R1 ─ approve ─► 커밋·push·PR: 종료 0
            │              │                 │
            │              │                 └ changes ─► 구현 워커가 수정 ─► 게이트 루프 ─► 리뷰 R2 ─ approve ─► 커밋·push·PR
            │              │                                                                  └ changes ─► 사람에게: 종료 2
            │              └ 상한 초과·같은 실패 반복 ─► 사람에게: 종료 2
            └ 정하지 못한 결정(undecided) ─► 사람에게: 종료 2
```

### 누가 무엇을 하나

| 맡는 쪽 | 하는 일 |
|---|---|
| 프로그램 | 단계 순서, git 조작(브랜치·커밋·push), PR 생성, 통과 판정, 형식 검증 |
| 구현 워커 | 파일을 고치고, 그 저장소의 관례에 맞춰 커밋·PR·브랜치 문장을 씀 |
| 리뷰어 | 읽기만 하고 판정 JSON을 냄 |

문장을 모델에게 맡기는 이유는 커밋 규칙, PR 틀, 브랜치 이름 규칙이 저장소마다 다르기 때문입니다. 언제 커밋하고 PR을 여는지는 프로그램이 정합니다. 게이트와 리뷰를 통과하지 않으면 PR이 열리지 않습니다.

### 결정

| 항목 | 결정 |
|---|---|
| 입력 | GitHub 이슈 번호 하나. `gh`로 제목, 본문, 코멘트를 읽음. 라벨은 확인하지 않음. 부모 이슈는 따라가지 않으므로 티켓은 본문만으로 완결돼야 함 |
| 시작 | 작업 트리가 깨끗해야 함(아니면 종료 1). `git fetch` 뒤 `origin/<기본 브랜치>`로 브랜치 없이(detached) 옮김. 원래 브랜치는 건드리지 않음 |
| 구현 워커 | `claude -p`, 기본 opus(medium). 수정 요청을 받으면 같은 세션을 `--resume`으로 이어 씀. 입력은 이슈 원문, 게이트 순서, "저장소의 `AGENTS.md`·`CLAUDE.md`와 이슈가 가리키는 문서를 먼저 읽고, 커밋·PR·브랜치 이름은 저장소 문서와 PR 틀, 최근 `git log`의 관례를 따른다"는 지시 |
| 구현 워커 출력 | 호출마다 `--json-schema`로 [아래 JSON](#구현-워커-출력)을 냄. `undecided`가 비어 있지 않으면 게이트로 넘어가지 않고 종료 2 |
| 리뷰어 | 구현 워커와 다른 새 `claude -p` 세션, 읽기 전용, 기본 sonnet(medium). 입력은 이슈 원문과 기본 브랜치 대비 diff(새 파일 포함) |
| 리뷰 판정 | 스키마를 통과한 [JSON](#리뷰-판정)만 믿음. 판정 규칙은 코드에 있음 |
| 리뷰 루프 | R1에서 `changes`면 구현 워커가 한 번 고치고, 게이트 루프를 거쳐 R2. R2는 같은 리뷰어 세션이 직전 이슈의 해결 여부와 수정이 만든 회귀만 봄. R2도 `changes`면 종료 2 |
| 커밋·PR | 모두 통과하면 프로그램이 `git switch -c <branchPrefix><branch>`, 커밋 1개, push, `gh pr create`(draft 아님, `--assignee @me`) 순서로 진행. 제목과 본문은 구현 워커의 마지막 JSON을 씀 |
| 본문 보충 | 본문에 `Closes #<번호>`가 없으면 프로그램이 붙임. 게이트 기록 표와 리뷰 결과는 모델이 아니라 프로그램이 본문 끝에 덧붙임 |
| 흔적 | 브랜치, 커밋, PR 어디에도 gateflow 이름을 남기지 않음 |
| 형식 검증 | `branch`는 `git check-ref-format`, 제목은 빈칸이 아닌 한 줄인지 검사. 어기면 같은 세션에 한 번 되묻고, 그래도 어기면 종료 2. 같은 이름의 브랜치가 로컬이나 원격에 있으면 종료 2 |
| 비용 | 호출마다 `total_cost_usd`를 더함. 워커나 리뷰어를 부르기 직전에 `maxCostUsd`를 넘었으면 종료 2. 기록 표에 합계를 보임 |

### 워커 권한

구현 워커와 수정 워커가 같은 권한을 씁니다. 1차의 허용 목록은 워커가 목록 밖 명령에서 자주 막혔습니다. 그래서 feature-skill처럼 넓게 열고, 금지 목록으로 막습니다. 빠져나간 변경은 게이트와 리뷰를 통과해야 커밋되고, 범위 밖 변경은 리뷰어가 사람에게 넘깁니다.

- 허용: Read, Grep, Glob, Edit, Write, Bash 전체. 권한 우회 플래그는 쓰지 않습니다.
- 금지(`--disallowedTools`):

| 묶음 | 명령 | 이유 |
|---|---|---|
| git 쓰기 | `commit`, `push`, `add`, `reset`, `restore`, `checkout`, `stash`, `switch`, `rebase`, `merge` | 브랜치와 커밋은 프로그램만 만짐 |
| GitHub | `gh` 전체 | PR은 프로그램이 엶 |
| 설치 | `npm`·`pnpm`·`yarn`의 `install`·`add` | 의존성 변경은 사람이 판단 |
| 네트워크 | `curl`, `wget` | |
| 삭제 | `rm -r`, `rm -rf` | 파일 하나를 지우는 `rm`은 허용 |

리뷰어는 Read, Grep, Glob과 `git diff`·`git log`·`git show`만 씁니다.

### 구현 워커 출력

```json
{
  "summary": "무엇을 바꿨는지",
  "undecided": ["이슈가 정하지 않아 사람이 정해야 할 결정"],
  "branch": "ticket-to-pr",
  "commitTitle": "...",
  "prTitle": "...",
  "prBody": "..."
}
```

### 리뷰 판정

```json
{
  "verdict": "approve",
  "issues": [{ "file": "src/x.ts", "line": 12, "category": "spec_miss", "summary": "..." }]
}
```

- `category`는 `spec_miss`(이슈의 요구를 빠뜨리거나 어김), `bug`, `out_of_scope`(이슈 범위 밖 파일 변경) 중 하나입니다.
- `approve`인데 `issues`가 있거나, `changes`인데 `issues`가 없으면 형식 오류로 보고 종료 2로 멈춥니다. 모델이 "통과"라고 쓰면서 지적을 남기는 모순을 코드가 막습니다.
- `out_of_scope`가 하나라도 있으면 구현 워커에게 보내지 않고 종료 2로 사람에게 넘깁니다. 실패한 게이트를 통과시키려고 원래 흔들리던 테스트까지 고치는 일을 여기서 잡습니다.

### 멈춘 뒤 다시 실행

진행 상태는 `<워크트리의 git 디렉터리>/gateflow/issue-<번호>/state.json`에 둡니다.

| 멈춘 이유 | 사람이 할 일 | 다시 실행하면 |
|---|---|---|
| `undecided` | 이슈에 코멘트로 답함 | 프로그램이 새 코멘트를 읽어 구현 워커의 같은 세션에 넘기고 계속함 |
| 게이트 상한, 리뷰 R2 `changes`, `out_of_scope` | 작업 트리를 직접 고침 | 구현은 건너뛰고 게이트 루프부터. 리뷰는 R1부터 다시 |
| 처음부터 다시 | 작업 트리를 직접 되돌림 | `--restart`를 붙이면 상태를 지우고 구현부터 다시 시작 |

작업 트리는 프로그램이 되돌리지 않습니다.

## 종료 코드

| 코드 | 뜻 | 다음 행동 |
|---|---|---|
| 0 | 게이트 루프: 모든 게이트 통과. `ticket`: PR을 열었고 주소를 출력 | 다음 단계로. `ticket`이면 PR을 검토하고 머지 |
| 1 | gateflow 자체 오류(설정 없음, 명령 실행 실패, 작업 트리가 깨끗하지 않음, git·`gh` 실패 등) | 오류 메시지를 보고 고친 뒤 다시 실행 |
| 2 | 사람 필요(수정 상한 초과, 같은 실패 반복). `ticket`은 `undecided`, 리뷰 R2 `changes`, `out_of_scope`, JSON 형식 오류, 브랜치 이름 충돌, 비용 상한 초과도 포함 | 기록을 읽고 사람이 판단. `ticket`은 [멈춘 뒤 다시 실행](#멈춘-뒤-다시-실행) 참고 |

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
  "worker": { "model": "sonnet", "effort": "medium" },
  "implementer": { "model": "opus", "effort": "medium" },
  "reviewer": { "model": "sonnet", "effort": "medium" },
  "branchPrefix": "",
  "maxCostUsd": 10
}
```

- `gates` 말고는 모두 생략할 수 있고, 위 값이 기본값입니다. `worker`는 수정 워커, `implementer`는 구현 워커입니다. `implementer`부터 아래 항목은 2차(`ticket`)에서만 씁니다.
- `branchPrefix`는 구현 워커가 정한 브랜치 이름 앞에 붙습니다. 예: `"me/"`.
- `run`은 `pnpm test`처럼 단순한 명령 하나로 둡니다. 수정 워커의 허용 목록에는 `run`으로 시작하는 명령만 들어가므로, `cd x && ...`나 파이프를 쓰면 워커가 그 게이트를 직접 돌려 볼 수 없습니다.
- 셸이 명령을 찾지 못하거나 실행하지 못하면(종료 126·127) 게이트 실패가 아니라 설정 오류(종료 1)로 봅니다.

## 구현 방침

- TypeScript, Node 22 이상에서 빌드 없이 실행합니다.
- 판정과 상태 전이는 입출력과 분리된 순수 함수로 둡니다.
- 판정 로직은 Vitest로, 흐름 전체는 가짜 `claude`와 가짜 게이트로 모델 없이 검증합니다.

## 단계

1. 게이트 루프: 구현함
2. 티켓 하나 → PR: 구현, 게이트 루프, 리뷰, PR 생성. [설계](#2차-범위-티켓-하나--pr)만 정함
3. 스펙 단계: 필요해질 때

미뤄 둔 개선은 이슈의 `backlog` 라벨로 관리합니다.

## 참고

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents): 워크플로와 에이전트의 구분
- [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
- [feature-skill](https://github.com/DEV-asdf-516/feature-skill): 상태 파일, 종료 코드 규약, 자동 원복 금지 설계를 참고
- [Ralph](https://github.com/snarktank/ralph)

## 라이선스

[MIT](LICENSE)
