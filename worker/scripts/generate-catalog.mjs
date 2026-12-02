import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { createCatalog } from "./catalog.mjs";

const root = new URL("../../", import.meta.url);
const documents = parse(await readFile(new URL("_data/documents.yml", root), "utf8"));
const privateDocuments = JSON.parse(await readFile(new URL("../private-documents.json", import.meta.url), "utf8"));
if (process.env.WRANGLER_COMMAND === "deploy" && !process.env.CATALOG_MODE) {
  throw new Error("Set CATALOG_MODE=live or CATALOG_MODE=test before deploying");
}
const mode = process.env.CATALOG_MODE || "live";
const catalog = createCatalog(documents, privateDocuments, mode);
const output = fileURLToPath(new URL("../src/catalog.generated.json", import.meta.url));
const contents = `${JSON.stringify(catalog, null, 2)}\n`;
let previous;
try {
  previous = await readFile(output, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (previous !== contents) await writeFile(output, contents);
console.log(`Generated ${mode} catalog with ${Object.keys(catalog).length} paid document(s).`);
