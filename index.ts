import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import * as p from "@clack/prompts";
import c from "picocolors";
import sharp from "sharp";

const IMAGE_EXTENSIONS = new Set([
	".jpg",
	".jpeg",
	".png",
	".gif",
	".webp",
	".tiff",
	".tif",
	".bmp",
	".avif",
]);

const VIDEO_EXTENSIONS = new Set([
	".mp4",
	".mov",
	".m4v",
	".avi",
	".mkv",
	".webm",
	".wmv",
	".flv",
	".mpeg",
	".mpg",
]);

type Mode = "images" | "videos" | "both";

type VideoPlan = {
	beforeInput: string[];
	videoCodec: string[];
	audioCodec: string[];
};

type GpuPlan = {
	available: boolean;
	decode: boolean;
	encode: boolean;
	label: string;
	note: string;
	gpu: VideoPlan;
	cpu: VideoPlan;
};

const CPU_VIDEO_PLAN: VideoPlan = {
	beforeInput: [],
	videoCodec: [
		"-c:v", "libvpx-vp9",
		"-crf", "36",
		"-b:v", "0",
		"-deadline", "good",
		"-cpu-used", "1",
		"-row-mt", "1",
		"-threads", "0",
		"-tile-columns", "2",
		"-auto-alt-ref", "1",
		"-lag-in-frames", "25",
		"-pix_fmt", "yuv420p",
	],
	audioCodec: ["-c:a", "libopus", "-b:a", "64k"],
};

function extensionOf(filePath: string): string {
	return path.extname(filePath).toLowerCase();
}

function timestamp(): string {
	return new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
	const total = Math.floor(seconds);
	const m = Math.floor(total / 60);
	const s = total % 60;
	return `${m}:${s.toString().padStart(2, "0")}`;
}

