import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { listScheduledPipelines } from "../client";
import { toJobViews } from "../company";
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
    expect(scheduleDisclosure("tr")).toContain("bilinmiyor");
  } finally {
    server.close();
  }
});
