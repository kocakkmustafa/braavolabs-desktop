import { expect, it } from "vitest";
import { createHostFetch } from "../host-api";
import { openLibrary } from "../team-library";

it("round trips a team file over the library transport and refuses stale tenant writes", async () => {
  const cfg = { apiUrl: "https://example.invalid/api/v1", token: "mock" };
  const file = JSON.stringify({ format:"braavo.team.v1", snapshot:{
    schemaVersion:1, name:"Editorial", description:null, primitives:[], memorySeeds:[], agents:[], pipelines:[],
  } });
  const date = "2026-12-18T10:00:00.000Z";
  let tenantId = "team";
  const writes: string[] = [];
  const transport = createHostFetch(cfg.apiUrl, {
    invoke: async (cmd, args) => {
      if (cmd === "api_cancel") return;
      const req = args!.req as { path: string; method:string; body:unknown };
      const respond = (body:unknown, status=200) => ({ body:JSON.stringify(body),status,headers:{},statusText:"" });
      if (req.path === "/users/me") return respond({ id:"u", role:"ADMIN", emailVerifiedAt:date, tenant:{ id:tenantId, name:"Team" } });
      if (req.path === "/companies") return respond([{ tenantId, id:"co", name:"Source", updatedAt:date }]);
      writes.push(req.path);
      if (req.path.endsWith("/file/export")) return respond({ file });
      expect(req.body).toEqual({ file, confirm:true });
      return respond({ companyId:"new", slug:"team-new", status:"DRAFT", setupRequired:{ prompts:false, reviewBindings:true } },201);
    },
  });
  const lib = await openLibrary(cfg,new AbortController().signal,()=>true,transport);
  await lib.companies();
  expect(await lib.exportFile("co")).toBe(file);
  expect(await lib.importFile(file)).toMatchObject({ companyId:"new" });
  await expect(lib.importFile(file.replace("{", '{"secret":"private",'))).rejects.toThrow();
  await expect(lib.importFile(file.replace('"description":null', '"description":"token=private"'))).rejects.toThrow();
  tenantId = "other";
  await expect(lib.importFile(file)).rejects.toThrow();
  expect(writes).toEqual(["/marketplace/templates/file/export","/marketplace/templates/file/import"]);
});
