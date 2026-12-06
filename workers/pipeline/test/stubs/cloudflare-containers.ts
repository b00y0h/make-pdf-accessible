export class Container<Env = unknown> {
  defaultPort?: number;
  sleepAfter?: string;
  envVars: Record<string, string> = {};
  constructor(
    _ctx: unknown,
    protected env: Env
  ) {}
}
export async function getRandom(): Promise<never> {
  throw new Error('containers are not available in unit tests');
}
