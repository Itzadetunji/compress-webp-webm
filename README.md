# compress-webp-webm

Compress images to WebP and videos to WebM (VP9 + Opus) from the command line.

## Setup

Requires [Bun](https://bun.sh). Videos and BMP images also need `ffmpeg` and `ffprobe` on your PATH.

```bash
bun install
```

## Usage

```bash
bun index.ts <file-or-folder-path> [--quality 1-100]
```

You'll be asked what to compress, whether to halve image resolution, and whether to use the GPU.
Without a terminal (in a script, for example), it compresses images and videos, halves image
resolution, and uses the GPU if there is one.

| Option | Default | Description |
| --- | --- | --- |
| `--quality`, `-q` | `70` | WebP quality, 1 to 100. Images only. |

## Output

- **A single file** is written next to the original as `compressed-<name>-<timestamp>`.
- **A folder** is written to `compressed-content`, `compressed-images` or `compressed-videos` inside it.
  Subfolders are not searched.

Originals are never changed. Animated GIFs stay animated, and an image is skipped if its WebP
version would not be smaller.

## Supported formats

- **Images:** JPG, PNG, GIF, WebP, TIFF, BMP, AVIF
- **Videos:** MP4, MOV, M4V, AVI, MKV, WebM, WMV, FLV, MPEG

## Tests

```bash
bun test
```