function progressBar(ratio: number, width = 24): string {
	const clamped = Math.min(1, Math.max(0, ratio));
	const filled = Math.round(clamped * width);
	return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function onCancel(): never {
	p.cancel("Cancelled.");
	process.exit(0);
}

async function ffmpegText(args: string[]): Promise<string> {
	const proc = Bun.spawn(["ffmpeg", ...args], { stdout: "pipe", stderr: "pipe" });
	const [out, err] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	await proc.exited;
	return `${out}\n${err}`;
}

async function detectGpuPlan(): Promise<GpuPlan> {
	try {
		const hwaccels = new Set(
			(await ffmpegText(["-hide_banner", "-hwaccels"]))
				.split(/\r?\n/)
				.map((line) => line.trim().toLowerCase())
				.filter((line) => line.length > 0 && !line.includes("hardware acceleration")),
		);
		const encoders = await ffmpegText(["-hide_banner", "-encoders"]);

		if (/\bvp9_vaapi\b/.test(encoders) && hwaccels.has("vaapi")) {
			return {
				available: true,
				decode: true,
				encode: true,
				label: "VAAPI (GPU decode + VP9 encode)",
				note: "Using your GPU for both decode and WebM/VP9 encode.",
				gpu: {
					beforeInput: ["-hwaccel", "vaapi", "-hwaccel_output_format", "vaapi"],
					videoCodec: ["-c:v", "vp9_vaapi", "-global_quality", "36", "-b:v", "0"],
					audioCodec: CPU_VIDEO_PLAN.audioCodec,
				},
				cpu: CPU_VIDEO_PLAN,
			};
		}

		if (/\bvp9_qsv\b/.test(encoders) && hwaccels.has("qsv")) {
			return {
				available: true,
				decode: true,
				encode: true,
				label: "Intel Quick Sync (GPU decode + VP9 encode)",
				note: "Using Intel GPU for both decode and WebM/VP9 encode.",
				gpu: {
					beforeInput: ["-hwaccel", "qsv", "-hwaccel_output_format", "qsv"],
					videoCodec: ["-c:v", "vp9_qsv", "-global_quality", "36"],
					audioCodec: CPU_VIDEO_PLAN.audioCodec,
				},
				cpu: CPU_VIDEO_PLAN,
			};
		}

		if (hwaccels.has("videotoolbox")) {
			return {
				available: true,
				decode: true,
				encode: false,
				label: "VideoToolbox (GPU decode)",
				note: "Videos always encode to WebM/VP9 on the CPU. Apple GPUs cannot encode VP9, so GPU mode only accelerates decode.",
				gpu: { ...CPU_VIDEO_PLAN, beforeInput: ["-hwaccel", "videotoolbox"] },
				cpu: CPU_VIDEO_PLAN,
			};
		}

		if (hwaccels.has("cuda")) {
			return {
				available: true,
				decode: true,
				encode: false,
				label: "NVIDIA NVDEC (GPU decode)",
				note: "NVIDIA can decode on the GPU, but NVENC cannot encode VP9/WebM. Encode still uses the CPU.",
				gpu: { ...CPU_VIDEO_PLAN, beforeInput: ["-hwaccel", "cuda"] },
				cpu: CPU_VIDEO_PLAN,
			};
		}
	} catch {
		// ffmpeg missing or probe failed
	}

	return {
		available: false,
		decode: false,
		encode: false,
		label: "CPU only",
		note: "No usable GPU video accelerator was found. Images always encode on CPU.",
		gpu: CPU_VIDEO_PLAN,
		cpu: CPU_VIDEO_PLAN,
	};
}

async function askQuestions(gpu: GpuPlan): Promise<{ mode: Mode; halfSize: boolean; useGpu: boolean }> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		p.log.info("Non-interactive mode: images + videos, 50% image resize, original video resolution, GPU if available.");
		return { mode: "both", halfSize: true, useGpu: gpu.available };
	}

	const mode = await p.select({
		message: "What should we compress?",
		initialValue: "both" as Mode,
		options: [
			{ value: "both", label: "Images and videos", hint: "WebP + WebM" },
			{ value: "images", label: "Images only", hint: "WebP" },
			{ value: "videos", label: "Videos only", hint: "WebM" },
		],
	});
	if (p.isCancel(mode)) onCancel();

	let halfSize = true;
	if (mode !== "videos") {
		const resize = await p.confirm({
			message: "Reduce image resolution by 50%? (videos keep original size)",
			initialValue: true,
		});
		if (p.isCancel(resize)) onCancel();
		halfSize = resize;
	}

	let useGpu = false;
	if (mode !== "images") {
		const gpuHint = gpu.available
			? gpu.encode
				? "GPU decode + VP9 encode"
				: "GPU decode, CPU WebM encode"
			: "not available on this machine";
		const gpuAnswer = await p.confirm({
			message: `Enable GPU acceleration? ${c.dim(`(${gpuHint})`)}`,
			initialValue: gpu.available,
		});
		if (p.isCancel(gpuAnswer)) onCancel();
		useGpu = gpuAnswer && gpu.available;
		if (gpuAnswer && !gpu.available) {
			p.log.warn(gpu.note);
		} else if (useGpu) {
			p.log.info(`${c.cyan(gpu.label)}. ${gpu.note}`);
		}
	} else {
		p.log.info("Image WebP conversion is CPU-only (libvips/libwebp). GPU does not speed this up.");
	}

	return { mode, halfSize, useGpu };
}

async function commandOk(command: string, args: string[]): Promise<boolean> {
	if (Bun.which(command) == null) return false;
	const proc = Bun.spawn([command, ...args], { stdout: "ignore", stderr: "ignore" });
	return (await proc.exited) === 0;
}

type VideoInfo = {
	duration: number | null;
	width: number | null;
	height: number | null;
	videoBitrate: number | null;
	audioBitrate: number | null;
	hasAudio: boolean;
};

