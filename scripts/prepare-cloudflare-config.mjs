import { readFile, writeFile } from "node:fs/promises";

const databaseId = process.env.CLOUDFLARE_DATABASE_ID;
if (
  !databaseId ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    databaseId,
  )
) {
  throw new Error(
    "CLOUDFLARE_DATABASE_ID must be a Cloudflare D1 database UUID.",
  );
}

const source = await readFile(
  new URL("../wrangler.jsonc", import.meta.url),
  "utf8",
);
const config = JSON.parse(source.replace(/,\s*([}\]])/g, "$1"));
config.d1_databases[0].database_id = databaseId;
await writeFile(
  new URL("../wrangler.deploy.jsonc", import.meta.url),
  `${JSON.stringify(config, null, 2)}\n`,
  { mode: 0o600 },
);
