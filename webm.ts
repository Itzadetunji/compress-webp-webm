import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const [, , inputDir, outputBaseName] = process.argv;

if (!inputDir || !outputBaseName) {
	console.error(
		"Usage: bun webm.ts <folder-path> <output-name-prefix>\n" +
			"Example: bun webm.ts ./clips boca-magic\n" +
			"Creates folder/converted videos/boca-magic-1.webm, boca-magic-2.webm, …\n" +
			"Requires ffmpeg (and ffprobe) on your PATH.",
	);
	process.exit(1);
}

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

const resolvedDir = path.resolve(inputDir);

let isDir = false;
try {
	const stat = await fs.stat(resolvedDir);
	isDir = stat.isDirectory();
} catch {
	console.error(`❌ Folder not found: ${resolvedDir}`);
	process.exit(1);
}

if (!isDir) {
	console.error(`❌ Not a directory: ${resolvedDir}`);
	process.exit(1);
}

async function commandOk(cmd: string, checkArgs: string[]): Promise<boolean> {
	const proc = Bun.spawn([cmd, ...checkArgs], {
		stdout: "ignore",
		stderr: "ignore",
	});
	return (await proc.exited) === 0;
}

if (!(await commandOk("ffmpeg", ["-version"])) || !(await commandOk("ffprobe", ["-version"]))) {
	console.error(
		"❌ ffmpeg and ffprobe must be installed and on your PATH.\n" +
			"   macOS: brew install ffmpeg",
	);
	process.exit(1);
}

async function hasAudioStream(inputPath: string): Promise<boolean> {
	const proc = Bun.spawn(
		[
			"ffprobe",
			"-v",
			"error",
			"-select_streams",
			"a:0",
			"-show_entries",
			"stream=index",
			"-of",
			"csv=p=0",
			inputPath,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const out = await new Response(proc.stdout).text();
	const code = await proc.exited;
	if (code !== 0) return false;
	return out.trim().length > 0;
}

async function runFfmpegToWebm(
	inputPath: string,
	outputPath: string,
	withAudio: boolean,
): Promise<void> {
	const args: string[] = [
		"-hide_banner",
		"-loglevel",
		"warning",
		"-stats",
		"-i",
		inputPath,
		"-map",
		"0:v:0",
		"-c:v",
		"libvpx-vp9",
		"-crf",
		"32",
		"-b:v",
		"0",
		"-row-mt",
		"1",
		"-y",
		outputPath,
	];

	if (withAudio) {
		args.splice(
			args.length - 2,
			0,
			"-map",
			"0:a:0",
			"-c:a",
			"libopus",
			"-b:a",
			"128k",
		);
	}

	const proc = Bun.spawn(["ffmpeg", ...args], {
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await proc.exited;
	if (code !== 0) {
		throw new Error(`ffmpeg exited with code ${code}`);
	}
}

const outDir = path.join(resolvedDir, "converted videos");
await fs.mkdir(outDir, { recursive: true });

const entries = await fs.readdir(resolvedDir, { withFileTypes: true });
const videoFiles = entries
	.filter((e) => e.isFile())
	.map((e) => e.name)
	.filter((name) => VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()))
	.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

if (videoFiles.length === 0) {
	console.error(`❌ No supported videos in: ${resolvedDir}`);
	process.exit(1);
}

let failed = 0;
for (let i = 0; i < videoFiles.length; i++) {
	const file = videoFiles[i];
	const inputPath = path.join(resolvedDir, file);
	const outputPath = path.join(outDir, `${outputBaseName}-${i + 1}.webm`);
	try {
		const withAudio = await hasAudioStream(inputPath);
		await runFfmpegToWebm(inputPath, outputPath, withAudio);
		console.log(`✨ ${file} → ${path.basename(outputPath)}`);
	} catch (error) {
		failed++;
		const message = error instanceof Error ? error.message : String(error);
		console.error(`🚨 Failed: ${file} — ${message}`);
	}
}

if (failed > 0) {
	console.error(`\nDone with ${failed} error(s). Output: ${outDir}`);
	process.exit(1);
}

console.log(`\n✅ ${videoFiles.length} file(s) → ${outDir}`);
