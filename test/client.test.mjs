import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { PlantainClient, PlantainError } from "../dist/client.js";

function startMockServer() {
  const polls = new Map();
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fakeMp4 = Buffer.from("00000018667479706d703432", "hex");

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== "Bearer test-key") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Missing or invalid API key." }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;

    if (req.method === "GET" && req.url === "/v1/account") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "Test User", credits: 42, credits_expire_at: 1800000000 }));
      return;
    }

    if (req.method === "POST" && req.url === "/v1/images") {
      if (body.prompt === "trigger-402") {
        res.writeHead(402, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "No credits left." }));
        return;
      }
      if (body.prompt === "trigger-429") {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "120" });
        res.end(JSON.stringify({ detail: "Queue busy." }));
        return;
      }
      const id = body.prompt === "trigger-fail" ? "img_fail" : "img_123";
      polls.set(id, 0);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id, status: "queued", aspect_ratio: body.aspect_ratio, tier: "standard", credits_left: 41 }));
      return;
    }

    if (req.method === "GET" && req.url === "/v1/images/img_123") {
      const count = (polls.get("img_123") || 0) + 1;
      polls.set("img_123", count);
      const status = count === 1 ? "running" : "succeeded";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "img_123", status, aspect_ratio: "16:9", tier: "standard" }));
      return;
    }

    if (req.method === "GET" && req.url === "/v1/images/img_fail") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "img_fail", status: "failed", aspect_ratio: "1:1", error: "Safety refusal" }));
      return;
    }

    if (req.method === "GET" && req.url === "/v1/images/img_123/content") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(fakePng);
      return;
    }

    if (req.method === "POST" && req.url === "/v1/videos") {
      polls.set("vid_123", 0);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "vid_123",
          status: "queued",
          media: "video",
          aspect_ratio: body.aspect_ratio,
          duration_s: body.duration_s,
          resolution: body.resolution,
          credits: 8,
          credits_left: 34,
        }),
      );
      return;
    }

    if (req.method === "GET" && req.url === "/v1/videos/vid_123") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "vid_123",
          status: "succeeded",
          media: "video",
          aspect_ratio: "9:16",
          duration_s: 6,
          resolution: "1080p",
          credits: 8,
        }),
      );
      return;
    }

    if (req.method === "GET" && req.url === "/v1/videos/vid_123/content") {
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(fakeMp4);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, fakePng, fakeMp4 });
    });
  });
}

test("PlantainClient end-to-end against mock API", async (t) => {
  const { server, baseUrl, fakePng, fakeMp4 } = await startMockServer();
  t.after(() => server.close());

  const client = new PlantainClient({ apiKey: "test-key", baseUrl, pollIntervalMs: 10 });

  await t.test("getAccount returns balance", async () => {
    const account = await client.getAccount();
    assert.equal(account.name, "Test User");
    assert.equal(account.credits, 42);
  });

  await t.test("generateImage submits, polls, and downloads PNG", async () => {
    const res = await client.generateImage({ prompt: "a bright green plantain", aspectRatio: "16:9" });
    assert.equal(res.job.id, "img_123");
    assert.equal(res.job.credits_left, 41);
    assert.equal(res.contentType, "image/png");
    assert.deepEqual(res.data, fakePng);
  });

  await t.test("generateVideo submits, polls, and downloads MP4", async () => {
    const res = await client.generateVideo({
      prompt: "ocean waves at sunset",
      durationS: 6,
      aspectRatio: "9:16",
      resolution: "1080p",
    });
    assert.equal(res.job.id, "vid_123");
    assert.equal(res.job.credits_left, 34);
    assert.equal(res.contentType, "video/mp4");
    assert.deepEqual(res.data, fakeMp4);
  });

  await t.test("handles 402, 429, 401, and failed jobs cleanly", async () => {
    await assert.rejects(
      () => client.generateImage({ prompt: "trigger-402" }),
      (err) => err instanceof PlantainError && err.statusCode === 402,
    );
    await assert.rejects(
      () => client.generateImage({ prompt: "trigger-429" }),
      (err) => err instanceof PlantainError && err.statusCode === 429 && err.retryAfterSeconds === 120,
    );
    await assert.rejects(
      () => client.generateImage({ prompt: "trigger-fail" }),
      (err) => err instanceof PlantainError && /Safety refusal/.test(err.message),
    );
    const badClient = new PlantainClient({ apiKey: "wrong", baseUrl, pollIntervalMs: 10 });
    await assert.rejects(
      () => badClient.getAccount(),
      (err) => err instanceof PlantainError && err.statusCode === 401,
    );
  });
});
