import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const environment = process.argv[2] || "staging";
if (!["staging", "production", "all"].includes(environment)) {
  throw new Error("Environment must be staging, production, or all");
}

const workerDir = new URL("../", import.meta.url);
const wrangler = new URL("../node_modules/.bin/wrangler", import.meta.url);
const configPath = new URL("../wrangler.jsonc", import.meta.url);

async function run(args, allowFailure = false) {
  try {
    const { stdout } = await execFileAsync(wrangler.pathname, args, { cwd: workerDir.pathname, env: process.env });
    if (stdout.trim()) console.log(stdout.trim());
    return stdout;
  } catch (error) {
    if (!allowFailure) throw error;
    return "";
  }
}

async function json(args) {
  const stdout = await run([...args, "--json"]);
  return JSON.parse(stdout);
}

const staging = environment === "staging" || environment === "all";
const production = environment === "production" || environment === "all";

const d1Names = [];
const r2Names = [];
const queueNames = [];
if (staging) {
  d1Names.push("boundless-paid-documents-staging");
  r2Names.push("boundless-paid-documents-staging");
  queueNames.push("boundless-document-email-staging");
}
if (production) {
  d1Names.push("boundless-paid-documents");
  r2Names.push("boundless-paid-documents");
  queueNames.push("boundless-document-email", "boundless-document-email-dlq");
}

const d1Rows = await json(["d1", "list"]);
const d1ByName = new Map(d1Rows.map((row) => [row.name, row]));
for (const name of d1Names) {
  if (!d1ByName.has(name)) {
    console.log(`Creating D1 database: ${name}`);
    await run(["d1", "create", name]);
  } else {
    console.log(`D1 database exists: ${name}`);
  }
}

const refreshedD1 = await json(["d1", "list"]);
let config = await readFile(configPath, "utf8");
for (const row of refreshedD1) {
  if (!d1Names.includes(row.name)) continue;
  const escapedName = row.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`("database_name"\\s*:\\s*"${escapedName}"\\s*,\\s*"database_id"\\s*:\\s*)"[^"]+"`, "g");
  config = config.replace(pattern, `$1"${row.uuid ?? row.id}"`);
}
await writeFile(configPath, config);

const r2Text = await run(["r2", "bucket", "list"]);
const r2NamesExisting = new Set(r2Text.split(/\r?\n/)
  .map((line) => line.match(/^name:\s*(.+)$/)?.[1]?.trim())
  .filter(Boolean));
for (const name of r2Names) {
  if (!r2NamesExisting.has(name)) {
    console.log(`Creating R2 bucket: ${name}`);
    await run(["r2", "bucket", "create", name]);
  } else {
    console.log(`R2 bucket exists: ${name}`);
  }
}

const queueText = await run(["queues", "list"]);
const queueNamesExisting = new Set([...queueText.matchAll(/│\s*[a-f0-9]+\s*│\s*([^│]+?)\s*│/gi)]
  .map((match) => match[1].trim()));
for (const name of queueNames) {
  if (!queueNamesExisting.has(name)) {
    console.log(`Creating queue: ${name}`);
    await run(["queues", "create", name]);
  } else {
    console.log(`Queue exists: ${name}`);
  }
}

if (staging) {
  await run(["d1", "migrations", "apply", "boundless-paid-documents-staging", "--remote", "--env", "staging", "--yes"]);
}
if (production) {
  await run(["d1", "migrations", "apply", "boundless-paid-documents", "--remote", "--yes"]);
}

console.log(`Provisioning complete for ${environment}.`);
