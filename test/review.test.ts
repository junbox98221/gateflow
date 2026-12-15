import { describe, expect, it } from 'vitest';
import { READER_RULE } from '../src/claude.ts';
import { askPrompt, checkImplementerOutput } from '../src/implementer.ts';
import { acceptanceCriteria, evidenceProblems, evidenceRefs, judgeReview, parseReview, rereviewPrompt, reviewPrompt, type ReviewIssue } from '../src/review.ts';
import { referencedIssues } from '../src/github.ts';
import { composePrBody } from '../src/ticket.ts';

const issue = (category: ReviewIssue['category']): ReviewIssue => ({ file: 'a.ts', line: 3, category, summary: 's' });

const met = { criterion: '조건', met: true, evidence: 'a.ts:3' };
const unmet = { ...met, met: false };

describe('judgeReview', () => {
  it.each([
    ['approve, 지적 없음, 조건 충족', { verdict: 'approve', criteria: [met], issues: [] }, 1, 0, { kind: 'approve' }],
    ['R1 changes', { verdict: 'changes', criteria: [unmet], issues: [issue('bug')] }, 1, 0, { kind: 'revise', issues: [issue('bug')] }],
    ['R2 changes', { verdict: 'changes', criteria: [unmet], issues: [issue('bug')] }, 2, 0, { kind: 'human', reason: 'review-changes' }],
    ['approve인데 지적 있음', { verdict: 'approve', criteria: [met], issues: [issue('bug')] }, 1, 0, { kind: 'human', reason: 'review-invalid' }],
    ['changes인데 지적 없음', { verdict: 'changes', criteria: [met], issues: [] }, 1, 0, { kind: 'human', reason: 'review-invalid' }],
    ['approve인데 못 채운 조건', { verdict: 'approve', criteria: [met, unmet], issues: [] }, 1, 0, { kind: 'human', reason: 'review-invalid' }],
    ['조건 판정이 없음', { verdict: 'approve', criteria: [], issues: [] }, 1, 0, { kind: 'human', reason: 'review-invalid' }],
    ['체크박스 수와 판정 수가 다름', { verdict: 'approve', criteria: [met], issues: [] }, 1, 2, { kind: 'human', reason: 'review-invalid' }],
    ['근거가 빔', { verdict: 'approve', criteria: [{ ...met, evidence: ' ' }], issues: [] }, 1, 0, { kind: 'human', reason: 'review-invalid' }],
    [
      '범위 밖 변경이 하나라도 있음',
      { verdict: 'changes', criteria: [met], issues: [issue('bug'), issue('out_of_scope')] },
      1,
      0,
      { kind: 'human', reason: 'out-of-scope' },
    ],
  ] as const)('%s', (_label, review, round, expected, decision) => {
    expect(judgeReview({ verdict: review.verdict, criteria: [...review.criteria], issues: [...review.issues] }, round, expected)).toEqual(
      decision,
    );
  });
});

describe('evidenceRefs', () => {
  it('파일:줄과 파일:시작-끝을 여러 개 뽑고, 백틱과 열 번호는 버린다', () => {
    expect(evidenceRefs('`src/list.tsx:40`, src/a.ts:12-20 그리고 b.ts:3:7')).toEqual([
      { file: 'src/list.tsx', line: 40, end: 40 },
      { file: 'src/a.ts', line: 12, end: 20 },
      { file: 'b.ts', line: 3, end: 3 },
    ]);
  });

  it('GitHub식 #L12와 :L12-L20도 뽑는다', () => {
    expect(evidenceRefs('src/routes/$id.tsx#L12, app/[id]/page.tsx:L3-L5')).toEqual([
      { file: 'src/routes/$id.tsx', line: 12, end: 12 },
      { file: 'app/[id]/page.tsx', line: 3, end: 5 },
    ]);
  });

  it('파일:줄이 없으면 빈 목록', () => {
    expect(evidenceRefs('구현함')).toEqual([]);
  });
});

describe('evidenceProblems', () => {
  const files: Record<string, number> = { 'a.ts': 10 };
  const lineCount = async (file: string) => files[file] ?? null;

  it('충족한 조건의 근거만 보고, 없는 파일·범위 밖 줄·형식 없음을 문제로 돌려준다', async () => {
    const problems = await evidenceProblems(
      [
        { criterion: '맞음', met: true, evidence: 'a.ts:1-10' },
        { criterion: '못 채움', met: false, evidence: '없음' },
        { criterion: '없는 파일', met: true, evidence: 'b.ts:1' },
        { criterion: '범위 밖', met: true, evidence: 'a.ts:8-12' },
        { criterion: '형식 없음', met: true, evidence: '구현함' },
      ],
      lineCount,
    );
    expect(problems).toEqual([
      '조건 "없는 파일"의 근거 "b.ts:1": b.ts는 이 저장소의 파일이 아니다',
      '조건 "범위 밖"의 근거 "a.ts:8-12": a.ts는 10줄이라 8-12줄이 없다',
      '조건 "형식 없음"의 근거 "구현함": `파일:줄` 형식이 없다',
    ]);
  });
});

