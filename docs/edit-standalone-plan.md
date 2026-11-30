# Plan: Edit as a standalone app (later)

Goal: the editor on its own, pointed at any local or remote folder, without ShotDrop's ingest, culling or sync.

## Why it's mostly there already

| Part | Where it lives now | Standalone needs |
|---|---|---|
| Recipe + CPU pipeline (export) | `src/shared/grade.ts`, `src/shared/looks.ts` | nothing: no ShotDrop imports |
| GPU preview | `src/renderer/src/grade/gl.ts` | nothing |
| Editor UI | `components/Edit.tsx`, `components/edit/*` | a thin "photo" adapter instead of `Shot` and `api` |
| RAW decode | `media.ts` (`decodeRawLinear`), `native/shotdrop-raw`, LibRaw | copy as-is |
| AI | `core/ai-grade.ts` | as-is |
| Storage | `grades` + `grade_presets` tables in ShotDrop's SQLite | its own small SQLite, or XMP-style sidecars next to the photos |

## Shape

- `packages/grade` (shared pipeline, looks, shader) used by both apps, so ShotDrop and the standalone editor never drift.
- Standalone app: Electron + the same renderer components. A "library" is just a folder: list RAW/JPEG files, thumbnails from
  embedded previews (exiftool), recipes keyed by file path + size + mtime.
- Remote folders: reuse ShotDrop's rclone layer (`core/remote.ts`, Browse) to list and fetch originals into a local cache,
  edit there, and export back to the remote `Edited/` folder. Originals stay untouched.
- Recipes travel with the photo: optional Lightroom-compatible XMP (`crs:` fields) for the parts that map
  (exposure, temp/tint, tone, HSL, grade, vignette, sharpen, clarity), plus ShotDrop's full recipe in a private XMP namespace.

## Steps

1. Extract `grade.ts`, `looks.ts`, `gl.ts` and the edit components into a workspace package; ShotDrop imports it.
2. Define a `PhotoSource` interface (list, thumbnail, working image, full linear decode, read/write recipe, export target)
   and implement it for ShotDrop's library; the editor talks only to it.
3. New app: `FolderSource` (local) and `RemoteSource` (rclone), its own settings for AI keys and export options.
4. Sidecar format (XMP) so edits move with the files between ShotDrop, the standalone editor and Lightroom.
