---
name: gateflow
description: Gate loop for finished implementations, and ticket-to-PR runs. Run the gate loop after code changes are done, before review or PR, when the repo has a gateflow config. Run `ticket <issue>` when the user hands over a ready GitHub issue to take to a PR.
---

구현을 마친 작업 트리의 최상위 폴더에서 실행한다.

```sh
node <이 스킬 폴더>/src/cli.ts
```

gateflow가 설정한 게이트를 순서대로 돌리고, 실패하면 수정 워커(`claude -p`)에 맡긴 뒤 처음부터 다시 돌린다.
기다리는 동안 같은 파일을 직접 고치지 않는다. 끝나면 표준 출력의 기록 표와 종료 코드로 다음 행동을 정한다.

| 종료 코드 | 다음 행동 |
|---|---|
| 0 | 모든 게이트 통과. 리뷰나 PR 단계로 넘어간다 |
| 1 | gateflow 오류. 메시지(설정 없음, 명령 실행 실패 등)를 고치고 다시 실행한다. 수정 도중에 났으면 워커가 바꾼 파일도 함께 확인한다 |
| 2 | 사람 필요. 기록 표, 실패 로그, 워커가 남긴 diff 경로를 사용자에게 보여 주고 판단을 받는다 |

수정 워커가 바꾼 파일은 자동으로 되돌리지 않는다. 출력에 나온 수정 회차별 diff(`fix-<n>.diff`)로 확인한다.

설정이 없으면(`설정 파일이 없습니다`) 사용자와 게이트 명령을 정해 출력에 나온 경로에 만든다.
형식은 [README](README.md#설정과-상태)에 있다.

## 이슈 하나를 PR까지

사용자가 구현할 준비가 된 이슈를 맡기면 대상 저장소 최상위에서 실행한다. 작업 트리가 깨끗하고, 의존성 설치와
환경 파일 준비가 끝나 있어야 한다.

```sh
node <이 스킬 폴더>/src/cli.ts ticket <이슈 번호>
```

시작 게이트, 질문 확인, 구현 워커, 게이트 루프, 리뷰어를 차례로 돌리고 통과하면 브랜치·커밋·push·PR까지 연다. 종료 0이면 출력의 PR 주소를
사용자에게 알린다. 머지는 사용자가 한다. 종료 2면 출력의 이유와 목록(정하지 못한 결정, 리뷰 지적)을 사용자에게
보여 준다. `undecided`는 사용자가 이슈에 코멘트로 답한 뒤 같은 명령을 다시 실행하면 이어 간다. 처음부터 다시 하려면
사용자가 작업 트리를 되돌린 뒤 `--restart`를 붙인다. 시작 게이트가 실패해 종료 1이면 워커는 아무것도 하지
않았다. 사용자에게 환경(의존성, 환경 파일)이나 기본 브랜치의 실패를 알린다. 고친 뒤 같은 명령을 다시 실행하면
기본 브랜치를 새로 받아 처음부터 시작하므로 `--restart`나 상태 파일 수정은 필요 없다.
