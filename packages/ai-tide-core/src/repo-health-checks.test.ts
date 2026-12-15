import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

type Env = Record<string, string | undefined>;
interface Finding { line: number; label: string }
interface PublicationHygiene {
  readDenylist(env: Env): string[];
  scanText(text: string, denylist?: string[]): Finding[];
  checkPublicationHygiene(root: string, env: Env): Promise<string[]>;
}
interface ThrownCode { code?: string; category?: string; at: string; indirect?: true; expression?: string }
interface ErrorCodes {
  collectThrownErrorCodes(root: string, ts: unknown): Promise<ThrownCode[]>;
  checkErrorRegistry(root: string, ts: unknown): Promise<string[]>;
}

const scripts = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
// Fixture text is assembled at run time, so that this file passes the publication check itself.
const local = ".local", noreply = "users.noreply.github.com", qq = "qq.com", doc = (serial: string) => `docs/${serial}`;
const load = async <T>(name: string): Promise<T> => import(pathToFileURL(join(scripts, name)).href) as Promise<T>;

/** A throwaway git repository holding the given files, all staged so that `git ls-files` lists them. */
async function repository(t: TestContext, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "repo-health-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
  return root;
}

test("publication check flags machine identities and private document references, not fixtures", async () => {
  const { scanText } = await load<PublicationHygiene>("publication-hygiene.mjs");
  const labels = (text: string) => scanText(text).map((finding) => finding.label);
  assert.deepEqual(labels(`GIT_AUTHOR_EMAIL: "dev@build-host${local}"`), ["machine-derived email"]);
  assert.deepEqual(labels(`Co-authored-by: Dev <1234567+someone@${noreply}>`), ["personal GitHub noreply email"]);
  assert.deepEqual(labels(`mail 123456789@${qq}`), ["QQ-number email"]);
  assert.deepEqual(labels(`as agreed in ${doc("015")}re`), ["reference to a private review document"]);
  assert.deepEqual(labels(`see ${doc("021")} §3`), ["reference to a private review document"]);
  for (const clean of [
    "[review](docs/002re-review.md)",
    'GIT_AUTHOR_EMAIL: "agora-test@example.com"',
    `41898282+github-actions[bot]@${noreply}`,
    "http://app.localhost:3000",
  ]) assert.deepEqual(labels(clean), [], clean);
});

