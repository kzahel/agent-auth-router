#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.HOME;
if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1" || process.env.CLOUD_CODE_URL) process.exit(4);
const directory = join(home, ".gemini", "antigravity-cli");
const fixture = JSON.parse(readFileSync(join(home, "agy-fixture.json"), "utf8"));
const [command, flag] = process.argv.slice(2);
appendFileSync(join(home, "agy-runs"), command + "\n");
if (fixture.hold) {
  setInterval(() => {}, 60_000);
} else if (command === "usage" && flag === "--json") {
  if (fixture.verify) {
    process.stderr.write("Verify your account to continue: https://accounts.google.com/private-flow\n");
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ buckets: fixture.buckets }] } } }));
  }
} else if (command === "acp") {
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const message = JSON.parse(line);
    const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    if (message.method === "initialize") {
      reply({ protocolVersion: 1 });
    } else if (message.method === "session/new") {
      const sessionId = randomUUID();
      const conversations = join(directory, "conversations");
      mkdirSync(conversations, { recursive: true });
      writeFileSync(join(conversations, sessionId + ".db"), "blank session");
      reply({ sessionId, ...fixture.catalog });
    } else {
      process.exit(2);
    }
  }
} else {
  process.exit(3);
}
