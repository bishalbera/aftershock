import ts from 'typescript';
import type { Scenario } from '../../scenarios.ts';

export type Assertion = 'persisted-rows' | 'overlap-row-count';
export type Binding = { name: string; scenario: Scenario; line: number; assertion: Assertion };

// Token matching over parsed statements keeps comments and formatting irrelevant
// without allowing arbitrary expressions, shadowed bindings, or extra effects.
function tokens(text: string) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const values: unknown[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    values.push([kind, kind === ts.SyntaxKind.StringLiteral ? scanner.getTokenValue() : scanner.getTokenText()]);
  }
  return JSON.stringify(values);
}

const imports = ["import assert from 'node:assert/strict';", "import test from 'node:test';",
  "import { runTrial } from '../../src/harness/index.ts';"].map(tokens);
const common = ["assert.equal(verdict, 'PASS');"].map(tokens);
const patterns = {
  'lost-ack': {
    destructure: 'const { commit, beforeRetry, rows, replies } = evidence;',
    target: 'assert.deepEqual(rows, beforeRetry);', assertion: 'persisted-rows',
    allowed: ["assert.equal(evidence.stoppedBy, 'SIGKILL');", 'assert.equal(beforeRetry?.length, 1);',
      'const original = beforeRetry[0].ticketId;', 'assert.equal(commit?.ticketId, original);',
      "assert.deepEqual(replies, [{ deliveryId: 'delivery-2', ticketId: original }]);"],
  },
  concurrent: {
    destructure: 'const { overlap, rows, replies } = evidence;',
    target: 'assert.equal(rows?.length, 1);', assertion: 'overlap-row-count',
    allowed: ["assert.deepEqual(overlap?.toSorted(), ['delivery-1', 'delivery-2']);", 'const stored = rows[0].ticketId;',
      'assert.deepEqual(replies.map(reply => reply.ticketId), [stored, stored]);'],
  },
} as const;

export function bindAssertions(source: string): Map<string, Binding> {
  const file = ts.createSourceFile('retry.test.ts', source, ts.ScriptTarget.Latest, true);
  const results = new Map<string, Binding>();
  const seenImports = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) {
      const key = tokens(statement.getText(file));
      if (!imports.includes(key) || seenImports.has(key)) return new Map();
      seenImports.add(key);
      continue;
    }
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return new Map();
    const { expression, arguments: args } = statement.expression;
    const [name, fn] = args;
    if (!ts.isIdentifier(expression) || expression.text !== 'test' || args.length !== 2 ||
        !ts.isStringLiteral(name) || !name.text.trim() || name.text.length > 240 || results.has(name.text) ||
        !ts.isArrowFunction(fn) || fn.parameters.length || !fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ||
        !ts.isBlock(fn.body)) return new Map();
    const [trial, destructure, ...rest] = fn.body.statements;
    if (!trial || !destructure) return new Map();
    const scenario = (['lost-ack', 'concurrent'] as const).find(value => tokens(trial.getText(file)) ===
      tokens(`const { verdict, evidence } = await runTrial('${value}');`));
    if (!scenario) return new Map();
    const pattern = patterns[scenario];
    if (tokens(destructure.getText(file)) !== tokens(pattern.destructure)) return new Map();
    const target = tokens(pattern.target);
    const allowed = new Set([target, ...common, ...pattern.allowed.map(tokens)]);
    const forms = rest.map(node => tokens(node.getText(file)));
    if (new Set(forms).size !== forms.length || forms.some(form => !allowed.has(form)) || !forms.includes(target)) return new Map();
    const index = forms.indexOf(target);
    const line = file.getLineAndCharacterOfPosition(rest[index].getStart(file)).line + 1;
    if (rest.filter(node => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 === line).length !== 1) return new Map();
    results.set(name.text, { name: name.text, scenario, line, assertion: pattern.assertion });
  }
  return seenImports.size === imports.length ? results : new Map();
}
