import { readFile } from 'node:fs/promises';

/** gateflow 자신이 계속할 수 없는 오류. 종료 코드 1로 끝난다. */
export class GateflowError extends Error {}

export type Gate = { name: string; run: string };

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export type Config = {
  gates: Gate[];
  maxFixes: number;
  worker: { model: string; effort: Effort };
};

const DEFAULTS = { maxFixes: 3, model: 'sonnet', effort: 'medium' } as const;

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
    return { name: gate.name, run: gate.run };
  });
  const names = new Set(parsedGates.map((gate) => gate.name));
  if (names.size !== parsedGates.length) throw new GateflowError('게이트 이름이 겹칩니다');

  const maxFixes = raw.maxFixes ?? DEFAULTS.maxFixes;
  if (typeof maxFixes !== 'number' || !Number.isInteger(maxFixes) || maxFixes < 0) {
    throw new GateflowError('maxFixes는 0 이상의 정수여야 합니다');
  }

  const worker = raw.worker ?? {};
  if (!isObject(worker)) throw new GateflowError('worker는 객체여야 합니다');
  const model = worker.model ?? DEFAULTS.model;
  if (!isNonEmptyString(model)) throw new GateflowError('worker.model은 비어 있지 않은 문자열이어야 합니다');
  const effort = worker.effort ?? DEFAULTS.effort;
  if (!EFFORTS.includes(effort as Effort)) {
    throw new GateflowError(`worker.effort는 ${EFFORTS.join(', ')} 중 하나여야 합니다`);
  }

  return { gates: parsedGates, maxFixes, worker: { model, effort: effort as Effort } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
