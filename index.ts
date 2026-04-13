import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import sharp from "sharp";

const [, , inputDir, outputBaseName] = process.argv;

if (!inputDir || !outputBaseName) {
	console.error(
		"Usage: bun index.ts <folder-path> <output-name-prefix>\n" +
			"Example: bun index.ts ./photos boca-magic\n" +
			"Creates folder/converted images/boca-magic-1.webp, … (each image is scaled to 50% size, then WebP)",
	);
	process.exit(1);
}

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

const resolvedDir = path.resolve(inputDir);

let shouldHalfSize = true;
if (process.stdin.isTTY && process.stdout.isTTY) {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	const answer = (
		await rl.question("Resize each image to 50% before converting to WebP? (Y/n): ")
	)
		.trim()
		.toLowerCase();
	rl.close();
	shouldHalfSize = answer === "" || answer === "y" || answer === "yes";
} else {
	console.log("ℹ️ Non-interactive mode detected. Using default: 50% resize enabled.");
}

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

const outDir = path.join(resolvedDir, "converted images");
await fs.mkdir(outDir, { recursive: true });

const entries = await fs.readdir(resolvedDir, { withFileTypes: true });
const imageFiles = entries
	.filter((e) => e.isFile())
	.map((e) => e.name)
	.filter((name) => IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase()))
	.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

if (imageFiles.length === 0) {
	console.error(`❌ No supported images in: ${resolvedDir}`);
	process.exit(1);
}

let failed = 0;
for (let i = 0; i < imageFiles.length; i++) {
	const file = imageFiles[i];
	const inputPath = path.join(resolvedDir, file);
	const outputPath = path.join(outDir, `${outputBaseName}-${i + 1}.webp`);
	try {
		const meta = await sharp(inputPath).metadata();
		const w = meta.width;
		const h = meta.height;
		if (w == null || h == null) {
			throw new Error("Could not read image dimensions");
		}

		let outputW = w;
		let outputH = h;
		let pipeline = sharp(inputPath);

		if (shouldHalfSize) {
			outputW = Math.max(1, Math.round(w / 2));
			outputH = Math.max(1, Math.round(h / 2));
			pipeline = pipeline.resize(outputW, outputH);
		}

		await pipeline.webp({ quality: 70 }).toFile(outputPath);

		const sizeText = shouldHalfSize
			? `${w}×${h} → ${outputW}×${outputH}`
			: `${w}×${h} (kept original size)`;
		console.log(`✨ ${file} → ${path.basename(outputPath)} (${sizeText})`);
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

console.log(`\n✅ ${imageFiles.length} file(s) → ${outDir}`);
