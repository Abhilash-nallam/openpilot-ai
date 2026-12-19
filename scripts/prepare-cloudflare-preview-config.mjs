import { readFile, writeFile } from "node:fs/promises";

const databaseId = process.env.CLOUDFLARE_PREVIEW_DATABASE_ID;
if (
  !databaseId ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    databaseId,
  )
) {
  throw new Error(
    "CLOUDFLARE_PREVIEW_DATABASE_ID must be the preview D1 database UUID.",
  );
}

const source = await readFile(
  new URL("../wrangler.jsonc", import.meta.url),
  "utf8",
);
const config = JSON.parse(source.replace(/,\s*([}\]])/g, "$1"));
if (config.name !== "openpilot-ai-api") {
  throw new Error(
    "Unexpected base Worker name; refusing preview configuration.",
  );
}

const database = config.d1_databases?.find(
  (binding) => binding.binding === "DB",
);
const producer = config.queues?.producers?.find(
  (binding) => binding.binding === "WORKFLOW_QUEUE",
);
const consumer = config.queues?.consumers?.find(
  (binding) => binding.queue === producer?.queue,
);
const deadLetterQueue = consumer?.dead_letter_queue;
const deadLetterConsumer = config.queues?.consumers?.find(
  (binding) => binding.queue === deadLetterQueue,
);
if (
  !database ||
  !producer ||
  !consumer ||
  !deadLetterQueue ||
  !deadLetterConsumer
) {
  throw new Error("Base Wrangler configuration is missing required bindings.");
}

config.name = "openpilot-ai-preview";
database.database_name = "openpilot-ai-preview-db";
database.database_id = databaseId;
producer.queue = "openpilot-ai-preview-workflows";
consumer.queue = producer.queue;
consumer.dead_letter_queue = "openpilot-ai-preview-workflows-dlq";
deadLetterConsumer.queue = consumer.dead_letter_queue;

await writeFile(
  new URL("../wrangler.preview.deploy.jsonc", import.meta.url),
  `${JSON.stringify(config, null, 2)}\n`,
  { mode: 0o600 },
);
