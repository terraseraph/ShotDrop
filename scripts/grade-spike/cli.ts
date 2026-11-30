// Grade spike CLI. Node 24 runs this directly (type stripping): node scripts/grade-spike/cli.ts <cmd> ...
//   prep   <files...>                    before preview (1024px) + stats + auto recipe per photo
//   render <file> <recipe.json> [tag]    before | after side by side
//   match  <hero> <recipe.json> <files...>  apply hero look to others, write recipes + a before/after grid
//   grid   <out.jpg> <cols> <jpgs...>
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_JPEG, BASE_RAW, render as renderBase } from './pipeline.ts'
import type { Recipe } from './recipe.ts'
let BASE = BASE_JPEG
const render = (lin: Float32Array, rc: Recipe) => renderBase(lin, rc, BASE)
import { sanitize } from './recipe.ts'
import { SCRATCH, autoRecipe, endExif, grid, load, matchRecipe, saveJpeg, stats } from './io.ts'

const [cmd, ...args] = process.argv.slice(2)
const P = (...p: string[]) => join(SCRATCH, ...p)

async function main() {
  if (cmd === 'prep') {
    for (const f of args) {
      const t0 = Date.now()
      const img = await load(f); BASE = img.source === 'raw' ? BASE_RAW : BASE_JPEG
      const s = stats(img)
      await saveJpeg(render(img.lin, {}), img.w, img.h, P('prev', img.name + '.jpg'), 1024)
      const auto = autoRecipe(s); auto.exposure = +Math.max(-4, Math.min(4, (auto.exposure ?? 0) - BASE.ev)).toFixed(2)
      await saveJpeg(render(img.lin, auto), img.w, img.h, P('out', img.name + '-auto.jpg'), 1024)
      writeFileSync(P('recipes', img.name + '.stats.json'), JSON.stringify({ exif: img.exif, stats: s, auto }, null, 1))
      console.log(img.name, `${Date.now() - t0}ms`, JSON.stringify(img.exif), JSON.stringify(s.lumPct), s.castHint, 'skin', s.skinFrac, 'auto', JSON.stringify(auto))
    }
  } else if (cmd === 'render') {
    const [f, rp, tag = 'ai'] = args
    const img = await load(f); BASE = img.source === 'raw' ? BASE_RAW : BASE_JPEG
    const rc = sanitize(JSON.parse(readFileSync(rp, 'utf8')))
    const t0 = Date.now()
    const out = render(img.lin, rc)
    const ms = Date.now() - t0
    const after = P('out', `${img.name}-${tag}.jpg`)
    await saveJpeg(out, img.w, img.h, after, 1024)
    await grid([P('prev', img.name + '.jpg'), after], P('out', `${img.name}-${tag}-compare.jpg`), 2, 800)
    console.log(img.name, `render ${img.w}x${img.h} in ${ms}ms ->`, P('out', `${img.name}-${tag}-compare.jpg`))
  } else if (cmd === 'match') {
    const [hero, rp, ...rest] = args
    const hImg = await load(hero), hS = stats(hImg); BASE = hImg.source === 'raw' ? BASE_RAW : BASE_JPEG
    const hRc = sanitize(JSON.parse(readFileSync(rp, 'utf8')))
    const cells: string[] = []
    for (const f of rest) {
      const img = await load(f), s = stats(img)
      const naive = { ...hRc }
      const matched = matchRecipe(hRc, hS, s)
      writeFileSync(P('recipes', img.name + '.matched.json'), JSON.stringify(matched, null, 1))
      const before = P('out', img.name + '-before.jpg'), nv = P('out', img.name + '-naive.jpg'), mt = P('out', img.name + '-matched.jpg')
      await saveJpeg(render(img.lin, {}), img.w, img.h, before, 800)
      await saveJpeg(render(img.lin, naive), img.w, img.h, nv, 800)
      await saveJpeg(render(img.lin, matched), img.w, img.h, mt, 800)
      cells.push(before, nv, mt)
      console.log(img.name, 'matched', JSON.stringify({ exposure: matched.exposure, temp: matched.temp, tint: matched.tint }), matched.reason)
    }
    const out = P('out', `match-${hImg.name}.jpg`)
    await grid(cells, out, 3, 420)
    console.log('grid (before | naive copy | matched) ->', out)
  } else if (cmd === 'grid') {
    const [out, cols, ...jpgs] = args
    await grid(jpgs, out, Number(cols), 520)
  } else {
    console.log('usage: prep | render | match | grid')
  }
  await endExif()
}
main().catch(async (e) => { console.error(e); await endExif(); process.exit(1) })
