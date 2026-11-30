# Grade spike (phase 1 of the Edit mode)

Goal: prove that a bounded JSON "recipe" from an AI grader, rendered by a per-pixel pipeline, can fix badly lit sessions,
and that one hero grade can be carried across a session. No UI yet. Code: `scripts/grade-spike/`.

Renders and recipes go to `%LOCALAPPDATA%\ShotDrop-grade-spike` (override with `GRADE_SCRATCH`). That folder is outside
every repo and is never synced. The test sessions are private, so no images are committed here.

```powershell
node scripts/grade-spike/cli.ts prep <NEF...>            # 1024px before preview, stats, algorithmic auto grade
node scripts/grade-spike/cli.ts render <NEF> <recipe.json> [tag]   # before | after
node scripts/grade-spike/cli.ts match <hero NEF> <recipe.json> <NEF...>  # before | naive copy | matched
```

## RAW decoding: Nikon High Efficiency NEFs

Both test sessions (2026-11-27, 2026-11-28) come from a **Nikon Z50 II shooting "High Efficiency\*" NEF** (Nikon's
TicoRAW/JPEG XS-based compression). The bundled LibRaw 0.22.3 `dcraw_emu` reports `data corrupted` and outputs noise;
released LibRaw refuses HE/HE\*.

**Chosen route: a small Rust helper, `native/shotdrop-raw`.** It depends on `rawmakase-raw` from
[RAWmakase](https://github.com/pch/rawmakase) (MIT, pure Rust, pinned to commit `6fe5edc`). Its HE/HE\* codec is
reported bit-exact against Adobe DNG Converter on 28 raw.pixls.us samples, Z50II included. The helper unpacks the sensor
data and writes a **plain uncompressed CFA DNG** (active area, per-CFA black, white level, as-shot neutral, Adobe's
D65 ColorMatrix, orientation). The `dcraw_emu` we already ship then develops that DNG (AHD demosaic, camera WB, sRGB
primaries). LibRaw stays the demosaic and colour engine; the helper only replaces the one codec LibRaw lacks.

```powershell
npm run build-raw-helper     # cargo build --release, copies shotdrop-raw.exe + licence into resources/bin/win-x64
```

```
shotdrop-raw info <file>            # JSON: make, model, variant, WB multipliers, matrix source, CFA
shotdrop-raw dng  <file> <out.dng>  # exit 0 ok, 2 usage, 3 unsupported/corrupt, 4 I/O
dcraw_emu -4 -o 1 -w [-h] -Z - <out.dng>   # 16-bit linear PPM on stdout
```

Validation on this PC:
- **All 437 NEFs in both sessions convert, with 0 failures**, at about 0.21 s each including the 42 MB DNG write. Then
  `dcraw_emu` develops a full-size DNG in about 0.5 s.
- DSC_3469 develops with the same framing, orientation and as-shot colour as the camera's embedded JPEG, but has much
  more highlight headroom (linear 99th percentile 0.29 vs. 0.59 in the JPEG).
- The colour matrix source for the Z50 II is `adobe-dng` (RAWmakase's table). LibRaw itself has none for this body.

Packaging: `shotdrop-raw.exe` is 3.7 MB and is built with the `x86_64-pc-windows-gnu` toolchain. It's statically
linked, so it needs no extra DLLs. `dist:portable` now runs `build-raw-helper`, so building a release needs Rust
installed. Licence texts: `LICENSE-rawmakase.txt` (MIT) ships next to it. **To do before release:** add the Rust
dependencies' notices (rayon, jxl-oxide, serde, toml, miniz_oxide: MIT/Apache-2.0), e.g. with `cargo about`.

Gotchas found along the way:
- `dcraw_emu -i` and `-Z <file>` do not behave like dcraw. They decode anyway and write `<name>.NEF.ppm` **next to
  the photo**. Always use `-Z -` (stdout), as `media.ts` already does.
- `sharp` converts a 16-bit TIFF to 8-bit sRGB on read, even with `raw({ depth: 'ushort' })`. The linear data has to
  be read as PPM (`dcraw_emu` without `-T`) and downscaled in linear light ourselves.
- A linear decode has no camera tone curve, so the pipeline has a source-dependent **base**: `BASE_RAW` = +1 EV
  baseline plus a gentle default film curve, applied under the recipe (like Lightroom's defaults). The camera JPEG
  needs none. The same recipe then looks right on either source.

The spike still supports the embedded JPEG (`SOURCE=jpeg`) for files neither decoder can read.

## Pipeline (CPU reference, `pipeline.ts`)

The pipeline is per-pixel only, so it ports 1:1 to a WebGL2 fragment shader. This file becomes the golden reference
the shader is tested against.

linear in → WB gains (temp/tint) → exposure → soft highlight shoulder → sRGB encode → tone (blacks/whites,
shadows/highlights, contrast) → monotone curve LUT → 8 HSL bands → vibrance (skin-protected) / saturation → 3-way colour
grade → clamp.

It renders 1600×1067 in about 0.4 s in plain JS (the GPU will be real time). Loading, including embedded-JPEG
extraction (cached), takes about 0.8 s.

## Recipe (`recipe.ts`)

The recipe uses Lightroom-shaped ranges so `crs:` XMP export can follow: `exposure` ±4 EV; `temp`, `tint`, `contrast`,
`highlights`, `shadows`, `whites`, `blacks`, `vibrance`, `saturation` ±100; `hsl.{red..magenta}.{h,s,l}`;
`grade.{shadows,midtones,highlights}.{hue,sat}` + `balance`; optional `curve` points; `reason`. `sanitize()` clamps
untrusted model output and drops unknown keys.

Tuning learned: the first WB scale (±100 ≈ 1.9× R/B) was far too weak for coloured-LED light (the 11-28 grey-world mean
is about 6× more blue than red). It's now ±100 ≈ 3.5× R/B. The grade wheels needed about 2.5× more strength before
they read as "warm".

## Results

- **2026-11-28 (blue/violet LEDs), hero DSC_3469**: the camera's Auto1 WB leaves skin lavender and everything else
  blue. The algorithmic auto (grey-world + warm bias) gets about halfway, still mauve, because it hits the WB limit.
  The graded recipe (max warm, tint −40, blue/purple/teal desaturated, magenta swung toward red, warm amber split grade,
  shadows +30, highlights −25, contrast −10) gives neutral-warm sheets and walls and natural skin. That fixes the
  headline problem.
- **Match look (4 more frames from the same session)**: copying the look and normalising exposure + WB per photo is
  consistent across the set. Normalised exposure ranged −0.11 to +0.38 EV against the hero's +0.6. In this session
  the light barely changes, so the naive copy is also acceptable. The normalisation mostly helps the brighter frames.
  Skin-referenced matching fell back to grey-world: the skin detector finds nothing under a strong blue cast, so it
  should run on the hero-WB'd image instead.
- **2026-11-27 (mostly neutral room light)**: auto is already reasonable there (small exposure lift, slight green
  removal).

Same recipe on the RAW source (DSC_3469): cleaner than the JPEG grade. Walls go white rather than grey-blue, skin is
less pink, and there's no posterisation in the strong WB shift, because the blue channel isn't clipped as it is in
the camera JPEG.

## What carries into phase 2

- Use `shotdrop-raw` in `media.ts`'s Develop path too: today "Develop RAW" shows noise for HE NEFs. Use the
  helper when `info` reports `NefHighEfficiency`, or when `dcraw_emu` fails.
- Port `compile()` to GLSL (uniforms plus two LUT textures: tone+curve, and later a 3D LUT for the grade).
- AI grader: send a 1024px preview, `stats()` output (percentiles, grey-world mean, cast hint, clipping) and EXIF.
  Ask for a recipe in this schema, `sanitize()` it, and show `reason` in the UI. Providers: Anthropic API and Nous
  (OpenRouter-compatible). Previews only leave the machine after the user confirms the provider.
- Mixed lighting (magenta LED on skin vs. blue fill) is beyond a global grade. That's the case for the phase-4 subject
  mask (MediaPipe selfie/person segmenter) with a separate skin WB.

## Where edits go (Edit mode)

- **Export** renders full size and saves to `<session>/Edited/<name>_edit.jpg` (or `.tif`) inside the library. The file
  is tracked as a file of its shot (kind `edit`, like an XMP sidecar), so it syncs to the same place on every
  destination (`<dest>/<session>/Edited/…`). Only RAW-only destinations skip it. Ingest ignores `Edited` folders, so
  an edit never becomes a new frame. Re-exporting replaces the file and re-sends it. Moving a shot to another session
  takes its edit along. Edited shots get an "edited" badge in the grid and filmstrip.
- **Save as…** writes one copy wherever you choose and isn't tracked or synced. In the desktop app it opens the
  native Save dialog. In a browser it downloads the file; on a phone it opens the share sheet where supported.
- **Phones**: Edit opens from the loupe's action bar. Editing, Auto, AI grade, Export and Save as all work from a
  remote browser, under the same LAN/PIN rules as culling. Only saving AI keys stays on the ShotDrop computer.