describe('evidenceProblems의 파일이 아닌 토큰', () => {
  const lineCount = async (file: string) => (file === 'a.ts' ? 10 : null);

  it('저장소 파일을 가리키는 근거가 있으면 시각·URL 같은 토큰은 무시한다', async () => {
    expect(
      await evidenceProblems([{ criterion: '조건', met: true, evidence: 'a.ts:3에서 10:30 이후 https://x.dev/y.ts:12 형식으로 보인다' }], lineCount),
    ).toEqual([]);
  });
});

describe('acceptanceCriteria', () => {
  it('체크박스 줄만 뽑는다', () => {
    expect(acceptanceCriteria('## AC\n\n- [ ] 표가 나온다\n- [x] 등록한다  \n* [ ] 삭제는 없다\n- 그냥 줄\n-')).toEqual([
      '표가 나온다',
      '등록한다',
      '삭제는 없다',
    ]);
  });

  it('펜스 코드 블록 안의 체크박스는 세지 않고, 조건 안의 인라인 코드는 남긴다', () => {
    expect(acceptanceCriteria('- [ ] `greet()`가 있다\n\n```md\n- [ ] 예시\n```\n- [ ] 끝')).toEqual(['`greet()`가 있다', '끝']);
  });
});

describe('parseReview', () => {
  it('스키마에 맞는 판정만 받는다', () => {
    expect(parseReview({ verdict: 'approve', criteria: [met], issues: [] })).toEqual({ verdict: 'approve', criteria: [met], issues: [] });
    expect(parseReview({ verdict: 'changes', criteria: [], issues: [{ ...issue('bug'), line: null }] })?.issues[0]?.line).toBeNull();
    expect(parseReview(null)).toBeNull();
    expect(parseReview({ verdict: 'approve', issues: [] })).toBeNull();
    expect(parseReview({ verdict: 'approve', criteria: [{ criterion: 'x', met: 'yes', evidence: '' }], issues: [] })).toBeNull();
    expect(parseReview({ verdict: 'lgtm', criteria: [], issues: [] })).toBeNull();
    expect(parseReview({ verdict: 'changes', criteria: [], issues: [{ ...issue('bug'), category: 'style' }] })).toBeNull();
    expect(parseReview({ verdict: 'changes', criteria: [], issues: [{ ...issue('bug'), line: 1.5 }] })).toBeNull();
  });
});

describe('checkImplementerOutput', () => {
  const valid = { summary: 's', undecided: [], humanTodos: [], branch: 'b', commitTitle: 'c', prTitle: 'feat: 기능 추가', prBody: '' };

  it('필드가 모두 있고 제목이 한 줄이면 받는다', () => {
    expect(checkImplementerOutput(valid, '기능 추가')).toEqual({ kind: 'ok', output: valid });
  });

  it('PR 제목에 이슈 제목이 그대로 없으면 문제로 돌려준다', () => {
    expect(checkImplementerOutput({ ...valid, prTitle: 'feat: 기능 파일을 더함' }, '기능 추가')).toEqual({
      kind: 'problems',
      problems: ['prTitle에 이슈 제목 "기능 추가"를 그대로 넣는다(예: `feat: 기능 추가`)'],
    });
  });

  it('빠진 필드, 여러 줄이거나 빈 제목을 문제로 돌려준다', () => {
    expect(checkImplementerOutput(null, '기능 추가')).toEqual({ kind: 'problems', problems: ['구조화 결과(JSON)가 없다'] });
    expect(checkImplementerOutput({ ...valid, branch: undefined, undecided: 'x' }, '기능 추가')).toEqual({
      kind: 'problems',
      problems: ['필드가 없거나 형식이 틀렸다: branch, undecided'],
    });
    expect(checkImplementerOutput({ ...valid, commitTitle: 'a\nb', prTitle: ' ' }, '기능 추가')).toEqual({
      kind: 'problems',
      problems: ['commitTitle는 빈칸이 아닌 한 줄이어야 한다', 'prTitle는 빈칸이 아닌 한 줄이어야 한다'],
    });
  });
});

