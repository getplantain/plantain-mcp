#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { PlantainClient, PlantainError } from "./client.js";

const server = new McpServer({
  name: "plantain-mcp",
  version: "0.1.0",
});

function getClient(): PlantainClient {
  return new PlantainClient({
    apiKey: process.env.PLANTAIN_API_KEY || "",
    baseUrl: process.env.PLANTAIN_API_URL || "https://getplantain.com",
  });
}

function formatError(err: unknown): { content: { type: "text"; text: string }[]; isError: true } {
  const message = err instanceof PlantainError || err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

server.tool(
  "generate_image",
  "Generate a 1K PNG image from a text prompt using Plantain (Nano Banana 2.1). Costs 1 credit (€0.02, less in bulk packs). Failed or refused generations are automatically refunded.",
  {
    prompt: z.string().min(1).max(2000).describe("Text description of the image to generate (max 2000 characters)."),
    aspect_ratio: z
      .enum(["1:1", "16:9", "4:3", "3:4", "9:16"])
      .default("1:1")
      .describe("Output aspect ratio. 1:1 is 1024x1024; other ratios are ~1K on the long side."),
    output_path: z
      .string()
      .optional()
      .describe("Optional local file path to save the generated PNG (e.g. ./out/hero.png)."),
  },
  async ({ prompt, aspect_ratio, output_path }) => {
    try {
      const client = getClient();
      const { job, data } = await client.generateImage({
        prompt,
        aspectRatio: aspect_ratio,
      });

      let savedPath: string | undefined;
      if (output_path) {
        savedPath = resolve(output_path);
        await mkdir(dirname(savedPath), { recursive: true });
        await writeFile(savedPath, data);
      }

      const lines = [
        `Image generated successfully (job ${job.id}, ${job.aspect_ratio}, ${data.byteLength.toLocaleString()} bytes).`,
      ];
      if (savedPath) {
        lines.push(`Saved to: ${savedPath}`);
      }
      if (typeof job.credits_left === "number") {
        lines.push(`Credits remaining: ${job.credits_left}`);
      }

      return {
        content: [
          { type: "text", text: lines.join("\n") },
          {
            type: "image",
            data: data.toString("base64"),
            mimeType: "image/png",
          },
        ],
      };
    } catch (err) {
      return formatError(err);
    }
  },
);

server.tool(
  "generate_video",
  "Generate a 4, 6, or 8 second MP4 video clip with sound from a text prompt using Plantain. Costs 8 credits (€0.16) regardless of length or resolution. Saves the MP4 to disk.",
  {
    prompt: z.string().min(1).max(2000).describe("Text description of the video clip and audio to generate."),
    duration_s: z
      .union([z.literal(4), z.literal(6), z.literal(8)])
      .default(8)
      .describe("Video duration in seconds: 4, 6, or 8. Same price for all lengths."),
    aspect_ratio: z
      .enum(["16:9", "9:16"])
      .default("16:9")
      .describe("Landscape (16:9) or vertical/portrait (9:16)."),
    resolution: z
      .enum(["720p", "1080p"])
      .default("720p")
      .describe("Output resolution: 720p or 1080p. Same price for both."),
    output_path: z
      .string()
      .optional()
      .describe("Local file path to save the MP4. Defaults to ./plantain-<job_id>.mp4 in the current working directory."),
  },
  async ({ prompt, duration_s, aspect_ratio, resolution, output_path }) => {
    try {
      const client = getClient();
      const { job, data } = await client.generateVideo({
        prompt,
        durationS: duration_s,
        aspectRatio: aspect_ratio,
        resolution,
      });

      const savedPath = resolve(output_path || `plantain-${job.id}.mp4`);
      await mkdir(dirname(savedPath), { recursive: true });
      await writeFile(savedPath, data);

      const lines = [
        `Video generated successfully (job ${job.id}, ${job.duration_s ?? duration_s}s, ${job.aspect_ratio}, ${job.resolution ?? resolution}, ${(data.byteLength / (1024 * 1024)).toFixed(2)} MB).`,
        `Saved to: ${savedPath}`,
      ];
      if (typeof job.credits_left === "number") {
        lines.push(`Credits remaining: ${job.credits_left}`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    } catch (err) {
      return formatError(err);
    }
  },
);

server.tool(
  "get_account",
  "Check your Plantain account name, remaining credit balance, and credit expiry date.",
  {},
  async () => {
    try {
      const client = getClient();
      const account = await client.getAccount();
      const expiry =
        typeof account.credits_expire_at === "number"
          ? new Date(account.credits_expire_at * 1000).toISOString().slice(0, 10)
          : "unknown";
      const lines = [
        `Account: ${account.name}`,
        `Credits remaining: ${account.credits} (1 credit = 1 image, 8 credits = 1 video clip)`,
        `Credits expire: ${expiry}`,
        `Top up or manage key: https://getplantain.com/account`,
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    } catch (err) {
      return formatError(err);
    }
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("plantain-mcp fatal error:", err);
  process.exit(1);
});
