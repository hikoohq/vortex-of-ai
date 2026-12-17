import * as assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const weaverRoot = join(__dirname, "..", "..");
const repoRoot = join(weaverRoot, "..", "..");

interface TsNodeLike {
  kind: number;
  parent?: TsNodeLike;
  pos: number;
  end: number;
  getStart: (sf?: TsSourceFileLike) => number;
  getText: (sf?: TsSourceFileLike) => string;
  [key: string]: unknown;
}

interface TsSourceFileLike extends TsNodeLike {
  getLineAndCharacterOfPosition: (pos: number) => { line: number; character: number };
}

interface TsApiLike {
  ScriptTarget: { Latest: number };
  ScriptKind: { TSX: number };
  SyntaxKind: {
    AmpersandAmpersandToken: number;
    BarBarToken: number;
    QuestionQuestionToken: number;
    PlusToken: number;
  };
  createSourceFile: (
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ) => TsSourceFileLike;
  forEachChild: (node: TsNodeLike, cb: (child: TsNodeLike) => void) => void;
  isJsxElement: (node: TsNodeLike) => boolean;
  isJsxSelfClosingElement: (node: TsNodeLike) => boolean;
  isJsxFragment: (node: TsNodeLike) => boolean;
  isJsxExpression: (node: TsNodeLike) => boolean;
  isJsxAttribute: (node: TsNodeLike) => boolean;
  isIdentifier: (node: TsNodeLike) => boolean;
  isPropertyAccessExpression: (node: TsNodeLike) => boolean;
  isBinaryExpression: (node: TsNodeLike) => boolean;
  isConditionalExpression: (node: TsNodeLike) => boolean;
  isParenthesizedExpression: (node: TsNodeLike) => boolean;
  isAsExpression: (node: TsNodeLike) => boolean;
  isNonNullExpression: (node: TsNodeLike) => boolean;
  isTemplateExpression: (node: TsNodeLike) => boolean;
}

function loadTypeScript(): TsApiLike {
  for (const base of [join(repoRoot, "package.json"), join(weaverRoot, "package.json"), import.meta.url]) {
    try {
      return createRequire(base)("typescript") as TsApiLike;
    } catch {
      // Try next resolution base.
    }
  }
  throw new Error("Could not resolve 'typescript' to run raw-ID JSX static guard.");
}

const RAW_ID_FIELDS = new Set([
  "targetId",
  "memberId",
  "workspaceId",
  "sessionId",
  "gatewayId",
  "localId",
]);

const WHITELISTED_TAGS = new Set(["code", "pre", "kbd", "samp"]);

export interface RawIdJsxViolation {
  file: string;
  line: number;
  field: string;
  snippet: string;
}

function getJsxTagName(ts: TsApiLike, openingLike: TsNodeLike): string {
  const tagName = openingLike.tagName as TsNodeLike | undefined;
  if (!tagName) return "";
  if (ts.isIdentifier(tagName)) return String(tagName.text ?? "");
  return tagName.getText?.() ?? "";
}

function hasTechIdAttribute(ts: TsApiLike, openingLike: TsNodeLike): boolean {
  const attrs = openingLike.attributes as { properties?: TsNodeLike[] } | undefined;
  const props = attrs?.properties ?? [];
  for (const prop of props) {
    if (!ts.isJsxAttribute(prop)) continue;
    const nameNode = prop.name as TsNodeLike | undefined;
    const attrName = nameNode && ts.isIdentifier(nameNode) ? String(nameNode.text ?? "") : nameNode?.getText?.() ?? "";
    if (attrName === "data-tech-id") return true;
  }
  return false;
}

function inspectRenderedExpression(
  ts: TsApiLike,
  sf: TsSourceFileLike,
  fileLabel: string,
  expr: TsNodeLike | undefined,
  out: RawIdJsxViolation[],
): void {
  if (!expr) return;
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isNonNullExpression(expr)
  ) {
    inspectRenderedExpression(ts, sf, fileLabel, expr.expression as TsNodeLike, out);
    return;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const nameNode = expr.name as { text?: string } | undefined;
    const field = String(nameNode?.text ?? "");
    if (RAW_ID_FIELDS.has(field)) {
      const { line } = sf.getLineAndCharacterOfPosition(expr.getStart(sf));
      out.push({
        file: fileLabel,
        line: line + 1,
        field,
        snippet: expr.getText(sf),
      });
    }
    return;
  }
  if (ts.isTemplateExpression(expr)) {
    const spans = (expr.templateSpans as Array<{ expression?: TsNodeLike }> | undefined) ?? [];
    for (const span of spans) {
      inspectRenderedExpression(ts, sf, fileLabel, span.expression, out);
    }
    return;
  }
  if (ts.isConditionalExpression(expr)) {
    inspectRenderedExpression(ts, sf, fileLabel, expr.whenTrue as TsNodeLike, out);
    inspectRenderedExpression(ts, sf, fileLabel, expr.whenFalse as TsNodeLike, out);
    return;
  }
  if (ts.isBinaryExpression(expr)) {
    const op = (expr.operatorToken as { kind?: number } | undefined)?.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      inspectRenderedExpression(ts, sf, fileLabel, expr.right as TsNodeLike, out);
      return;
    }
    if (
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.PlusToken
    ) {
      inspectRenderedExpression(ts, sf, fileLabel, expr.left as TsNodeLike, out);
      inspectRenderedExpression(ts, sf, fileLabel, expr.right as TsNodeLike, out);
      return;
    }
  }
}

