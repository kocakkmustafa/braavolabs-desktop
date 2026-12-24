import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { listScheduledPipelines } from "../client";
import { toJobViews } from "../company";
import { scheduleDisclosure } from "../scheduleDisclosure";

// Read as a file, not imported as text: an import would take the page out of the coverage count.
const pageText = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
const modules = import.meta.glob<Record<string, unknown>>(["../*.ts", "../company-panel/*.ts", "../../package.json"]);

/** The page's own code for `name`: found by the parser, not by cutting text, together with every top level function
 *  and constant it uses and the real modules it imports. A new one, a moved one or Windows line ends change nothing
 *  here. `given` stands in for what the page keeps in its own scope. */
async function pageCode(name: string, given: Record<string, unknown>, text = pageText) {
  // Without types first: what is left is what runs.
  const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const file = ts.createSourceFile("ui.js", js, ts.ScriptTarget.ES2022, true);
  const imports = new Map<string, { from: string; name: string }>();
  const helpers = new Map<string, ts.Statement>();
  let start: ts.Statement | undefined;
  for (const s of file.statements) {
    if (ts.isImportDeclaration(s)) {
      const named = s.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const e of named.elements) imports.set(e.name.text, { from: (s.moduleSpecifier as ts.StringLiteral).text, name: (e.propertyName ?? e.name).text });
      }
    } else if (ts.isFunctionDeclaration(s) && s.name) helpers.set(s.name.text, s);
    else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) helpers.set(d.name.text, s);
    }
  }
  const find = (n: ts.Node): void => {
    if (ts.isVariableStatement(n) && n.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === name)) start = n;
    if (!start) n.forEachChild(find);
  };
  find(file);
  if (!start) throw new Error(`The page has no ${name}`);

  const scope = { ...given };
  const used = new Set<ts.Statement>();
  const take = async (statement: ts.Statement): Promise<void> => {
    if (used.has(statement)) return;
    used.add(statement);
    const names = new Set<string>();
    const walk = (n: ts.Node): void => {
      const property = (ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent)) && n.parent.name === n;
      if (ts.isIdentifier(n) && !property) names.add(n.text);
      n.forEachChild(walk);
    };
    statement.forEachChild(walk);
    for (const id of names) {
      if (Object.hasOwn(scope, id)) continue;
      const imported = imports.get(id);
      const helper = helpers.get(id);
      if (imported) {
        const load = modules[`.${imported.from}.ts`] ?? modules[`../${imported.from}`]; // "./x" is "../x.ts" from here
        if (!load) throw new Error(`Add ${imported.from} to the modules of this test: the page takes ${id} from it`);
        scope[id] = (await load())[imported.name];
      } else if (helper) await take(helper);
    }
  };
  await take(start);
  const code = [...used].sort((a, b) => a.pos - b.pos).map(s => s.getText(file).replace(/^export /, "")).join("\n");
  return { code, scope };
}

it("keeps confirmed dispatch separate from computer assignment over HTTP", async () => {
  const scheduleExecution = {
    dispatchHost: "server", serverOnlyRunsWithoutClients: true,
    computerStepsRequireConnection: true, assignedComputer: null,
  };
  const job = { id: "one", enabled: true, nextRunAt: "2099-01-01T00:00:00Z", scheduleExecution };
  const server = createServer((req, res) => {
    if (req.url !== "/api/v1/pipelines/scheduled" || req.headers.authorization !== "Bearer synthetic") {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify([
      job, { ...job, id: "two", enabled: false },
      { ...job, id: "three", nextRunAt: null },
      { ...job, id: "four", scheduleExecution: undefined },
      { ...job, id: "five", scheduleExecution: { ...scheduleExecution, dispatchHost: "unknown" } },
    ]));
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No local port");
    const jobs = toJobViews(await listScheduledPipelines({
      apiUrl: "http://127.0.0.1:" + address.port + "/api/v1", token: "synthetic",
    }, { fetchImpl: fetch }));
    expect(jobs.map(job => job.serverDispatch)).toEqual([true, false, false, false, false]);
    // Exercise the real Company renderer with only the DOM boundary replaced, also from a checkout with Windows line ends.
    const unix = pageText.replaceAll("\r\n", "\n");
    for (const text of [unix, unix.replaceAll("\n", "\r\n")]) {
      const labels: string[] = [];
      const { code, scope } = await pageCode("renderCompany", {
        jobs, getLocale: () => "tr",
        t: (key: string) => key,
        cloudBox: { append() {}, replaceChildren() {} },
        el: (_tag: string, _css: string, text?: string) => {
          if (text) labels.push(text);
          return { append() {}, setAttribute() {}, addEventListener() {} };
        },
      }, text);
      runInNewContext(code + "\nrenderCompany([], jobs)", scope);
      expect(labels.filter(label => label.includes("bilinmiyor"))).toEqual([scheduleDisclosure("tr")]);
    }
  } finally {
    server.close();
  }
});
