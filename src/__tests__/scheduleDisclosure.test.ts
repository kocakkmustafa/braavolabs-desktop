import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { listScheduledPipelines } from "../client";
import { ltr } from "../bidi";
import { companySummary, relativeAge, toJobViews } from "../company";
import { scheduleDisclosure } from "../scheduleDisclosure";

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
    // Exercise the real Company renderer with only the DOM boundary replaced.
    const source = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
    const render = source.slice(source.indexOf("const renderCompany ="), source.indexOf("const loadCompany ="));
    const line = source.slice(source.indexOf("function scheduleLine("));
    const helper = line.slice(0, line.indexOf("\n}\n") + 3);
    const compiled = ts.transpileModule(helper + render, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const labels: string[] = [];
    runInNewContext(compiled + "\nrenderCompany([], jobs)", {
      jobs, ltr, companySummary, relativeAge, scheduleDisclosure, getLocale: () => "tr",
      t: (key: string) => key,
      cloudBox: { append() {}, replaceChildren() {} },
      el: (_tag: string, _css: string, text?: string) => {
        if (text) labels.push(text);
        return { append() {}, setAttribute() {}, addEventListener() {} };
      },
    });
    expect(labels.filter(label => label.includes("bilinmiyor"))).toEqual([scheduleDisclosure("tr")]);
  } finally {
    server.close();
  }
});
