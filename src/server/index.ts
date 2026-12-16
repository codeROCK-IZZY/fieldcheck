// Sync server: an append-only op log, deduplicated by op id, kept in data/ops.jsonl.
//   POST /ops        { ops: Op[] }       -> { accepted }
//   GET  /ops?since=N                    -> { ops, cursor }
// It doesn't interpret the data; devices merge. CORS is open so the web build can call it.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Op } from "../core/model";
import { ServerLog } from "../core/sync";

const PORT = Number(process.env.PORT ?? 8788);
const DIR = process.env.DATA_DIR ?? "data";
const FILE = join(DIR, "ops.jsonl");
const log = new ServerLog();

mkdirSync(DIR, { recursive: true });
if (existsSync(FILE)) log.push(readFileSync(FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Op));

const valid = (o: unknown): o is Op => {
  const x = o as Op;
  return typeof x?.id === "string" && typeof x.record === "string" && typeof x.field === "string" && typeof x.value === "string" && (x.kind === "set" || x.kind === "append") && typeof x.at?.wall === "number";
};

createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  if (req.method === "OPTIONS") return void res.writeHead(204).end();
  const url = new URL(req.url ?? "/", "http://x");
  if (req.method === "GET" && url.pathname === "/ops") {
    const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(log.pull(since)));
  }
  if (req.method === "POST" && url.pathname === "/ops") {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c;
      if (body.length > 1 << 20) req.destroy();
    });
    req.on("end", () => {
      try {
        const ops = (JSON.parse(body) as { ops: unknown[] }).ops;
        if (!Array.isArray(ops) || !ops.every(valid)) throw new Error("bad ops");
        const before = log.log.length;
        const r = log.push(ops);
        const fresh = log.log.slice(before);
        if (fresh.length) appendFileSync(FILE, fresh.map((o) => JSON.stringify(o)).join("\n") + "\n");
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(r));
      } catch {
        res.writeHead(400).end("bad request");
      }
    });
    return;
  }
  res.writeHead(404).end();
}).listen(PORT, () => console.log(`fieldcheck sync server on :${PORT} (${log.log.length} ops)`));
