---
name: gateflow
description: Gate loop for finished implementations. Run it after code changes are done, before review or PR, when the repo has a gateflow config.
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
