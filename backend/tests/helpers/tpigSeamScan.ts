/**
 * TPIG WS-C (review N-4): PER-CALL scan of provider-USE seams. A seam call is "gated" only when a central-gate adapter
 * call appears EARLIER inside the SAME enclosing function (closures defined earlier in that function count - e.g.
 * publishNow's tpigRefusal). A gate call elsewhere in the file exempts nothing. Parsed with the TypeScript compiler,
 * so comments, strings and aliased imports (`getToken as getTokenFromStore`) are handled.
 */
import * as ts from 'typescript';

// G pass (a) round 5 item 10: readConnectorToken (platformTokenService's own token read since round 4) is a seam too.
export const SEAMS: readonly string[] = ['publishToPlatform', 'publishThread', 'resumeThreadPublish', 'getToken', 'getCmsAdapter', 'getValidAccessToken', 'readConnectorToken'];
export const GATE_ADAPTERS: readonly string[] = [
  'refuseIfNoIntegrationAgreement', 'redirectIfNoIntegrationAgreement', 'assertIntegrationAgreements',
  'assertIntegrationAgreement', 'integrationUseDecision', 'integrationUseDecisionFor',
];

export interface SeamCall { file: string; fn: string; seam: string; line: number; gated: boolean }

const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)
  || ts.isGetAccessorDeclaration(n) || ts.isConstructorDeclaration(n);

function ownName(fn: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name) return fn.name.getText();
  const p = fn.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isPropertyAssignment(p)) return p.name.getText();
  return null;
}

function fnLabel(fn: ts.Node | null, sf: ts.SourceFile): string {
  if (!fn) return '<module>';
  const own = ownName(fn);
  if (own) return own;
  // anonymous: label by the nearest named ancestor function
  for (let a = fn.parent; a; a = a.parent) if (isFn(a) && ownName(a)) return `${ownName(a)}>anon@${sf.getLineAndCharacterOfPosition(fn.getStart()).line + 1}`;
  return `anon@${sf.getLineAndCharacterOfPosition(fn.getStart()).line + 1}`;
}

const calleeName = (e: ts.Expression): string | null => (ts.isIdentifier(e) ? e.text : null);

export function scanSeamCalls(file: string, src: string): SeamCall[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const alias = new Map<string, string>(SEAMS.map((s) => [s, s]));
  const gateAlias = new Set<string>(GATE_ADAPTERS);
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st)) continue;
    const nb = st.importClause?.namedBindings;
    if (!nb || !ts.isNamedImports(nb)) continue;
    for (const el of nb.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (SEAMS.includes(imported)) alias.set(el.name.text, imported);
      if (GATE_ADAPTERS.includes(imported)) gateAlias.add(el.name.text);
      // a local binding that SHADOWS a seam name with something else is not a seam
      if (!SEAMS.includes(imported) && SEAMS.includes(el.name.text)) alias.delete(el.name.text);
    }
  }
  const gates: number[] = [];
  const seams: Array<{ node: ts.CallExpression; seam: string }> = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const name = calleeName(n.expression);
      if (name && gateAlias.has(name)) gates.push(n.getStart());
      const seam = name ? alias.get(name) : undefined;
      if (seam) seams.push({ node: n, seam });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return seams.map(({ node, seam }) => {
    let fn: ts.Node | null = null;
    for (let a = node.parent; a; a = a.parent) if (isFn(a)) { fn = a; break; }
    const start = fn ? fn.getStart() : 0;
    const at = node.getStart();
    return {
      file, seam, fn: fnLabel(fn, sf), line: sf.getLineAndCharacterOfPosition(at).line + 1,
      gated: fn !== null && gates.some((g) => g >= start && g < at),
    };
  });
}

/** Every call site of `name(` in a file, labelled by its enclosing function (for "only caller" assertions). */
export function callSitesOf(file: string, src: string, name: string): string[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) {
      let fn: ts.Node | null = null;
      for (let a = n.parent; a; a = a.parent) if (isFn(a)) { fn = a; break; }
      out.push(fnLabel(fn, sf));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Number of central-gate adapter calls lexically inside the function(s) labelled `fnName` (nested closures included). */
export function gateCallsIn(file: string, src: string, fnName: string): number {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let count = 0;
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && GATE_ADAPTERS.includes(n.expression.text)) {
      for (let a = n.parent; a; a = a.parent) if (isFn(a) && ownName(a) === fnName) { count++; break; }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return count;
}