function scanSourceForRawIdJsx(
  ts: TsApiLike,
  source: string,
  fileLabel: string,
): RawIdJsxViolation[] {
  const sf = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const violations: RawIdJsxViolation[] = [];

  const visit = (node: TsNodeLike, inWhitelistedTechZone: boolean) => {
    if (ts.isJsxElement(node)) {
      const opening = node.openingElement as TsNodeLike;
      const tag = getJsxTagName(ts, opening).toLowerCase();
      const nextWhitelisted = inWhitelistedTechZone || WHITELISTED_TAGS.has(tag) || hasTechIdAttribute(ts, opening);
      const children = (node.children as TsNodeLike[] | undefined) ?? [];
      for (const child of children) {
        if (ts.isJsxExpression(child)) {
          if (!nextWhitelisted) {
            inspectRenderedExpression(ts, sf, fileLabel, child.expression as TsNodeLike | undefined, violations);
          }
          if (child.expression) {
            visit(child.expression as TsNodeLike, nextWhitelisted);
          }
        } else {
          visit(child, nextWhitelisted);
        }
      }
      // Also visit attribute expressions so JSX nested inside props (e.g. `actions={<span>...</span>}`) is scanned.
      const attrs = opening.attributes as TsNodeLike | undefined;
      if (attrs) visit(attrs, nextWhitelisted);
      return;
    }

    if (ts.isJsxFragment(node)) {
      const children = (node.children as TsNodeLike[] | undefined) ?? [];
      for (const child of children) {
        if (ts.isJsxExpression(child)) {
          if (!inWhitelistedTechZone) {
            inspectRenderedExpression(ts, sf, fileLabel, child.expression as TsNodeLike | undefined, violations);
          }
          if (child.expression) {
            visit(child.expression as TsNodeLike, inWhitelistedTechZone);
          }
        } else {
          visit(child, inWhitelistedTechZone);
        }
      }
      return;
    }

    if (ts.isJsxSelfClosingElement(node)) {
      const tag = getJsxTagName(ts, node).toLowerCase();
      const nextWhitelisted = inWhitelistedTechZone || WHITELISTED_TAGS.has(tag) || hasTechIdAttribute(ts, node);
      const attrs = node.attributes as TsNodeLike | undefined;
      if (attrs) visit(attrs, nextWhitelisted);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, inWhitelistedTechZone));
  };

  visit(sf, false);
  return violations;
}

function collectTsxFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "gallery") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsxFiles(full, out);
    } else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx")) {
      out.push(full);
    }
  }
  return out;
}

describe("Static JSX raw machine-ID guard", () => {
  const ts = loadTypeScript();

  it("flags direct raw ID text rendering while whitelisting attributes, <code>, and data-tech-id zones", () => {
    const sample = `
      function Demo(props: any) {
        return (
          <div>
            <span>{props.item.targetId}</span>
            <span>{\`\${props.item.workspaceId} · \${props.path}\`}</span>
            <span>{props.item.name || props.item.localId}</span>
            <span>{props.ok ? props.item.memberId : "ok"}</span>
            <span>{"id:" + props.item.sessionId}</span>
            <span>{props.item.gatewayId ?? "none"}</span>
            <code>{props.item.localId}</code>
            <span data-tech-id="true">{props.item.targetId}</span>
            <span title={props.item.sessionId} aria-label={props.item.memberId} data-id={props.item.gatewayId}>
              {props.item.targetId && <em>{props.format(props.item.targetId)}</em>}
            </span>
          </div>
        );
      }
    `;
    const hits = scanSourceForRawIdJsx(ts, sample, "sample.tsx");
    assert.deepEqual(
      hits.map((h) => h.field),
      ["targetId", "workspaceId", "localId", "memberId", "sessionId", "gatewayId"],
    );
  });

  it("contains zero unwhitelisted raw machine IDs rendered directly in JSX text across vortex-of-ai UI", () => {
    const scanRoots = [
      join(weaverRoot, "src"),
      join(repoRoot, "packages", "ai-sky-shell", "desktop", "ui-src"),
    ];
    const files = scanRoots.flatMap((dir) => collectTsxFiles(dir)).sort();
    assert.ok(files.length > 0, "expected TSX source files to scan");

    const violations: RawIdJsxViolation[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const rel = relative(repoRoot, file);
      violations.push(...scanSourceForRawIdJsx(ts, source, rel));
    }

    assert.deepEqual(
      violations,
      [],
      `Raw machine IDs rendered directly in JSX text:\n${violations
        .map((v) => `  ${v.file}:${v.line} -> ${v.snippet}`)
        .join("\n")}`,
    );
  });
});
