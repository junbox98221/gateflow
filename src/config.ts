import { readFile } from 'node:fs/promises';

/** setTimeout이 받는 가장 긴 시간(2^31-1 ms)을 초로 */
export const MAX_TIMEOUT_SEC = 2_147_483;

/** gateflow 자신이 계속할 수 없는 오류. 종료 코드 1로 끝난다. */
export class GateflowError extends Error {}

/** timeoutSec: 이 시간 안에 끝나지 않으면 명령을 프로세스 그룹째 멈추고 실패로 본다 */
export type Gate = { name: string; run: string; timeoutSec: number };

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export type Role = { model: string; effort: Effort };

export type Config = {
  gates: Gate[];
  maxFixes: number;
  /** 게이트 실패를 고치는 수정 워커 */
  worker: Role;
  /** `ticket`: 이슈를 구현하는 워커 */
  implementer: Role;
  /** `ticket`: 읽기만 하는 리뷰어 */
  reviewer: Role;
  branchPrefix: string;
  maxCostUsd: number;
};

const DEFAULTS = {
  maxFixes: 3,
  gateTimeoutSec: 1800,
  worker: { model: 'sonnet', effort: 'medium' },
  implementer: { model: 'opus', effort: 'medium' },
  reviewer: { model: 'sonnet', effort: 'medium' },
  branchPrefix: '',
  maxCostUsd: 10,
} as const;

export async function loadConfig(path: string): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new GateflowError(`설정 파일이 없습니다: ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new GateflowError(`설정 파일이 올바른 JSON이 아닙니다: ${path}: ${(error as Error).message}`);
  }
  return parseConfig(raw);
}

export function parseConfig(raw: unknown): Config {
  if (!isObject(raw)) throw new GateflowError('설정은 JSON 객체여야 합니다');

  const gates = raw.gates;
  if (!Array.isArray(gates) || gates.length === 0) {
    throw new GateflowError('gates는 비어 있지 않은 배열이어야 합니다');
  }
  const parsedGates = gates.map((gate, index): Gate => {
    if (!isObject(gate) || !isNonEmptyString(gate.name) || !isNonEmptyString(gate.run)) {
      throw new GateflowError(`gates[${index}]에는 비어 있지 않은 name과 run 문자열이 있어야 합니다`);
    }
    const timeoutSec = gate.timeoutSec ?? DEFAULTS.gateTimeoutSec;
    if (typeof timeoutSec !== 'number' || !(timeoutSec > 0) || timeoutSec > MAX_TIMEOUT_SEC) {
      throw new GateflowError(`gates[${index}].timeoutSec는 0보다 크고 ${MAX_TIMEOUT_SEC} 이하인 수여야 합니다`);
    }
    return { name: gate.name, run: gate.run, timeoutSec };
  });
  const names = new Set(parsedGates.map((gate) => gate.name));
  if (names.size !== parsedGates.length) throw new GateflowError('게이트 이름이 겹칩니다');

  const maxFixes = raw.maxFixes ?? DEFAULTS.maxFixes;
  if (typeof maxFixes !== 'number' || !Number.isInteger(maxFixes) || maxFixes < 0) {
    throw new GateflowError('maxFixes는 0 이상의 정수여야 합니다');
  }

  const branchPrefix = raw.branchPrefix ?? DEFAULTS.branchPrefix;
  if (typeof branchPrefix !== 'string') throw new GateflowError('branchPrefix는 문자열이어야 합니다');

  const maxCostUsd = raw.maxCostUsd ?? DEFAULTS.maxCostUsd;
  if (typeof maxCostUsd !== 'number' || !(maxCostUsd > 0)) {
    throw new GateflowError('maxCostUsd는 0보다 큰 수여야 합니다');
  }

  return {
    gates: parsedGates,
    maxFixes,
    worker: parseRole(raw, 'worker'),
    implementer: parseRole(raw, 'implementer'),
    reviewer: parseRole(raw, 'reviewer'),
    branchPrefix,
    maxCostUsd,
  };
}

function parseRole(raw: Record<string, unknown>, key: 'worker' | 'implementer' | 'reviewer'): Role {
  const role = raw[key] ?? {};
  if (!isObject(role)) throw new GateflowError(`${key}는 객체여야 합니다`);
  const model = role.model ?? DEFAULTS[key].model;
  if (!isNonEmptyString(model)) throw new GateflowError(`${key}.model은 비어 있지 않은 문자열이어야 합니다`);
  const effort = role.effort ?? DEFAULTS[key].effort;
  if (!EFFORTS.includes(effort as Effort)) {
    throw new GateflowError(`${key}.effort는 ${EFFORTS.join(', ')} 중 하나여야 합니다`);
  }
  return { model, effort: effort as Effort };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
