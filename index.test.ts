import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

let root: string;
const hasFfmpeg = Bun.which("ffmpeg") != null && Bun.which("ffprobe") != null;

beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "compress-"));
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));

async function folder(name: string): Promise<string> {
	const dir = path.join(root, name);
	await fs.mkdir(dir);
	return dir;
}

// Tests have no TTY, so the CLI uses its defaults: images + videos, 50% resize.
async function run(args: string[], env = process.env) {
	const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "index.ts"), ...args], {
		stdin: "ignore", stdout: "pipe", stderr: "pipe", env,
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
	]);
	return { code, text: out + err };
}

async function ffmpeg(...args: string[]) {
	const proc = Bun.spawn(["ffmpeg", "-loglevel", "error", "-y", ...args]);
	expect(await proc.exited).toBe(0);
}

function noise(width: number, height: number) {
	return sharp({ create: { width, height, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 40 } } });
}

test("converts a PNG to WebP at half size", async () => {
	const dir = await folder("png");
	await noise(200, 100).png().toFile(path.join(dir, "a.png"));
	expect((await run([dir])).code).toBe(0);
	const meta = await sharp(path.join(dir, "compressed-content", "a-1.webp")).metadata();
	expect([meta.format, meta.width, meta.height]).toEqual(["webp", 100, 50]);
});

test("applies EXIF orientation", async () => {
	const dir = await folder("exif");
	await noise(200, 100).withMetadata({ orientation: 6 }).jpeg().toFile(path.join(dir, "a.jpg"));
	expect((await run([dir])).code).toBe(0);
	const meta = await sharp(path.join(dir, "compressed-content", "a-1.webp")).metadata();
	expect([meta.width, meta.height]).toEqual([50, 100]);
});

test("keeps every frame of an animated GIF", async () => {
	const dir = await folder("gif");
	const frames = await Promise.all([1, 2, 3].map(() => noise(80, 60).png().toBuffer()));
	await sharp(frames, { join: { animated: true } }).gif().toFile(path.join(dir, "a.gif"));
	expect((await run([dir])).code).toBe(0);
	const meta = await sharp(path.join(dir, "compressed-content", "a-1.webp"), { animated: true }).metadata();
	expect([meta.pages, meta.width, meta.pageHeight]).toEqual([3, 40, 30]);
});

test("explains that ffmpeg is missing", async () => {
	const dir = await folder("missing");
	await fs.writeFile(path.join(dir, "a.mp4"), "x");
	const result = await run([dir], { ...process.env, PATH: dir });
	expect(result.code).toBe(1);
	expect(result.text).toContain("ffmpeg and ffprobe must be installed");
	expect(result.text).not.toContain("ENOENT");
});

test("does not write an image larger than the original", async () => {
	const dir = await folder("larger");
	await noise(400, 400).webp({ quality: 1 }).toFile(path.join(dir, "a.webp"));
	const result = await run([dir, "--quality", "100"]);
	expect(result.code).toBe(0);
	expect(result.text).toContain("kept original");
	expect(await fs.readdir(path.join(dir, "compressed-content"))).toEqual([]);
});

test.if(hasFfmpeg)("converts BMP files through ffmpeg", async () => {
	const dir = await folder("bmp");
	await ffmpeg("-f", "lavfi", "-i", "testsrc=s=200x100", "-frames:v", "1", path.join(dir, "a.bmp"));
	expect((await run([dir])).code).toBe(0);
	const meta = await sharp(path.join(dir, "compressed-content", "a-1.webp")).metadata();
	expect([meta.width, meta.height]).toEqual([100, 50]);
});

test("explains that BMP files need ffmpeg", async () => {
	const dir = await folder("bmp-missing");
	await fs.writeFile(path.join(dir, "a.bmp"), "BM");
	const result = await run([dir], { ...process.env, PATH: dir });
	expect(result.code).toBe(1);
	expect(result.text).toContain("BMP files need ffmpeg");
});

test("--quality changes the output size", async () => {
	const dir = await folder("quality");
	const input = path.join(dir, "a.png");
	const output = path.join(dir, "compressed-content", "a-1.webp");
	await noise(400, 400).png().toFile(input);
	expect((await run([dir, "--quality", "10"])).code).toBe(0);
	const low = (await fs.stat(output)).size;
	expect((await run([dir, "--quality", "90"])).code).toBe(0);
	expect((await fs.stat(output)).size).toBeGreaterThan(low);
});

test("rejects an invalid --quality", async () => {
	for (const value of ["0", "101", "abc"]) {
		const result = await run([root, "--quality", value]);
		expect(result.code).toBe(1);
		expect(result.text).toContain("between 1 and 100");
	}
});

test.if(hasFfmpeg)("converts a video with odd dimensions and audio to WebM", async () => {
	const dir = await folder("video");
	await ffmpeg("-f", "lavfi", "-i", "testsrc=s=161x121:d=1", "-f", "lavfi", "-i", "sine=d=1", "-pix_fmt", "yuv444p", path.join(dir, "a.mp4"));
	expect((await run([dir])).code).toBe(0);
	const probe = Bun.spawn(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", path.join(dir, "compressed-content", "a-1.webm")]);
	expect((await new Response(probe.stdout).text()).trim().split("\n").sort()).toEqual(["opus", "vp9"]);
}, 30_000);