describe('composePrBody', () => {
  const passed = { kind: 'gates' as const, round: 1, durationMs: 1000, passed: ['test'], failed: null };
  const gates = [{ before: 1 as const, attempts: [passed] }];

  it('이슈를 닫는 줄이 없으면 앞에 붙이고, 게이트 기록과 리뷰 결과를 끝에 붙인다', () => {
    const body = composePrBody('본문\n', 4, gates, [{ round: 1, verdict: 'changes', criteria: [met, unmet], issues: [issue('bug')] }]);
    expect(body).toMatch(/^Closes #4\n\n본문\n\n## 검사 기록\n/);
    expect(body).toContain('| 1 | 게이트 1회차 | 모두 통과 | 1.0s | - |');
    expect(body).toContain('## 리뷰\n\n- R1: changes (완료 조건 1/2)\n  - [bug] a.ts:3: s\n');
    expect(body).not.toContain('<details>');
  });

  it('게이트 루프가 여럿이면 앞선 루프는 접고 마지막 루프를 펼친다', () => {
    const failed = { ...passed, failed: 'test', passed: [] };
    const loops = [
      { before: 1 as const, attempts: [failed, { ...passed, round: 2 }] },
      { before: 2 as const, attempts: [passed] },
    ];
    const body = composePrBody('본문', 4, loops, []);
    expect(body).toContain(
      '## 검사 기록\n\n<details>\n<summary>리뷰 R1 전 게이트 루프</summary>\n\n| # | 단계 | 결과 | 시간 | 토큰 입력/출력 (비용) |\n|---|---|---|---|---|\n| 1 | 게이트 1회차 | test 실패 |',
    );
    expect(body).toContain('| 2 | 게이트 2회차 | 모두 통과 | 1.0s | - |\n\n</details>\n\n**리뷰 R2 전 게이트 루프**\n\n| # |');
  });

  it('병합 전에 사람이 할 일이 있으면 본문 끝, 검사 기록 앞에 체크박스로 붙인다', () => {
    const body = composePrBody('본문', 4, [], [], ['Vercel에 X를 넣는다']);
    expect(body).toContain('본문\n\n## 병합 전에 할 일\n\n- [ ] Vercel에 X를 넣는다\n\n## 검사 기록');
    expect(composePrBody('본문', 4, [], [], [])).not.toContain('병합 전에 할 일');
  });

  it('닫는 키워드가 이미 있으면 붙이지 않고, 다른 번호는 같은 이슈로 보지 않는다', () => {
    expect(composePrBody('Fixes #4', 4, [], [])).toMatch(/^Fixes #4\n/);
    expect(composePrBody('Closes #40', 4, [], [])).toMatch(/^Closes #4\n\nCloses #40/);
  });
});

describe('읽기 호출 프롬프트', () => {
  const target = { number: 7, title: '제목', body: '- [ ] 조건', url: 'https://example.com/7', comments: [] };
  const gates = [
    { name: 'check', run: 'pnpm check', timeoutSec: 60 },
    { name: 'test', run: 'pnpm test', timeoutSec: 60 },
  ];

  it('리뷰어에게 리뷰 직전에 통과한 게이트와 명령을 알린다', () => {
    for (const prompt of [
      reviewPrompt(target, [], 'origin/main', '+a', gates),
      rereviewPrompt(target, [issue('bug')], '+b', gates),
    ]) {
      expect(prompt).toContain('아래 게이트가 모두 통과했다');
      expect(prompt).toContain('1. check: `pnpm check`\n2. test: `pnpm test`');
    }
  });

  it('질문 확인과 리뷰어에게 Bash에서 거부되는 명령을 알린다', () => {
    expect(askPrompt(target, [])).toContain(READER_RULE);
    expect(reviewPrompt(target, [], 'origin/main', '+a', gates)).toContain(READER_RULE);
  });
});

describe('referencedIssues', () => {
  it('본문의 #번호를 중복 없이 순서대로 뽑고, 자기 자신과 다른 저장소·앵커는 뺀다', () => {
    expect(referencedIssues('- 스펙: #1\n- 부모 #3, 다시 #1, 자기 #10\nother/repo#7 url#8 &#9;', 10)).toEqual([1, 3]);
  });

  it('5개까지만 읽는다', () => {
    expect(referencedIssues('#1 #2 #3 #4 #5 #6 #7', 99)).toEqual([1, 2, 3, 4, 5]);
  });

  it('코드 블록, 인라인 코드, #0은 참조로 보지 않는다', () => {
    expect(referencedIssues('색 `#333`, #0\n```css\ncolor: #123;\n```\n스펙 #2', 9)).toEqual([2]);
  });
});
