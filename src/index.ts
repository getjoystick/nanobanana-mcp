#!/usr/bin/env node
/**
 * nanobanana-mcp: a lean MCP server for Google's Nano Banana (Gemini) image models
 * and Veo video models. Tools: generate_image, edit_image, generate_video,
 * extend_video, get_video_result, list_models. Saves media to disk and returns
 * file paths (never base64) to keep agent context small.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  GoogleGenAI,
  ThinkingLevel,
  GenerateVideosOperation,
  VideoGenerationReferenceType,
} from "@google/genai";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

// Nano Banana 2 (GA). Override globally via NANOBANANA_MODEL or per-call via `model`.
const DEFAULT_MODEL = process.env.NANOBANANA_MODEL || "gemini-3.1-flash-image";
// Veo 3.1 fast: the cheapest full-featured video model. Override via NANOBANANA_VIDEO_MODEL.
const DEFAULT_VIDEO_MODEL = process.env.NANOBANANA_VIDEO_MODEL || "veo-3.1-fast-generate-preview";
const API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

// Gemini's supported inline input types (GIF is not one of them; PDF is).
const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
};
const EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

let ai: GoogleGenAI | undefined;
function client(): GoogleGenAI {
  if (!API_KEY) {
    throw new Error(
      "GEMINI_API_KEY is not set. Get a key at https://aistudio.google.com/apikey and set it in the MCP server env.",
    );
  }
  return (ai ??= new GoogleGenAI({ apiKey: API_KEY }));
}

// MCP hosts spawn servers without a shell, so a literal ~ can arrive in paths. Expand it here.
function expandTilde(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

// MCP clients (e.g. Claude Desktop) often spawn servers with cwd=/. Never write there.
function defaultDir(): string {
  if (process.env.NANOBANANA_OUTPUT_DIR) return expandTilde(process.env.NANOBANANA_OUTPUT_DIR);
  const cwd = process.cwd();
  const unusable =
    cwd === "/" ||
    cwd === os.homedir() ||
    ["/usr", "/opt", "/var", "/etc", "/System", "/Library", "/private"].some(
      (p) => cwd === p || cwd.startsWith(p + "/"),
    );
  return unusable ? path.join(os.homedir(), "nano-banana") : path.join(cwd, "nano-banana");
}

function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return s || "image";
}

interface Options {
  model?: string;
  aspectRatio?: string;
  size?: "512" | "1K" | "2K" | "4K";
  grounding?: boolean;
  thinkingLevel?: "minimal" | "high";
  outputDir?: string;
  filename?: string;
}

async function run(prompt: string, images: string[], opts: Options): Promise<string> {
  const model = opts.model || DEFAULT_MODEL;

  const parts: Array<Record<string, unknown>> = [{ text: prompt }];
  for (const img of images) {
    const p = path.resolve(expandTilde(img));
    const ext = path.extname(p).toLowerCase();
    const mime = MIME[ext];
    if (!mime) {
      throw new Error(
        `Unsupported input image type "${ext || "(no extension)"}" for ${img}. Use png, jpg, webp, heic, or pdf.`,
      );
    }
    const data = await fs.readFile(p);
    parts.push({ inlineData: { data: data.toString("base64"), mimeType: mime } });
  }

  const config = {
    ...(opts.aspectRatio || opts.size
      ? { imageConfig: { aspectRatio: opts.aspectRatio, imageSize: opts.size } }
      : {}),
    ...(opts.grounding ? { tools: [{ googleSearch: {} }] } : {}),
    ...(opts.thinkingLevel
      ? {
          thinkingConfig: {
            thinkingLevel: opts.thinkingLevel === "high" ? ThinkingLevel.HIGH : ThinkingLevel.MINIMAL,
          },
        }
      : {}),
  };

  let res;
  try {
    res = await client().models.generateContent({
      model,
      contents: [{ role: "user", parts }],
      ...(Object.keys(config).length ? { config } : {}),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/not found|not supported|NOT_FOUND/i.test(msg)) {
      throw new Error(`Model "${model}" is not available: ${msg.slice(0, 200)}. Call list_models to see valid ids.`);
    }
    throw e;
  }

  // Always resolve to an absolute path: the returned "Saved:" path is the contract.
  const dir = path.resolve(opts.outputDir ? expandTilde(opts.outputDir) : defaultDir());
  await fs.mkdir(dir, { recursive: true });

  const saved: string[] = [];
  let note = "";
  for (const part of res.candidates?.[0]?.content?.parts ?? []) {
    if (part.inlineData?.data) {
      const mime = part.inlineData.mimeType ?? "image/png";
      const base =
        saved.length === 0 && opts.filename
          ? path.basename(opts.filename).replace(/\.(png|jpe?g|webp|gif)$/i, "")
          : `${slug(prompt)}-${Date.now().toString(36)}${saved.length ? `-${saved.length}` : ""}`;
      const file = path.join(dir, base + (EXT[mime] ?? ".png"));
      await fs.writeFile(file, Buffer.from(part.inlineData.data, "base64"));
      saved.push(file);
    } else if (part.text) {
      note = part.text;
    }
  }

  if (saved.length === 0) {
    const blocked = res.promptFeedback?.blockReason;
    throw new Error(
      note
        ? `No image returned. Model said: ${note.slice(0, 300)}`
        : `No image returned (model: ${model}${blocked ? `, blocked: ${blocked}` : ""}).`,
    );
  }
  return `Saved: ${saved.join(", ")} (${model})`;
}

// --- Video (Veo) ------------------------------------------------------------
// Generation takes 1-6 min but MCP clients kill tool calls at ~60s, so video is a
// job: submit returns an id, get_video_result polls. The server stays stateless —
// the job id carries everything, so a restarted process still resolves old jobs.

interface VideoOptions {
  model?: string;
  image?: string;
  referenceImages?: string[];
  referenceType?: "asset" | "style";
  video?: string;
  aspectRatio?: "16:9" | "9:16";
  resolution?: "720p" | "1080p" | "4k";
  durationSeconds?: 4 | 6 | 8;
  negativePrompt?: string;
  personGeneration?: "allow_all" | "allow_adult";
}

// Veo accepts only JPEG and PNG frames (narrower than the image tools).
const VIDEO_FRAME_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

async function frame(img: string): Promise<{ imageBytes: string; mimeType: string }> {
  const p = path.resolve(expandTilde(img));
  const ext = path.extname(p).toLowerCase();
  const mime = VIDEO_FRAME_MIME[ext];
  if (!mime) {
    throw new Error(`Unsupported input image type "${ext || "(no extension)"}" for ${img}. Use png or jpg.`);
  }
  return { imageBytes: (await fs.readFile(p)).toString("base64"), mimeType: mime };
}

// Veo has no free tier, and the model ids are previews that will be renamed.
function videoError(e: unknown, model: string): Error {
  const msg = e instanceof Error ? e.message : String(e);
  if (/billing|billed|payment required|quota|RESOURCE_EXHAUSTED|429|PERMISSION_DENIED/i.test(msg)) {
    return new Error(
      `Veo needs a paid-tier (billing-enabled) API key — there is no free tier for video. If billing is already enabled, check your API key restrictions or rate limits. (${msg.slice(0, 200)})`,
    );
  }
  if (/not found|NOT_FOUND/i.test(msg)) {
    return new Error(`Model "${model}" is not available: ${msg.slice(0, 200)}. Call list_models to see valid ids.`);
  }
  return e instanceof Error ? e : new Error(msg);
}

async function startVideo(prompt: string, opts: VideoOptions): Promise<string> {
  const model = opts.model || DEFAULT_VIDEO_MODEL;
  const lite = model.includes("lite");

  // Fail fast on documented constraints: reading files and submitting both cost time,
  // and a rejected submit can still burn quota.
  if (opts.video && lite) {
    throw new Error(
      `Model "${model}" does not support video extension. Use veo-3.1-fast-generate-preview or veo-3.1-generate-preview.`,
    );
  }
  if (opts.referenceImages?.length && opts.image) {
    throw new Error("referenceImages cannot be combined with a starting image. Use one or the other.");
  }
  if (opts.referenceImages?.length) {
    if (lite) {
      throw new Error(
        `Model "${model}" does not support reference images. Use veo-3.1-fast-generate-preview or veo-3.1-generate-preview.`,
      );
    }
    if (opts.referenceType === "style" && opts.referenceImages.length > 1) {
      throw new Error("Only 1 style reference image is allowed (up to 3 are allowed for referenceType \"asset\").");
    }
  }
  if (opts.resolution && opts.resolution !== "720p" && opts.durationSeconds && opts.durationSeconds !== 8) {
    throw new Error(`${opts.resolution} requires durationSeconds 8 (got ${opts.durationSeconds}).`);
  }

  const image = opts.image ? await frame(opts.image) : undefined;
  const referenceImages = opts.referenceImages?.length
    ? await Promise.all(
        opts.referenceImages.map(async (r) => ({
          image: await frame(r),
          referenceType:
            opts.referenceType === "style"
              ? VideoGenerationReferenceType.STYLE
              : VideoGenerationReferenceType.ASSET,
        })),
      )
    : undefined;

  // Extension works off the copy Google still holds, not local bytes: the Gemini API
  // rejects inline video (the SDK drops videoBytes whenever a uri is present).
  // Pass a bare uri, no mimeType: the SDK maps mimeType onto an `encoding` field that
  // Veo 3.1 rejects ("`encoding` isn't supported by this model"). The uri is enough.
  let video: { uri: string } | undefined;
  if (opts.video) {
    if (!/^https?:\/\//i.test(opts.video)) {
      throw new Error(
        `"${opts.video}" is not a Veo URI. Extension only works on videos still stored on Google's servers — pass the "Veo URI" printed by get_video_result. Videos expire there after ~2 days; if it has expired, generate a new one.`,
      );
    }
    video = { uri: opts.video };
  }

  const config = {
    ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
    ...(opts.resolution ? { resolution: opts.resolution } : {}),
    // Extension is fixed at 8s of new footage per step.
    ...(video ? { durationSeconds: 8 } : opts.durationSeconds ? { durationSeconds: opts.durationSeconds } : {}),
    ...(opts.negativePrompt ? { negativePrompt: opts.negativePrompt } : {}),
    ...(opts.personGeneration ? { personGeneration: opts.personGeneration } : {}),
    ...(referenceImages ? { referenceImages } : {}),
  };

  let operation;
  try {
    operation = await client().models.generateVideos({
      model,
      prompt,
      ...(image ? { image } : {}),
      ...(video ? { video } : {}),
      ...(Object.keys(config).length ? { config } : {}),
    });
  } catch (e) {
    throw videoError(e, model);
  }

  if (!operation.name) {
    throw new Error(`Veo returned no operation id for model "${model}", so there is nothing to poll. Try again.`);
  }
  return [
    `Video job started: ${slug(prompt)}~${operation.name}`,
    `Model ${model}, this typically takes 1-4 min (up to ~6). Call get_video_result with that jobId now:`,
    `the call itself waits while the job renders. Repeat until it returns a file path.`,
  ].join("\n");
}

async function videoResult(
  jobId: string,
  opts: { waitSeconds?: number; outputDir?: string; filename?: string },
): Promise<string> {
  // jobId is "<slug>~<operation name>"; be forgiving if an agent drops the slug.
  const cut = jobId.indexOf("~");
  const name = (cut === -1 ? jobId : jobId.slice(cut + 1)).trim();
  const base = (cut === -1 ? "" : jobId.slice(0, cut)) || "video";
  if (!name) {
    throw new Error(`Invalid jobId "${jobId}". Pass the id returned by generate_video or extend_video.`);
  }
  const model = /^models\/([^/]+)\/operations\//.exec(name)?.[1] ?? DEFAULT_VIDEO_MODEL;

  const deadline = Date.now() + (opts.waitSeconds ?? 45) * 1000;
  let op: GenerateVideosOperation;
  for (;;) {
    try {
      // getVideosOperation needs a real GenerateVideosOperation (it calls instance methods).
      op = await client().operations.getVideosOperation({
        operation: Object.assign(new GenerateVideosOperation(), { name }),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // A miss here means a bad or expired job id, not a bad model.
      if (/not found|NOT_FOUND|404/i.test(msg)) {
        throw new Error(
          `No video job found for "${jobId}". Check the id returned by generate_video; jobs expire, so start a new one if it is old. (${msg.slice(0, 200)})`,
        );
      }
      // A blip on one poll shouldn't lose a job that is still rendering: retry while time allows.
      const retryIn = deadline - Date.now();
      if (retryIn <= 0) throw videoError(e, model);
      await sleep(Math.min(10_000, retryIn));
      continue;
    }
    if (op.done) break;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(10_000, left));
  }

  if (!op.done) {
    return `Still processing (${jobId}). Generation typically takes 1-6 min total; call get_video_result again right away — each call waits while it renders.`;
  }
  if (op.error) {
    const { message, code } = op.error as { message?: unknown; code?: unknown };
    const detail = typeof message === "string" ? message : JSON.stringify(op.error);
    throw new Error(`Video job failed${code === undefined ? "" : ` (code ${String(code)})`}: ${detail.slice(0, 300)}`);
  }

  const videos = op.response?.generatedVideos ?? [];
  if (videos.length === 0) {
    const reasons = op.response?.raiMediaFilteredReasons ?? [];
    const filtered = op.response?.raiMediaFilteredCount;
    throw new Error(
      reasons.length
        ? `No video returned — content was filtered: ${reasons.join("; ").slice(0, 300)}`
        : `No video returned (model: ${model}${filtered ? `, filtered: ${filtered}` : ""}).`,
    );
  }

  const dir = path.resolve(opts.outputDir ? expandTilde(opts.outputDir) : defaultDir());
  await fs.mkdir(dir, { recursive: true });

  const saved: string[] = [];
  const uris: string[] = [];
  for (const generated of videos) {
    if (!generated.video) continue;
    const stem =
      saved.length === 0 && opts.filename
        ? path.basename(opts.filename).replace(/\.(mp4|mov|webm)$/i, "")
        : `${base}-${Date.now().toString(36)}${saved.length ? `-${saved.length}` : ""}`;
    const file = path.join(dir, stem + ".mp4");
    // Google deletes generated videos server-side after ~2 days, so pull them now.
    await client().files.download({ file: generated.video, downloadPath: file });
    saved.push(file);
    if (generated.video.uri) uris.push(generated.video.uri);
  }
  if (saved.length === 0) throw new Error(`No downloadable video in the finished job (model: ${model}).`);
  // extend_video needs the server-side copy, which local bytes can't stand in for.
  const uriLine = uris.length ? `\nVeo URI (needed for extend_video; expires ~2 days): ${uris.join(", ")}` : "";
  return `Saved: ${saved.join(", ")} (${model})${uriLine}`;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
async function asText(fn: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: await fn() }] };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
  }
}

const common = {
  model: z.string().optional().describe(`Gemini image model id (default: ${DEFAULT_MODEL})`),
  aspectRatio: z
    .string()
    .optional()
    .describe(
      "e.g. 1:1, 16:9, 9:16, 21:9, up to 1:4 or 8:1. Use 16:9 or 9:16 if you plan to animate the result with generate_video.",
    ),
  size: z.enum(["512", "1K", "2K", "4K"]).optional().describe("Output resolution"),
  grounding: z.boolean().optional().describe("Ground with Google Search for factual accuracy"),
  thinkingLevel: z
    .enum(["minimal", "high"])
    .optional()
    .describe("Model reasoning effort; high helps complex or text-heavy images"),
  outputDir: z.string().optional().describe("Save directory (default: ./nano-banana)"),
  filename: z.string().optional().describe("Base filename without extension"),
};

const server = new McpServer({ name: "nanobanana-mcp", version });

server.registerTool(
  "generate_image",
  {
    description: "Generate an image from a text prompt. Saves to disk and returns the file path.",
    inputSchema: { prompt: z.string().describe("Image description"), ...common },
  },
  async ({ prompt, ...opts }) => asText(() => run(prompt, [], opts)),
);

server.registerTool(
  "edit_image",
  {
    description:
      "Edit or combine images per a text prompt. First image is the base; any others are references (style, characters, objects). Saves to disk and returns the file path.",
    inputSchema: {
      prompt: z.string().describe("Edit instruction"),
      images: z.array(z.string()).min(1).describe("Input image file path(s)"),
      ...common,
    },
  },
  async ({ prompt, images, ...opts }) => asText(() => run(prompt, images, opts)),
);

server.registerTool(
  "generate_video",
  {
    description:
      "Start generating a video with Google Veo from a text prompt, optionally animating a starting image. Returns a job id immediately — generation takes 1-6 minutes; call get_video_result with the job id to poll and save the video. Veo bills per second of output (paid-tier API key required).",
    inputSchema: {
      prompt: z
        .string()
        .describe("Describe the scene, motion, camera, and any dialogue or SFX (Veo generates native audio)"),
      image: z
        .string()
        .optional()
        .describe(
          "Image file path to use as the starting frame (image-to-video). Veo crops it to aspectRatio, so generate it 16:9 or 9:16 to keep the composition.",
        ),
      referenceImages: z
        .array(z.string())
        .max(3)
        .optional()
        .describe(
          "Image paths for character/object/style consistency: up to 3 for referenceType asset, only 1 for style. Not combinable with a starting image, and not supported by the lite model.",
        ),
      referenceType: z
        .enum(["asset", "style"])
        .optional()
        .describe(
          "How referenceImages are used: asset = characters/objects/scenes (default, up to 3), style = aesthetics (1 only). Applies to all of them.",
        ),
      model: z
        .string()
        .optional()
        .describe(
          `Veo model id (default: ${DEFAULT_VIDEO_MODEL}). veo-3.1-generate-preview ($0.40/s), veo-3.1-fast-generate-preview ($0.10/s), veo-3.1-lite-generate-preview ($0.05/s).`,
        ),
      aspectRatio: z.enum(["16:9", "9:16"]).optional().describe("16:9 landscape or 9:16 portrait"),
      resolution: z
        .enum(["720p", "1080p", "4k"])
        .optional()
        .describe("Output resolution; 1080p and 4k require durationSeconds 8, and lite has no 4k"),
      durationSeconds: z
        .union([z.literal(4), z.literal(6), z.literal(8)])
        .optional()
        .describe("Seconds of video; must be 8 with referenceImages or 1080p/4k"),
      negativePrompt: z.string().optional().describe("What should not appear in the video"),
      personGeneration: z
        .enum(["allow_all", "allow_adult"])
        .optional()
        .describe(
          "allow_all is accepted only for text-to-video and extension; image-based generation (image, referenceImages) requires allow_adult, and EU/UK/CH/MENA accept only allow_adult",
        ),
    },
  },
  async ({ prompt, ...opts }) => asText(() => startVideo(prompt, opts)),
);

server.registerTool(
  "extend_video",
  {
    description:
      "Extend a previously Veo-generated video by ~7 seconds, continuing from its final second. Takes the Veo URI printed by get_video_result (not a local file — Google must still hold the video, which it deletes after ~2 days). Input up to ~141s, output up to ~148s over at most 20 extensions, always 720p. Not supported by the lite model. Returns a job id; poll with get_video_result.",
    inputSchema: {
      prompt: z.string().describe("What happens next in the extended video"),
      video: z
        .string()
        .describe('The "Veo URI" printed by get_video_result (an https:// URI, not a local file path)'),
      model: z
        .string()
        .optional()
        .describe(`Veo model id (default: ${DEFAULT_VIDEO_MODEL}); the lite model cannot extend`),
      negativePrompt: z.string().optional().describe("What should not appear in the extension"),
    },
  },
  async ({ prompt, ...opts }) => asText(() => startVideo(prompt, opts)),
);

server.registerTool(
  "get_video_result",
  {
    description:
      "Check a Veo video job and save the video when ready. The call itself blocks while the job renders (up to waitSeconds, default 45), so call it immediately after generate_video and again as soon as it returns — no need to pause in between. Downloads promptly — Google deletes generated videos after ~2 days — and prints the Veo URI that extend_video needs.",
    inputSchema: {
      jobId: z.string().describe("Job id from generate_video or extend_video"),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(45)
        .optional()
        .describe("How long this call waits for the job before returning (default 45, which is also the max)"),
      outputDir: z.string().optional().describe("Save directory (default: ./nano-banana)"),
      filename: z.string().optional().describe("Base filename without extension"),
    },
  },
  async ({ jobId, ...opts }) => asText(() => videoResult(jobId, opts)),
);

server.registerTool(
  "list_models",
  {
    description: "List the Gemini image and Veo video model ids usable with this server.",
    inputSchema: {},
  },
  async () =>
    asText(async () => {
      const pager = await client().models.list({ config: { pageSize: 200 } });
      const images: string[] = [];
      const videos: string[] = [];
      for await (const m of pager) {
        const id = (m.name ?? "").replace("models/", "");
        const label = `${id} (${m.displayName ?? "?"})`;
        if (id.includes("image") && (m.supportedActions ?? []).includes("generateContent")) {
          images.push(`${label}${id === DEFAULT_MODEL ? " [default]" : ""}`);
        }
        // Veo models advertise predictLongRunning, not generateContent.
        if (id.includes("veo") && (m.supportedActions ?? []).includes("predictLongRunning")) {
          videos.push(`${label}${id === DEFAULT_VIDEO_MODEL ? " [default]" : ""}`);
        }
      }
      return [
        `Image models:\n${images.sort().join("\n") || "(none available for this API key)"}`,
        `Video models:\n${videos.sort().join("\n") || "(none available for this API key)"}`,
      ].join("\n\n");
    }),
);

await server.connect(new StdioServerTransport());
console.error(`nanobanana-mcp ready (image: ${DEFAULT_MODEL}, video: ${DEFAULT_VIDEO_MODEL})`);
