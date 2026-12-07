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

function extractWorkerRoutes(config) {
  return [...config.matchAll(/"pattern"\s*:\s*"([^"]+)"\s*,\s*"zone_name"\s*:\s*"([^"]+)"/g)]
    .map((match) => ({ pattern: match[1], zoneName: match[2] }));
}

const config = await readFile(configPath, "utf8");
const expected = extractConfigResources(config);
const workerRoutes = extractWorkerRoutes(config);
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

const apiToken = process.env.CLOUDFLARE_API_TOKEN;
if (apiToken) {
  const api = async (path) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      headers: { Authorization: `Bearer ${apiToken}` }
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.success) {
      const error = body?.errors?.[0]?.message || `${response.status} ${response.statusText}`;
      throw new Error(`${path}: ${error}`);
    }
    return body.result;
  };
  const zoneIds = new Map();
  for (const zoneName of unique(workerRoutes.map((route) => route.zoneName))) {
    try {
      const zones = await api(`/zones?name=${encodeURIComponent(zoneName)}&per_page=1`);
      if (!zones.length) missing.push(`API token cannot access zone: ${zoneName} (grant Zone Read for this zone)`);
      else zoneIds.set(zoneName, zones[0].id);
    } catch (error) {
      missing.push(`API token cannot access zone ${zoneName}: ${error.message}`);
    }
  }
  for (const route of workerRoutes) {
    const zoneId = zoneIds.get(route.zoneName);
    if (!zoneId) continue;
    try {
      await api(`/zones/${zoneId}/workers/routes?per_page=1`);
    } catch (error) {
      missing.push(`API token cannot manage Worker routes for ${route.pattern} in zone ${route.zoneName} (${error.message}); grant Workers Routes Write plus Zone Read for that zone`);
    }
  }
} else {
  console.warn("CLOUDFLARE_API_TOKEN is not set; skipping Worker route permission validation.");
}

if (missing.length) {
  console.error("Cloudflare resource validation failed:");
  for (const problem of missing) console.error(`- ${problem}`);
  process.exit(1);
}

console.log(`Validated ${expected.d1.length} D1 databases, ${expected.r2.length} R2 buckets, and ${expected.queues.length} queues.`);
