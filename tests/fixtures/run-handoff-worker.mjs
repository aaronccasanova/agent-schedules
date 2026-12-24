import * as http from "node:http";

import { createScheduler } from "../../packages/core/src/index.mjs";

import { receiveDelivery } from "./store-handoff.mjs";

const options = JSON.parse(process.argv[2]);

if (options.mode === "http") {
  const server = http.createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/reminders") return response.writeHead(404).end();

    const chunks = [];
    let size = 0;

    for await (const chunk of request) {
      size += chunk.length;
      if (size > 131072) return response.writeHead(413).end();

      chunks.push(chunk);
    }

    const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const result = receiveDelivery(options.receiverFilePath, envelope, options);

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ attemptId: envelope.attemptId, result }));
  });

  process.on("disconnect", () => server.close());
  server.listen(options.port ?? 0, "127.0.0.1", () => process.send({ port: server.address().port }));
} else {
  const scheduler = createScheduler({
    clock: { now: () => options.now, monotonicNow: () => performance.now() },
    fault(boundary) {
      if (boundary === options.crashAt) process.kill(process.pid, "SIGKILL");
    },
  });
  const result = await scheduler.execute("stepEngine", {}, options.context, {
    handlers: { reminders: (envelope) => receiveDelivery(options.receiverFilePath, envelope, options) },
  });

  process.stdout.write(JSON.stringify(result));
}
