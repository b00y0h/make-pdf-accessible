// Running Workflow instances outlive a deploy: they go on with the new code, and each step
// they already finished is looked up by its name, so its saved result is used instead of
// running it again. A deploy that renames or removes a step therefore makes a running job
// redo that work (or, for a step that charges or announces, do it twice), and a deploy that
// adds a required parameter hands it `undefined` from every instance started before.
//
// This test keeps workflow-contract.json, the step names and parameters each Workflow had,
// and fails when a change would break instances already running:
//   - a step name that is gone: keep the old name, or, once no instance can still be on it,
//     move it to `retired` in workflow-contract.json;
//   - a new required parameter: make it optional (old instances do not have it).
// New steps and new optional parameters are fine: run with UPDATE_WORKFLOW_CONTRACT=1 to
// record them. In step names, `*` stands for an interpolated value (`batch ${n}` is
// `batch *`).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

interface WorkflowContract {
  file: string;
  params: string;
  steps: string[];
  /** Parameter names; a `?` marks an optional one. */
  fields: string[];
  retired: string[];
}

const ROOT = `${dirname(dirname(fileURLToPath(import.meta.url)))}/`;
const CONTRACT = `${ROOT}workflow-contract.json`;
const WORKFLOWS: Record<string, { file: string; params: string }> = {
  remediate: { file: 'src/remediate.ts', params: 'RemediateParams' },
  crawl: { file: 'src/crawl.ts', params: 'CrawlParams' },
};

const STEP_METHODS = new Set(['do', 'sleep', 'sleepUntil', 'waitForEvent']);

/** A step name as text: constants are followed to their value, anything else is `*`. */
function nameOf(
  node: ts.Expression,
  checker: ts.TypeChecker,
  depth = 0
): string {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    return (
      node.head.text +
      node.templateSpans
        .map((span) => {
          const inner = nameOf(span.expression, checker, depth + 1);
          return `${/[a-z]/i.test(inner) ? inner : '*'}${span.literal.text}`;
        })
        .join('')
    );
  }
  if (ts.isIdentifier(node) && depth < 5) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const
    ) {
      return nameOf(declaration.initializer, checker, depth + 1);
    }
  }
  return '*';
}

/** Step names and parameter fields of one Workflow, read from its source. */
export function scan(
  file: string,
  params: string
): { steps: string[]; fields: string[] } {
  const program = ts.createProgram([`${ROOT}${file}`], {
    target: ts.ScriptTarget.ES2022,
    allowImportingTsExtensions: true,
    noEmit: true,
    noResolve: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(`${ROOT}${file}`)!;
  const steps = new Set<string>();
  const fields: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      STEP_METHODS.has(node.expression.name.text) &&
      /(^|\.)step$/.test(node.expression.expression.getText(source)) &&
      node.arguments[0]
    ) {
      const first = node.arguments[0];
      steps.add(`${node.expression.name.text}: ${nameOf(first, checker)}`);
    }
    if (ts.isInterfaceDeclaration(node) && node.name.text === params) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && member.name) {
          fields.push(
            `${member.name.getText(source)}${member.questionToken ? '?' : ''}`
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { steps: [...steps].sort(), fields: fields.sort() };
}

function current(): Record<string, WorkflowContract> {
  const saved = load();
  return Object.fromEntries(
    Object.entries(WORKFLOWS).map(([name, { file, params }]) => [
      name,
      {
        file,
        params,
        ...scan(file, params),
        retired: saved[name]?.retired ?? [],
      },
    ])
  );
}

function load(): Record<string, WorkflowContract> {
  try {
    return JSON.parse(readFileSync(CONTRACT, 'utf8')) as Record<
      string,
      WorkflowContract
    >;
  } catch {
    return {};
  }
}

const optional = (field: string): boolean => field.endsWith('?');
const bare = (field: string): string => field.replace(/\?$/, '');

if (process.env.UPDATE_WORKFLOW_CONTRACT === '1') {
  writeFileSync(CONTRACT, `${JSON.stringify(current(), null, 2)}\n`);
}

describe('Workflow contract (workflow-contract.json)', () => {
  const saved = load();
  const now = current();
  const scanned = (name: string): WorkflowContract =>
    now[name] as WorkflowContract;

  for (const name of Object.keys(WORKFLOWS)) {
    describe(name, () => {
      it('is recorded', () => {
        expect(
          saved[name],
          'run with UPDATE_WORKFLOW_CONTRACT=1'
        ).toBeDefined();
      });

      it('keeps every step name a running instance may have finished', () => {
        const gone = (saved[name]?.steps ?? []).filter(
          (step) =>
            !scanned(name).steps.includes(step) &&
            !(saved[name]?.retired ?? []).includes(step)
        );
        expect(
          gone,
          'a running instance would run these steps again: keep the old names, or list ' +
            'them under `retired` once no instance can still be using them'
        ).toEqual([]);
      });

      it('adds no required parameter', () => {
        const before = new Set((saved[name]?.fields ?? []).map(bare));
        const added = scanned(name).fields.filter(
          (field) => !optional(field) && !before.has(bare(field))
        );
        const nowRequired = scanned(name).fields.filter(
          (field) =>
            !optional(field) &&
            (saved[name]?.fields ?? []).includes(`${field}?`)
        );
        expect(
          [...added, ...nowRequired],
          'instances started before this deploy do not have these: make them optional'
        ).toEqual([]);
      });

      it('has the recorded steps and parameters (UPDATE_WORKFLOW_CONTRACT=1 records new ones)', () => {
        expect(scanned(name).steps).toEqual(saved[name]?.steps);
        expect(scanned(name).fields).toEqual(saved[name]?.fields);
      });
    });
  }

  it('reads names, templates and optional fields', () => {
    const { steps, fields } = scan('src/crawl.ts', 'CrawlParams');
    expect(steps).toContain('do: batch *');
    // a const name is followed to its value
    expect(scan('src/remediate.ts', 'RemediateParams').steps).toContain(
      'do: page * ocr'
    );
    expect(fields).toEqual(['crawlId', 'maxPages', 'tenantId']);
    expect(scan('src/remediate.ts', 'RemediateParams').fields).toContain(
      'debugFailPages?'
    );
  });
});
