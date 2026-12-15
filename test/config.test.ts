import { describe, expect, it } from 'vitest';
import { GateflowError, parseConfig } from '../src/config.ts';

describe('parseConfig', () => {
  it('생략한 값은 기본값으로 채운다', () => {
    expect(parseConfig({ gates: [{ name: 'check', run: 'pnpm check' }] })).toEqual({
      gates: [{ name: 'check', run: 'pnpm check', timeoutSec: 1800 }],
      maxFixes: 3,
      worker: { model: 'sonnet', effort: 'medium' },
      implementer: { model: 'opus', effort: 'medium' },
      reviewer: { model: 'sonnet', effort: 'medium' },
      branchPrefix: '',
      maxCostUsd: 10,
    });
  });

  it.each([
    ['객체가 아님', []],
    ['게이트 없음', { gates: [] }],
    ['run 없음', { gates: [{ name: 'check' }] }],
    ['이름 중복', { gates: [{ name: 'a', run: 'x' }, { name: 'a', run: 'y' }] }],
    ['maxFixes 음수', { gates: [{ name: 'a', run: 'x' }], maxFixes: -1 }],
    ['maxFixes 소수', { gates: [{ name: 'a', run: 'x' }], maxFixes: 1.5 }],
    ['effort 오타', { gates: [{ name: 'a', run: 'x' }], worker: { effort: 'mid' } }],
    ['reviewer 모델 빈칸', { gates: [{ name: 'a', run: 'x' }], reviewer: { model: ' ' } }],
    ['branchPrefix 숫자', { gates: [{ name: 'a', run: 'x' }], branchPrefix: 1 }],
    ['maxCostUsd 0', { gates: [{ name: 'a', run: 'x' }], maxCostUsd: 0 }],
    ['timeoutSec 0', { gates: [{ name: 'a', run: 'x', timeoutSec: 0 }] }],
    ['timeoutSec가 setTimeout 상한 초과', { gates: [{ name: 'a', run: 'x', timeoutSec: 3_000_000 }] }],
    ['timeoutSec 문자열', { gates: [{ name: 'a', run: 'x', timeoutSec: '60' }] }],
  ])('%s이면 GateflowError', (_label, raw) => {
    expect(() => parseConfig(raw)).toThrow(GateflowError);
  });
});