function parsePositiveNumber(value: unknown): number | null {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) && n > 0 ? n : null;
}

async function probeVideo(inputPath: string): Promise<VideoInfo> {
	const proc = Bun.spawn(
		["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", inputPath],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const raw = await new Response(proc.stdout).text();
	if ((await proc.exited) !== 0) {
		return { duration: null, width: null, height: null, videoBitrate: null, audioBitrate: null, hasAudio: false };
	}
	try {
		const data = JSON.parse(raw) as {
			format?: { duration?: string; bit_rate?: string };
			streams?: Array<{ codec_type?: string; bit_rate?: string; width?: number; height?: number }>;
		};
		const video = data.streams?.find((stream) => stream.codec_type === "video");
		const audio = data.streams?.find((stream) => stream.codec_type === "audio");
		return {
			duration: parsePositiveNumber(data.format?.duration),
			width: parsePositiveNumber(video?.width),
			height: parsePositiveNumber(video?.height),
			videoBitrate: parsePositiveNumber(video?.bit_rate),
			audioBitrate: parsePositiveNumber(audio?.bit_rate),
			hasAudio: audio != null,
		};
	} catch {
		return { duration: null, width: null, height: null, videoBitrate: null, audioBitrate: null, hasAudio: false };
	}
}

function ffmpegBitrate(bps: number): string {
	return `${Math.max(1, Math.round(bps / 1000))}k`;
}

function withBitrate(args: string[], bitrate: string): string[] {
	const next = [...args];
	const bitrateIndex = next.indexOf("-b:v");
	if (bitrateIndex >= 0 && bitrateIndex + 1 < next.length) next[bitrateIndex + 1] = bitrate;
	else next.push("-b:v", bitrate);

	const maxIndex = next.indexOf("-maxrate");
	if (maxIndex >= 0 && maxIndex + 1 < next.length) next[maxIndex + 1] = bitrate;
	else next.push("-maxrate", bitrate);
	return next;
}

function withCrf(args: string[], crf: string): string[] {
	const next = [...args];
	for (const flag of ["-crf", "-global_quality"] as const) {
		const index = next.indexOf(flag);
		if (index >= 0 && index + 1 < next.length) next[index + 1] = crf;
	}
	return next;
}

async function targetVideoBitrate(inputPath: string, info: VideoInfo): Promise<number> {
	const fileBytes = (await fs.stat(inputPath)).size;
	const fileBitsPerSec = info.duration ? (fileBytes * 8) / info.duration : null;
	const sourceVideo = info.videoBitrate
		?? (fileBitsPerSec != null ? Math.max(1, fileBitsPerSec - (info.audioBitrate ?? 64_000)) : null);
	const capped = sourceVideo != null
		? sourceVideo * 0.5
		: fileBitsPerSec != null
			? fileBitsPerSec * 0.5
			: 400_000;
	return Math.max(80_000, Math.floor(capped));
}

// sharp cannot read BMP, so let ffmpeg turn it into a PNG first.
async function decodeBmp(inputPath: string): Promise<Buffer> {
	if (Bun.which("ffmpeg") == null) throw new Error("BMP files need ffmpeg installed and on your PATH");
	const proc = Bun.spawn(
		["ffmpeg", "-loglevel", "error", "-i", inputPath, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"],
		{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	const [png, stderr, code] = await Promise.all([
		new Response(proc.stdout).arrayBuffer(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(stderr.trim() || "Could not read BMP file");
	return Buffer.from(png);
}

async function compressImage(inputPath: string, outputPath: string, halfSize: boolean, quality: number): Promise<void> {
	// Other multi-page formats (such as TIFF) are documents, not animations.
	const animated = [".gif", ".webp"].includes(extensionOf(inputPath));
	const source = extensionOf(inputPath) === ".bmp" ? await decodeBmp(inputPath) : inputPath;
	const meta = await sharp(source, { animated }).metadata();
	const frameHeight = meta.pageHeight ?? meta.height;
	if (meta.width == null || frameHeight == null) throw new Error("Could not read image dimensions");

	const oriented = meta.orientation != null && meta.orientation >= 5;
	const width = oriented ? frameHeight : meta.width;
	const height = oriented ? meta.width : frameHeight;

	let pipeline = sharp(source, { animated });
	if ((meta.pages ?? 1) === 1) pipeline = pipeline.rotate();
	if (halfSize) {
		pipeline = pipeline.resize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)));
	}
	await pipeline.webp({ quality }).toFile(outputPath);
}

function parseProgressTime(chunk: string): number | null {
	const us = chunk.match(/out_time_us=(\d+)/);
	if (us) return Number(us[1]) / 1_000_000;
	const ms = chunk.match(/out_time_ms=(\d+)/);
	if (ms) return Number(ms[1]) / 1_000_000;
	const clock = chunk.match(/out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
	if (clock) return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
	return null;
}

async function runFfmpeg(
	args: string[],
	onProgress: (timeSec: number) => void,
): Promise<number> {
	const proc = Bun.spawn(["ffmpeg", ...args], { stdout: "pipe", stderr: "pipe" });
	const decoder = new TextDecoder();
	let buffer = "";

	const readProgress = async () => {
		const reader = proc.stdout.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const parts = buffer.split(/\r?\n/);
			buffer = parts.pop() ?? "";
			const time = parseProgressTime(parts.join("\n"));
			if (time != null) onProgress(time);
		}
	};

	const stderrPromise = new Response(proc.stderr).text();
	await readProgress();
	const code = await proc.exited;
	const stderr = await stderrPromise;
	if (code !== 0) {
		const detail = stderr.trim().split(/\r?\n/).slice(-8).join("\n");
		throw new Error(detail || `ffmpeg exited with code ${code}`);
	}
	return code;
}

async function compressVideo(
	inputPath: string,
	outputPath: string,
	plan: VideoPlan,
	onProgress: (ratio: number, timeSec: number, duration: number | null) => void,
): Promise<void> {
	const info = await probeVideo(inputPath);
	const duration = info.duration;
	const bitrate = ffmpegBitrate(await targetVideoBitrate(inputPath, info));
	const evenWidth = info.width != null ? info.width + (info.width % 2) : 0;
	const evenHeight = info.height != null ? info.height + (info.height % 2) : 0;
	const sizeFilter = info.width != null && info.height != null && (evenWidth !== info.width || evenHeight !== info.height)
		? `pad=${evenWidth}:${evenHeight}:0:0`
		: null;

	const run = async (videoPlan: VideoPlan, rate: string, crf?: string) => {
		const codec = crf ? withCrf(videoPlan.videoCodec, crf) : videoPlan.videoCodec;
		const args = [
			"-hide_banner",
			"-loglevel",
			"error",
			"-nostats",
			...videoPlan.beforeInput,
			"-i",
			inputPath,
			"-map",
			"0:v:0",
			"-sn",
			"-dn",
			"-map_metadata",
			"-1",
			"-map_chapters",
			"-1",
			...withBitrate(codec, rate),
			...(sizeFilter ? ["-vf", sizeFilter] : []),
		];
		if (info.hasAudio) args.push("-map", "0:a:0", ...videoPlan.audioCodec);
		args.push("-progress", "pipe:1", "-y", outputPath);
		await runFfmpeg(args, (timeSec) => {
			const ratio = duration ? Math.min(1, timeSec / duration) : 0;
			onProgress(ratio, timeSec, duration);
		});
	};

	try {
		await run(plan, bitrate);
	} catch (error) {
		if (plan.beforeInput.length === 0) throw error;
		await fs.unlink(outputPath).catch(() => {});
		onProgress(0, 0, duration);
		await run(CPU_VIDEO_PLAN, bitrate);
	}

	const inputBytes = (await fs.stat(inputPath)).size;
	const outputBytes = (await fs.stat(outputPath)).size;
	if (outputBytes >= inputBytes) {
		await fs.unlink(outputPath).catch(() => {});
		onProgress(0, 0, duration);
		const tighter = ffmpegBitrate(Math.max(80_000, Math.round(Number.parseInt(bitrate, 10) * 1000 * 0.55)));
		await run(CPU_VIDEO_PLAN, tighter, "42");
	}
}

async function compressFiles(
	files: string[],
	mode: Exclude<Mode, "both">,
	outputDir: string,
	halfSize: boolean,
	singleFile: boolean,
	gpu: GpuPlan,
	useGpu: boolean,
	quality: number,
): Promise<void> {
	let failed = 0;
	let skipped = 0;
	const spinner = p.spinner();

	for (let i = 0; i < files.length; i++) {
		const inputPath = files[i];
		const inputName = path.basename(inputPath);
		const stem = path.basename(inputName, path.extname(inputName));
		const videoPlan = useGpu ? gpu.gpu : gpu.cpu;
		const ext = mode === "images" ? "webp" : "webm";
		const outputName = singleFile
			? `compressed-${stem}-${timestamp()}.${ext}`
			: `${stem}-${i + 1}.${ext}`;
		const outputPath = path.join(outputDir, outputName);
		const label = `${c.dim(`[${i + 1}/${files.length}]`)} ${inputName}`;

		try {
			const before = (await fs.stat(inputPath)).size;
			spinner.start(label);

			if (mode === "images") {
				await compressImage(inputPath, outputPath, halfSize, quality);
			} else {
				await compressVideo(inputPath, outputPath, videoPlan, (ratio, timeSec, duration) => {
					const pct = `${Math.round(ratio * 100)}%`;
					const time = duration
						? `${formatDuration(timeSec)} / ${formatDuration(duration)}`
						: formatDuration(timeSec);
					spinner.message(`${label}  ${c.cyan(progressBar(ratio))} ${c.bold(pct)} ${c.dim(time)}`);
				});
			}

			const after = (await fs.stat(outputPath)).size;
			if (mode === "images" && after >= before) {
				await fs.unlink(outputPath);
				skipped++;
				spinner.stop(`${c.yellow("•")} ${inputName} ${c.dim("— already smaller than the WebP version, kept original")}`);
				continue;
			}
			const saved = before > 0 ? Math.max(0, (1 - after / before) * 100) : 0;
			spinner.stop(
				`${c.green("✔")} ${inputName} ${c.dim("→")} ${c.white(outputName)}  ${c.dim(formatBytes(before))} ${c.dim("→")} ${c.cyan(formatBytes(after))} ${c.green(`-${saved.toFixed(0)}%`)}`,
			);
		} catch (error) {
			failed++;
			const message = error instanceof Error ? error.message : String(error);
			spinner.error(`${c.red("✖")} ${inputName} ${c.dim("—")} ${message}`);
		}
	}

	if (failed > 0) throw new Error(`${failed} file(s) failed`);
	p.log.success(`${c.bold(String(files.length - skipped))} file(s) written to ${c.underline(outputDir)}`);
}

function usage(message?: string): never {
	if (message) console.error(c.red(message));
	console.error(`${c.red("Usage:")} bun index.ts ${c.cyan("<file-or-folder-path>")} ${c.dim("[--quality 1-100]")}`);
	process.exit(1);
}

function readArguments(): { inputArgument: string; quality: number } {
	let parsed: { values: { quality?: string }; positionals: string[] };
	try {
		parsed = parseArgs({
			args: process.argv.slice(2),
			options: { quality: { type: "string", short: "q" } },
			allowPositionals: true,
		});
	} catch (error) {
		usage(error instanceof Error ? error.message : String(error));
	}
	const quality = Number(parsed.values.quality ?? 70);
	if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
		usage("--quality must be a whole number between 1 and 100");
	}
	if (!parsed.positionals[0]) usage();
	return { inputArgument: parsed.positionals[0], quality };
}

const { inputArgument, quality } = readArguments();

const inputPath = path.resolve(inputArgument);
let inputStat: Awaited<ReturnType<typeof fs.stat>>;
try {
	inputStat = await fs.stat(inputPath);
} catch {
	console.error(`${c.red("Path not found:")} ${inputPath}`);
	process.exit(1);
}

sharp.concurrency(Math.max(1, os.cpus().length));

p.intro(`${c.bgMagenta(c.black(" compress "))} ${c.dim("WebP · WebM")}`);

const gpu = await detectGpuPlan();
p.log.message(
	gpu.available
		? `${c.green("GPU")} ${gpu.label}`
		: `${c.yellow("GPU")} not available — ${gpu.note}`,
);

const { mode, halfSize, useGpu } = await askQuestions(gpu);
const modes: Exclude<Mode, "both">[] = mode === "both" ? ["images", "videos"] : [mode];
const singleFile = inputStat.isFile();
const availableModes = modes.filter((kind) =>
	kind === "images" ? IMAGE_EXTENSIONS.has(extensionOf(inputPath)) : VIDEO_EXTENSIONS.has(extensionOf(inputPath)),
);

if (singleFile) {
	if (availableModes.length === 0) {
		p.outro(c.red(`Unsupported ${mode === "both" ? "image or video" : mode} file: ${inputPath}`));
		process.exit(1);
	}
	const kind = availableModes[0];
	if (kind === "videos" && (!(await commandOk("ffmpeg", ["-version"])) || !(await commandOk("ffprobe", ["-version"])))) {
		p.outro(c.red("ffmpeg and ffprobe must be installed and on your PATH."));
		process.exit(1);
	}
	try {
		await compressFiles([inputPath], kind, path.dirname(inputPath), halfSize, true, gpu, useGpu, quality);
		p.outro(c.green("Done."));
	} catch {
		p.outro(c.red("Finished with errors."));
		process.exit(1);
	}
	process.exit(0);
}

if (!inputStat.isDirectory()) {
	p.outro(c.red(`Not a file or directory: ${inputPath}`));
	process.exit(1);
}

const entries = await fs.readdir(inputPath, { withFileTypes: true });
let hadError = false;
for (const kind of modes) {
	const files = entries
		.filter((entry) => entry.isFile() && (kind === "images" ? IMAGE_EXTENSIONS : VIDEO_EXTENSIONS).has(extensionOf(entry.name)))
		.map((entry) => path.join(inputPath, entry.name))
		.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
	if (files.length === 0) {
		p.log.warn(`No supported ${kind} found in ${inputPath}`);
		continue;
	}
	if (kind === "videos" && (!(await commandOk("ffmpeg", ["-version"])) || !(await commandOk("ffprobe", ["-version"])))) {
		p.outro(c.red("ffmpeg and ffprobe must be installed and on your PATH."));
		process.exit(1);
	}
	p.log.step(
		`Compressing ${c.bold(kind)} ${c.dim(`(${files.length})`)}${
			kind === "videos"
				? c.dim(" · WebM, original resolution")
				: ""
		}${
			kind === "videos" && useGpu && gpu.encode ? c.dim(` · ${gpu.label}`) : ""
		}`,
	);
	const outputName = mode === "both" ? "compressed-content" : `compressed-${kind}`;
	const outputDir = path.join(inputPath, outputName);
	await fs.mkdir(outputDir, { recursive: true });
	try {
		await compressFiles(files, kind, outputDir, halfSize, false, gpu, useGpu, quality);
	} catch {
		hadError = true;
	}
}

p.outro(hadError ? c.red("Finished with errors.") : c.green("All done."));
if (hadError) process.exitCode = 1;
