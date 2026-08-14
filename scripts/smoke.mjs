// E2E smoke test: spawns the built server as a real MCP stdio client would.
// Protocol checks always run; live image generation runs only if GEMINI_API_KEY is set.
// Live video generation is opt-in via SMOKE_VIDEO=1 (costs ~$0.20 of paid-tier Veo).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanobanana-smoke-"));
const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: [new URL("../dist/index.js", import.meta.url).pathname],
    env: { ...process.env, NANOBANANA_OUTPUT_DIR: outDir },
  }),
);

const fail = (msg) => {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
};

// 1. Protocol: tools are listed with expected shapes
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
if (
  names.join(",") !==
  "edit_image,extend_video,generate_image,generate_video,get_video_result,list_models"
)
  fail(`unexpected tools: ${names}`);
const gen = tools.find((t) => t.name === "generate_image");
if (!gen.inputSchema.properties.prompt || !gen.inputSchema.properties.model)
  fail("generate_image schema missing prompt/model");
const vid = tools.find((t) => t.name === "generate_video");
if (!vid.inputSchema.properties.prompt || !vid.inputSchema.properties.durationSeconds)
  fail("generate_video schema missing prompt/durationSeconds");
console.log("PASS: tools/list");

// 1b. Local guards (no API needed): tilde expansion + unsupported input type
const rT = await client.callTool({
  name: "edit_image",
  arguments: { prompt: "x", images: ["~/nonexistent-nanobanana-smoke.png"] },
});
if (!rT.isError || !rT.content[0].text.includes(os.homedir()))
  fail(`tilde not expanded: ${rT.content[0].text}`);
console.log("PASS: ~/ expands to homedir");

const rB = await client.callTool({
  name: "edit_image",
  arguments: { prompt: "x", images: ["/tmp/whatever.bmp"] },
});
if (!rB.isError || !rB.content[0].text.includes("Unsupported input image type"))
  fail(`bmp should be rejected locally: ${rB.content[0].text}`);
console.log("PASS: unsupported input type -> clear local error");

const rV = await client.callTool({
  name: "extend_video",
  arguments: { prompt: "x", video: "/tmp/whatever.mp4" },
});
if (!rV.isError || !rV.content[0].text.includes("is not a Veo URI"))
  fail(`local video path should be rejected: ${rV.content[0].text}`);
console.log("PASS: local path to extend_video -> asks for the Veo URI");

const rC = await client.callTool({
  name: "generate_video",
  arguments: { prompt: "x", image: "/tmp/a.png", referenceImages: ["/tmp/b.png"] },
});
if (!rC.isError || !rC.content[0].text.includes("cannot be combined"))
  fail(`image + referenceImages should be rejected: ${rC.content[0].text}`);
console.log("PASS: image + referenceImages -> clear local error");

if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
  console.log("SKIP: live API tests (no GEMINI_API_KEY)");
  await client.close();
  process.exit(0);
}

// 2. Live: generate
const r1 = await client.callTool({
  name: "generate_image",
  arguments: { prompt: "a tiny banana wearing sunglasses, flat sticker style", filename: "smoke-gen" },
});
const text1 = r1.content[0].text;
if (r1.isError) fail(`generate_image errored: ${text1}`);
const file1 = text1.match(/Saved: (\S+?\.(?:png|jpg|webp))/)?.[1];
if (!file1 || !fs.existsSync(file1) || fs.statSync(file1).size < 1000)
  fail(`no image file from generate_image: ${text1}`);
console.log(`PASS: generate_image -> ${file1} (${fs.statSync(file1).size} bytes)`);

// 3. Live: edit the generated image
const r2 = await client.callTool({
  name: "edit_image",
  arguments: { prompt: "make the background bright red", images: [file1], filename: "smoke-edit" },
});
const text2 = r2.content[0].text;
if (r2.isError) fail(`edit_image errored: ${text2}`);
const file2 = text2.match(/Saved: (\S+?\.(?:png|jpg|webp))/)?.[1];
if (!file2 || !fs.existsSync(file2) || fs.statSync(file2).size < 1000)
  fail(`no image file from edit_image: ${text2}`);
console.log(`PASS: edit_image -> ${file2} (${fs.statSync(file2).size} bytes)`);

// 4. Error path: bad model id surfaces a clean error pointing at list_models
const r3 = await client.callTool({
  name: "generate_image",
  arguments: { prompt: "x", model: "not-a-real-model" },
});
if (!r3.isError) fail("bad model id should return isError");
if (!r3.content[0].text.includes("list_models")) fail(`bad-model error lacks list_models hint: ${r3.content[0].text}`);
console.log("PASS: bad model id -> clean error with list_models hint");

// 5. Live: list_models returns image and video sections including the defaults
const r4 = await client.callTool({ name: "list_models", arguments: {} });
const text4 = r4.content[0].text;
if (
  r4.isError ||
  !text4.includes("Image models:") ||
  !text4.includes("Video models:") ||
  !text4.includes("gemini-3.1-flash-image") ||
  !text4.includes("[default]")
)
  fail(`list_models unexpected: ${text4}`);
console.log(`PASS: list_models -> ${text4.split("\n").length} lines (image + video sections)`);

// 6. Live video (opt-in only: Veo is paid-tier and this costs ~$0.20).
if (process.env.SMOKE_VIDEO !== "1") {
  console.log("SKIP: live video tests (set SMOKE_VIDEO=1 to run; ~$0.20 of paid-tier Veo)");
} else {
  const r5 = await client.callTool({
    name: "generate_video",
    arguments: {
      prompt: "a tiny banana wearing sunglasses skateboarding, locked-off camera",
      model: "veo-3.1-lite-generate-preview",
      durationSeconds: 4,
      resolution: "720p",
    },
  });
  const text5 = r5.content[0].text;
  if (r5.isError) fail(`generate_video errored: ${text5}`);
  const jobId = text5.match(/Video job started: (\S+)/)?.[1];
  if (!jobId) fail(`no jobId from generate_video: ${text5}`);
  console.log(`PASS: generate_video -> job ${jobId}`);

  let file3, text6;
  for (let i = 0; i < 12 && !file3; i++) {
    const r6 = await client.callTool({
      name: "get_video_result",
      arguments: { jobId, waitSeconds: 45, filename: "smoke-video" },
    });
    text6 = r6.content[0].text;
    if (r6.isError) fail(`get_video_result errored: ${text6}`);
    if (text6.startsWith("Saved: ")) file3 = text6.match(/Saved: (\S+?\.mp4)/)?.[1];
    else console.log(`  ... ${text6.split("\n")[0]}`);
  }
  if (!file3 || !fs.existsSync(file3) || fs.statSync(file3).size < 10000)
    fail(`no video file from get_video_result (job ${jobId})`);
  console.log(`PASS: get_video_result -> ${file3} (${fs.statSync(file3).size} bytes)`);

  // extend_video needs this URI; a missing one would only show up in production.
  const uri = text6.match(/Veo URI[^:]*: (\S+)/)?.[1];
  if (!uri || !uri.startsWith("http")) fail(`get_video_result printed no Veo URI: ${text6}`);
  console.log(`PASS: get_video_result prints the Veo URI -> ${uri.slice(0, 60)}…`);
}

await client.close();
console.log(`\nAll smoke tests passed. Output: ${outDir}`);
