import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const workerDir = new URL("../", import.meta.url);
const wrangler = new URL("../node_modules/.bin/wrangler", import.meta.url);
const configPath = new URL("../wrangler.jsonc", import.meta.url);

function unique(values) {
  return [...new Set(values)];
}

async function wranglerJson(args) {
  const { stdout } = await execFileAsync(wrangler.pathname, args, { cwd: workerDir.pathname, env: process.env });
  return JSON.parse(stdout);
}

async function wranglerText(args) {
  const { stdout } = await execFileAsync(wrangler.pathname, args, { cwd: workerDir.pathname, env: process.env });
  return stdout;
}

function extractConfigResources(config) {
  const d1 = [...config.matchAll(/"database_name"\s*:\s*"([^"]+)"[,\n\r\s]+"database_id"\s*:\s*"([^"]+)"/g)]
    .map((match) => ({ name: match[1], id: match[2] }));
  const r2 = [...config.matchAll(/"bucket_name"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  const queues = [...config.matchAll(/"queue"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  return { d1: unique(d1.map((item) => `${item.name}:${item.id}`)).map((value) => {
    const separator = value.indexOf(":");
    return { name: value.slice(0, separator), id: value.slice(separator + 1) };
  }), r2: unique(r2), queues: unique(queues) };
}

const config = await readFile(configPath, "utf8");
const expected = extractConfigResources(config);
const d1Rows = await wranglerJson(["d1", "list", "--json"]);
const d1Names = new Set(d1Rows.map((row) => row.name));
const r2Names = new Set((await wranglerText(["r2", "bucket", "list"])).split(/\r?\n/)
  .map((line) => line.match(/^name:\s*(.+)$/)?.[1]?.trim())
  .filter(Boolean));
const queueText = await wranglerText(["queues", "list"]);
const queueNames = new Set([...queueText.matchAll(/│\s*[a-f0-9]+\s*│\s*([^│]+?)\s*│/gi)]
  .map((match) => match[1].trim()));

const missing = [];
for (const database of expected.d1) {
  if (/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(database.id)) {
    missing.push(`D1 placeholder ID: ${database.name}`);
  } else if (!d1Names.has(database.name)) {
    missing.push(`D1 database missing: ${database.name}`);
  }
}
for (const bucket of expected.r2) {
  if (!r2Names.has(bucket)) missing.push(`R2 bucket missing: ${bucket}`);
}
for (const queue of expected.queues) {
  if (!queueNames.has(queue)) missing.push(`Queue missing: ${queue}`);
}

if (missing.length) {
  console.error("Cloudflare resource validation failed:");
  for (const problem of missing) console.error(`- ${problem}`);
  process.exit(1);
}

console.log(`Validated ${expected.d1.length} D1 databases, ${expected.r2.length} R2 buckets, and ${expected.queues.length} queues.`);