test("publication deny list comes from the environment or a file and is reported by position only", async (t) => {
  const { checkPublicationHygiene, readDenylist, scanText } = await load<PublicationHygiene>("publication-hygiene.mjs");
  const dir = await mkdtemp(join(tmpdir(), "denylist-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "denylist.txt");
  await writeFile(file, "# private terms\nExample Person\n  \nzz\nexample-host\n示例\n字\n");
  const terms = readDenylist({ HIKOO_PUBLISH_DENYLIST: "Fixture-Disk, ab", HIKOO_PUBLISH_DENYLIST_FILE: file });
  assert.deepEqual(terms, ["fixture-disk", "example person", "example-host", "示例"], "two characters are enough for non-ASCII terms");
  assert.deepEqual(scanText("mounted at /Volumes/FIXTURE-DISK/x\nwritten by Example Person", terms), [
    { line: 1, label: "deny-list term #1" },
    { line: 2, label: "deny-list term #2" },
  ]);
  assert.throws(() => readDenylist({ HIKOO_PUBLISH_DENYLIST_FILE: join(dir, "missing.txt") }), /not found/);

  const root = await repository(t, {
    "src/a.ts": `export const author = "dev@build-host${local}";\n// built on fixture-disk\n`,
    "node_modules/pkg/index.js": `module.exports = "dev@build-host${local}";\n`,
    "pnpm-lock.yaml": `dev@build-host${local}\n`,
    "README.md": "Nothing to report.\n",
  });
  assert.deepEqual(await checkPublicationHygiene(root, { HIKOO_PUBLISH_DENYLIST: "fixture-disk" }), [
    "[PUBLISH] src/a.ts:1: machine-derived email",
    "[PUBLISH] src/a.ts:2: deny-list term #1",
  ]);
});

test("error registry check follows parameter types and conditional details, and reports computed codes", async (t) => {
  const { checkErrorRegistry, collectThrownErrorCodes } = await load<ErrorCodes>("error-codes.mjs");
  const { loadTypeScript } = await load<{ loadTypeScript(root: string): unknown }>("manifest-methods.mjs");
  const lines = [
    'import { DETAIL_CODES, failedPrecondition, notSupported, VortexError } from "@hikoo-core/ai-law-contracts";',
    'type Reason = typeof DETAIL_CODES.HARNESS_UNAVAILABLE | "DEMO_ALIAS";',
    "type Outcome = { ok: true } | Reason;",
    "interface Shape { id: string }",
    'export const literal = () => failedPrecondition("x", { code: "DEMO_LITERAL" });',
    'export const constant = () => notSupported("x", { code: DETAIL_CODES.TRASH_UNAVAILABLE });',
    'export function typed(reason: Outcome | Shape) { if (typeof reason === "string") throw failedPrecondition("x", { code: reason }); }',
    'export const chosen = (resume: boolean) => failedPrecondition("x", resume ? { code: "DEMO_BRANCH" } : { id: 1 });',
    'export const made = (category: "BUSY" | "CONFLICT") => new VortexError(category, "x", { code: "DEMO_ANY_CATEGORY" } as const);',
    'export const computed = (input: { code: string }) => failedPrecondition("x", { code: input.code });',
    'export const loose = (code: string) => failedPrecondition("x", { code });',
  ];
  const line = (needle: string) => lines.findIndex((text) => text.includes(needle)) + 1;
  const source = "packages/demo/src/errors-demo.ts";
  const root = await repository(t, {
    [source]: lines.join("\n") + "\n",
    "packages/demo/src/errors-demo.test.ts": 'failedPrecondition("x", { code: "ONLY_IN_A_TEST" });\n',
    "packages/ai-law-contracts/package.json": '{ "type": "module" }\n',
    "packages/ai-law-contracts/dist/index.js": [
      "const categories = { DEMO_LITERAL: ['FAILED_PRECONDITION'], TRASH_UNAVAILABLE: ['NOT_SUPPORTED'],",
      "  HARNESS_UNAVAILABLE: ['NOT_SUPPORTED'], DEMO_BRANCH: ['CONFLICT'], DEMO_ANY_CATEGORY: ['BUSY'] };",
      "export const findErrorEntry = (code) => categories[code] && { code, categories: categories[code] };",
    ].join("\n"),
  });
  const ts = loadTypeScript(root);

  const found = (await collectThrownErrorCodes(root, ts)).map(({ at, code, category, indirect, expression }) =>
    `${at.slice(source.length + 1)} ${code ?? `computed ${expression}`} ${category ?? "-"}${indirect ? " indirect" : ""}`);
  assert.deepEqual(found, [
    `${line("DEMO_LITERAL")} DEMO_LITERAL FAILED_PRECONDITION`,
    `${line("TRASH_UNAVAILABLE")} TRASH_UNAVAILABLE NOT_SUPPORTED`,
    `${line("code: reason")} HARNESS_UNAVAILABLE FAILED_PRECONDITION indirect`,
    `${line("code: reason")} DEMO_ALIAS FAILED_PRECONDITION indirect`,
    `${line("DEMO_BRANCH")} DEMO_BRANCH FAILED_PRECONDITION`,
    `${line("DEMO_ANY_CATEGORY")} DEMO_ANY_CATEGORY - indirect`,
    `${line("input.code")} computed input.code FAILED_PRECONDITION`,
    `${line("{ code })")} computed code FAILED_PRECONDITION`,
  ]);

  const errors = (await checkErrorRegistry(root, ts)).map((error) => error.replace(/ is computed; .*/, " is computed"));
  assert.deepEqual(errors, [
    `[ERROR-CODE] ${source}:${line("code: reason")}: DEMO_ALIAS is not in the error registry`,
    `[ERROR-CODE] ${source}:${line("DEMO_BRANCH")}: DEMO_BRANCH is registered as CONFLICT, thrown as FAILED_PRECONDITION`,
    `[ERROR-CODE] ${source}:${line("input.code")}: the detail code input.code is computed`,
    `[ERROR-CODE] ${source}:${line("{ code })")}: the detail code code is computed`,
  ]);

  const unbuilt = await repository(t, { [source]: lines.join("\n") });
  assert.match((await checkErrorRegistry(unbuilt, ts)).join("\n"), /build @hikoo-core\/ai-law-contracts/);
});

test("local const details and their conditional spreads cannot hide unregistered codes", async t => {
  const { checkErrorRegistry } = await load<ErrorCodes>("error-codes.mjs");
  const { loadTypeScript } = await load<{ loadTypeScript(root: string): unknown }>("manifest-methods.mjs");
  const root = await repository(t, {
    "packages/ai-law-contracts/package.json": '{ "type": "module" }',
    "packages/ai-law-contracts/dist/index.js": "export const ERROR_REGISTRY = [];",
    "src/throw.ts": [
      'const details = { code: "NO_REF" };',
      'failedPrecondition("x", details);',
      'function spread(flag: boolean) {',
      '  const details = (flag ? { code: "NO_REF_SPREAD" } : {}) as Record<string, unknown>;',
      '  return failedPrecondition("x", { ...details });',
      '}',
      'function forward(details: Record<string, unknown>) { return failedPrecondition("x", details); }',
    ].join("\n"),
  });
  const errors = await checkErrorRegistry(root, loadTypeScript(root));
  assert.deepEqual(errors.map(error => error.split(": ").at(-1)), [
    "NO_REF is not in the error registry",
    "NO_REF_SPREAD is not in the error registry",
  ]);
});

test("plugin checks follow imported codes and reject conflicts across registries", async (t) => {
  const { checkErrorRegistry } = await load<ErrorCodes>("error-codes.mjs");
  const { loadTypeScript } = await load<{ loadTypeScript(root: string): unknown }>("manifest-methods.mjs");
  const entry = (code: string, ref: string, categories = ["FAILED_PRECONDITION"]) =>
    ({ code, ref, categories, retryable: false });
  const registry = (...entries: ReturnType<typeof entry>[]) =>
    "export const PLUGIN_ERROR_REGISTRY = " + JSON.stringify(entries);
  const contract = "node_modules/@hikoo-core/ai-law-contracts";
  const local = entry("PLUGIN_LOCAL", "FX-1011");
  const spread = entry("PLUGIN_SPREAD", "FX-1021");
  const root = await repository(t, {
    "package.json": '{ "type": "module" }',
    [contract + "/package.json"]: '{ "type": "module" }',
    [contract + "/dist/index.js"]: [
      "export const ERROR_RPC_CODES = { FAILED_PRECONDITION: -32009, CONFLICT: -32010 };",
      'export const COMING_SOON = "PLUGIN_IMPORTED";',
      `export const ERROR_REGISTRY = ${JSON.stringify([entry("CORE_DETAIL", "FX-1000")])};`,
    ].join("\n"),
    "plugins/a/src/throw.ts": [
      'import { COMING_SOON as REASON, failedPrecondition } from "@hikoo-core/ai-law-contracts";',
      'import { CODES, type InstallCode } from "./error-registry.js";',
      'const LOCAL = { reason: "PLUGIN_LOCAL" } as const;',
      'export const choices = (ready: boolean) => failedPrecondition("x", { code: (ready ? LOCAL.reason : REASON) as string });',
      'export const spread = (ready: boolean, details: object) => failedPrecondition("x", { ...details, ...(ready && { code: CODES.spread }) });',
      'export const typed = (code: InstallCode) => failedPrecondition("x", { code });',
    ].join("\n"),
    "plugins/a/testing/helper.ts": 'failedPrecondition("x", { code: "ONLY_IN_TEST_HELPER" });',
    "plugins/a/src/error-registry.ts": 'export type InstallCode = "PLUGIN_TYPED" | "CORE_DETAIL"; export const CODES = { spread: "PLUGIN_SPREAD" };',
    "plugins/a/dist/error-registry.js": registry(local, spread, entry("PLUGIN_IMPORTED", "FX-1031"), entry("PLUGIN_TYPED", "FX-1041")),
    "plugins/b/src/error-registry.ts": "",
    "plugins/b/dist/error-registry.js": registry(
      local, local, entry(spread.code, spread.ref, ["CONFLICT"]), entry("CORE_SERIAL", "FX-1009"),
      entry("PLUGIN_SERIAL", "FX-1049"),
    ),
    "plugins/unbuilt/src/error-registry.ts": "",
  });
  const errors = await checkErrorRegistry(root, loadTypeScript(root));
  assert.deepEqual(errors.map((error) => error.split(": ").at(-1)), [
    "duplicate error code PLUGIN_LOCAL in this registry",
    "PLUGIN_SPREAD has inconsistent registrations across plugins",
    "CORE_SERIAL conflicts with a core error code or reference",
    "PLUGIN_SERIAL and PLUGIN_TYPED reuse the same reference serial",
    "build the plugin before checking its error registry",
  ]);
});
