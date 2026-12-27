// A Git server for tests. It serves the bare repositories below a directory
// and can hold back the files a checkout asks for: `delivery.mode` is "normal",
// "hang" (no answer), "slow" (10 pieces, one per `delivery.pause` ms) or
// "broken" (the connection closes).
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const response = (root, request, body) => new Promise((resolve, reject) => {
  const { pathname, search } = new URL(request.url, "http://localhost");
  const backend = spawn("git", ["http-backend"], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: pathname,
      QUERY_STRING: search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      CONTENT_LENGTH: String(body.length),
      HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: request.headers["git-protocol"] ?? "",
    },
  });
  const chunks = [];
  backend.stdout.on("data", (chunk) => chunks.push(chunk));
  backend.on("error", reject);
  backend.on("close", () => {
    const output = Buffer.concat(chunks);
    const end = output.indexOf("\r\n\r\n");
    const headers = output.subarray(0, end).toString().split("\r\n").map((line) => line.split(": "));
    resolve({
      status: Number(headers.find(([name]) => name === "Status")?.[1].slice(0, 3) ?? 200),
      headers: Object.fromEntries(headers.filter(([name]) => name !== "Status")),
      body: output.subarray(end + 4),
    });
  });
  backend.stdin.on("error", () => {});
  backend.stdin.end(body);
});

export const gitServer = (root, delivery) => createServer(async (request, reply) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const answer = await response(root, request, Buffer.concat(chunks));
  // By default only the files themselves are held back, not commits or refs.
  const held = answer.body.length > (delivery.over ?? 100_000) ? delivery.mode : "normal";
  if (held === "hang") return;
  if (held === "broken") return request.socket.destroy();
  reply.writeHead(answer.status, answer.headers);
  if (held === "normal") return reply.end(answer.body);
  const piece = Math.ceil(answer.body.length / 10);
  for (let sent = 0; sent < answer.body.length && !reply.destroyed; sent += piece) {
    reply.write(answer.body.subarray(sent, sent + piece));
    await new Promise((resolve) => setTimeout(resolve, delivery.pause));
  }
  reply.end();
});
