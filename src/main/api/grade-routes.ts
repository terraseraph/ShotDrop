import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { createReadStream, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type { Core } from '../core'
import type { Provider } from '../core/ai-grade'

/** Edit mode. Like culling, editing works from remote browsers too (phones; LAN or PIN'd tunnel, as the server's
 *  auth hook decides). Saving AI keys and Save as (writes to any path) stay on this computer. */
export function registerGrade(app: FastifyInstance, core: Core, local: { preHandler: preHandlerHookHandler }): void {
  const id = (req: FastifyRequest): number => Number((req.params as { id: string }).id)
  const fail = (reply: FastifyReply, e: unknown) => reply.code(500).send({ error: (e as Error).message })
  const exists = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (core.lib.get(id(req))) return true
    void reply.code(404).send({ error: 'Not found' })
    return false
  }

  app.get('/api/grade/edited', async () => core.grade.edited())

  app.get('/api/shots/:id/grade', async (req, reply) => (exists(req, reply) ? core.grade.get(id(req)) : reply))

  app.put('/api/shots/:id/grade', { schema: { body: { type: 'object', required: ['recipe'], properties: { recipe: { type: 'object' } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    return core.grade.set(id(req), (req.body as { recipe: unknown }).recipe, { by: 'user' })
  })

  /** The linear working image (binary, see GradeService.working). Cached after the first decode. */
  app.get('/api/shots/:id/grade/working', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      const path = await core.grade.working(id(req))
      reply.header('content-type', 'application/octet-stream').header('content-length', statSync(path).size).header('cache-control', 'no-store')
      return reply.send(createReadStream(path))
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.get('/api/shots/:id/grade/stats', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.analyse(id(req))
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.post('/api/shots/:id/grade/auto', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.auto(id(req))
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.post('/api/shots/:id/grade/ai', { schema: { body: { type: 'object', properties: { model: { type: 'string' }, look: { type: 'string', maxLength: 600 } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.aiGrade(id(req), (req.body ?? {}) as { model?: string; look?: string })
    } catch (e) {
      return fail(reply, e)
    }
  })

  /** AI looks: a few named styles for this photo (not saved; the gallery shows them). */
  app.post('/api/shots/:id/grade/ai-looks', { schema: { body: { type: 'object', properties: { model: { type: 'string' } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.aiLooks(id(req), (req.body ?? {}) as { model?: string; theme?: string })
    } catch (e) {
      return fail(reply, e)
    }
  })

  // ---- versions: several complete edits per photo (e.g. "Pop art", "Boudoir")
  app.get('/api/grade/version-counts', async () => core.grade.versionCounts())
  app.get('/api/shots/:id/versions', async (req, reply) => {
    if (!exists(req, reply)) return reply
    return core.grade.versions(id(req))
  })
  app.post('/api/shots/:id/versions', { schema: { body: { type: 'object', properties: { name: { type: 'string', maxLength: 60 }, from: { enum: ['current', 'blank'] } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    const b = (req.body ?? {}) as { name?: string; from?: 'current' | 'blank' }
    return core.grade.addVersion(id(req), b.name ?? 'Version', b.from ?? 'current')
  })
  app.post('/api/shots/:id/versions/:vid/switch', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return core.grade.switchVersion(id(req), Number((req.params as { vid: string }).vid))
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message })
    }
  })
  app.put('/api/shots/:id/versions/:vid', { schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 60 } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return core.grade.renameVersion(id(req), Number((req.params as { vid: string }).vid), (req.body as { name: string }).name)
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message })
    }
  })
  app.delete('/api/shots/:id/versions/:vid', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return core.grade.deleteVersion(id(req), Number((req.params as { vid: string }).vid))
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message })
    }
  })
  app.post('/api/shots/:id/versions/export', { schema: { body: { type: 'object', properties: { format: { enum: ['jpeg', 'tiff'] }, quality: { type: 'number', minimum: 1, maximum: 100 } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    const b = (req.body ?? {}) as { format?: 'jpeg' | 'tiff'; quality?: number }
    return core.grade.exportVersions(id(req), { format: b.format ?? 'jpeg', quality: b.quality ?? 90 })
  })

  // ---- video: the frame shown, key frames for the AI, export through a LUT
  app.get('/api/shots/:id/video', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.video(id(req))
    } catch (e) {
      return fail(reply, e)
    }
  })
  app.put('/api/shots/:id/video', { schema: { body: { type: 'object', properties: { t: { type: 'number', minimum: 0 }, keys: { type: 'array', items: { type: 'number', minimum: 0 }, maxItems: 12 } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.setVideo(id(req), (req.body ?? {}) as { t?: number; keys?: number[] })
    } catch (e) {
      return fail(reply, e)
    }
  })
  app.post('/api/shots/:id/video/keys/auto', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.autoKeys(id(req))
    } catch (e) {
      return fail(reply, e)
    }
  })
  app.post('/api/shots/:id/video/export', async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return core.grade.exportVideo(id(req))
    } catch (e) {
      return fail(reply, e)
    }
  })
  /** A .cube LUT of a recipe's colour, as a download. */
  app.post('/api/grade/cube', { schema: { body: { type: 'object', required: ['recipe'], properties: { recipe: { type: 'object' }, name: { type: 'string', maxLength: 80 } } } } }, async (req, reply) => {
    const b = req.body as { recipe: unknown; name?: string }
    const name = (b.name || 'ShotDrop look').replace(/[^\w .-]/g, '').trim() || 'ShotDrop look'
    reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="${name}.cube"`)
    return core.grade.cube(b.recipe, name)
  })
  /** The same, written to a path picked in the desktop Save dialog (this computer only). */
  app.post('/api/grade/cube/save', { ...local, schema: { body: { type: 'object', required: ['recipe', 'file'], properties: { recipe: { type: 'object' }, name: { type: 'string', maxLength: 80 }, file: { type: 'string', minLength: 3 } } } } }, async (req, reply) => {
    const b = req.body as { recipe: unknown; name?: string; file: string }
    if (!isAbsolute(b.file) || !/\.cube$/i.test(b.file)) return reply.code(400).send({ error: 'file must be an absolute .cube path' })
    writeFileSync(b.file, core.grade.cube(b.recipe, b.name || 'ShotDrop look'))
    return { path: b.file }
  })

  /** AI suggestions: a few edit requests suited to this photo (chips in the AI bar; not saved). */
  app.post('/api/shots/:id/grade/ai-suggest', { schema: { body: { type: 'object', properties: { model: { type: 'string' } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.aiSuggest(id(req), (req.body ?? {}) as { model?: string })
    } catch (e) {
      return fail(reply, e)
    }
  })

  /** AI retouch: vignette, radial adjustments, spot heals placed by coordinates. */
  app.post('/api/shots/:id/grade/ai-retouch', { schema: { body: { type: 'object', properties: { model: { type: 'string' }, note: { type: 'string', maxLength: 3000 }, look: { type: 'string', maxLength: 600 }, passes: { type: 'integer', minimum: 1, maximum: 3 } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.aiRetouch(id(req), (req.body ?? {}) as { model?: string; note?: string; look?: string; passes?: number })
    } catch (e) {
      return fail(reply, e)
    }
  })

  /** AI edit: grade + retouch in one go. */
  app.post('/api/shots/:id/grade/ai-edit', { schema: { body: { type: 'object', properties: { model: { type: 'string' }, note: { type: 'string', maxLength: 3000 }, look: { type: 'string', maxLength: 600 }, passes: { type: 'integer', minimum: 1, maximum: 3 }, pins: { type: 'array', maxItems: 9, items: { type: 'object', required: ['x', 'y'], properties: { x: { type: 'number', minimum: 0, maximum: 1 }, y: { type: 'number', minimum: 0, maximum: 1 }, note: { type: 'string', maxLength: 300 } } } } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.aiEdit(id(req), (req.body ?? {}) as { model?: string; note?: string; look?: string; passes?: number; pins?: { x: number; y: number; note: string }[] })
    } catch (e) {
      return fail(reply, e)
    }
  })

  /** AI conversation turn: change the current edit as asked. */
  app.post('/api/shots/:id/grade/ai-refine', { schema: { body: { type: 'object', required: ['note'], properties: { model: { type: 'string' }, note: { type: 'string', minLength: 1, maxLength: 3000 }, look: { type: 'string', maxLength: 600 }, history: { type: 'array', items: { type: 'string', maxLength: 3000 }, maxItems: 12 }, pins: { type: 'array', maxItems: 9, items: { type: 'object', required: ['x', 'y'], properties: { x: { type: 'number', minimum: 0, maximum: 1 }, y: { type: 'number', minimum: 0, maximum: 1 }, note: { type: 'string', maxLength: 300 } } } } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.aiRefine(id(req), req.body as { model?: string; note: string; look?: string; history?: string[]; pins?: { x: number; y: number; note: string }[] })
    } catch (e) {
      return fail(reply, e)
    }
  })

  // ---- bulk: apply an edit to many photos, export many ----
  const ids = { type: 'array', items: { type: 'integer' }, maxItems: 2000 }
  app.post('/api/grade/apply', { schema: { body: { type: 'object', required: ['from', 'ids'], properties: { from: { type: 'integer' }, ids, mode: { enum: ['match', 'look'] } } } } }, async (req, reply) => {
    const b = req.body as { from: number; ids: number[]; mode?: 'match' | 'look' }
    if (!core.lib.get(b.from)) return reply.code(404).send({ error: 'Not found' })
    return core.grade.applyTo(b.from, b.ids, b.mode ?? 'match')
  })
  app.post('/api/grade/export-batch', { schema: { body: { type: 'object', required: ['ids'], properties: { ids, format: { enum: ['jpeg', 'tiff'] }, quality: { type: 'integer', minimum: 1, maximum: 100 } } } } }, async (req) => {
    const b = req.body as { ids: number[]; format?: 'jpeg' | 'tiff'; quality?: number }
    return core.grade.exportMany(b.ids, { format: b.format ?? 'jpeg', quality: b.quality ?? 90 })
  })
  app.get('/api/grade/jobs/:jid', async (req, reply) => core.grade.job(Number((req.params as { jid: string }).jid)) ?? reply.code(404).send({ error: 'No such job' }))
  app.post('/api/grade/jobs/:jid/cancel', async (req) => {
    core.grade.cancelJob(Number((req.params as { jid: string }).jid))
    return { ok: true }
  })

  // ---- the user's own looks ----
  app.get('/api/grade/presets', async () => core.grade.presets())
  app.post('/api/grade/presets', { schema: { body: { type: 'object', required: ['name', 'recipe'], properties: { name: { type: 'string', maxLength: 60 }, recipe: { type: 'object' }, full: { type: 'boolean' }, local: { type: 'boolean' } } } } }, async (req) => {
    const b = req.body as { name: string; recipe: unknown; full?: boolean; local?: boolean }
    return core.grade.addPreset(b.name, b.recipe, !!b.full, !!b.local)
  })
  app.delete('/api/grade/presets/:pid', async (req) => {
    core.grade.deletePreset(Number((req.params as { pid: string }).pid))
    return { ok: true }
  })

  // ---- the user's own AI suggestions ----
  app.get('/api/grade/chips', async () => core.grade.chips())
  app.post('/api/grade/chips', { schema: { body: { type: 'object', required: ['label'], properties: { label: { type: 'string', maxLength: 60 }, ask: { type: 'string', maxLength: 600 } } } } }, async (req, reply) => {
    const b = req.body as { label: string; ask?: string }
    try {
      return core.grade.addChip(b.label, b.ask ?? '')
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message })
    }
  })
  app.delete('/api/grade/chips/:cid', async (req) => {
    core.grade.deleteChip(Number((req.params as { cid: string }).cid))
    return { ok: true }
  })

  const exportBody = {
    type: 'object',
    properties: { format: { enum: ['jpeg', 'tiff'] }, quality: { type: 'integer', minimum: 1, maximum: 100 } }
  }
  const opts = (b: { format?: 'jpeg' | 'tiff'; quality?: number } | undefined) => ({ format: b?.format ?? 'jpeg', quality: b?.quality ?? 90 })

  /** Export into <session>/Edited (tracked, synced). */
  app.post('/api/shots/:id/grade/export', { schema: { body: exportBody } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return { path: await core.grade.saveEdit(id(req), opts(req.body as never)) }
    } catch (e) {
      return fail(reply, e)
    }
  })

  /** Save as: the desktop app's own Save dialog picked `file`. Only on this computer (it writes anywhere). */
  app.post(
    '/api/shots/:id/grade/save-as',
    { ...local, schema: { body: { ...exportBody, required: ['file'], properties: { ...exportBody.properties, file: { type: 'string', minLength: 3 } } } } },
    async (req, reply) => {
      if (!exists(req, reply)) return reply
      const b = req.body as { file: string; format?: 'jpeg' | 'tiff'; quality?: number }
      if (!isAbsolute(b.file)) return reply.code(400).send({ error: 'file must be an absolute path' })
      try {
        return { path: await core.grade.saveAs(id(req), opts(b), b.file) }
      } catch (e) {
        return fail(reply, e)
      }
    }
  )

  /** Download the edit (browsers and phones: their own save / share sheet picks where it goes). */
  app.get('/api/shots/:id/grade/download', async (req, reply) => {
    if (!exists(req, reply)) return reply
    const q = req.query as { format?: string; quality?: string }
    const format = q.format === 'tiff' ? 'tiff' : 'jpeg'
    const quality = Math.min(100, Math.max(1, Number(q.quality) || 90))
    try {
      const { path, name } = await core.grade.renderTemp(id(req), { format, quality })
      const done = (): void => rmSync(dirname(path), { recursive: true, force: true })
      reply.raw.on('close', done)
      reply
        .header('content-type', format === 'tiff' ? 'image/tiff' : 'image/jpeg')
        .header('content-length', statSync(path).size)
        .header('content-disposition', `attachment; filename="${name}"`)
        .header('cache-control', 'no-store')
      return reply.send(createReadStream(path))
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.get('/api/grade/ai', async () => core.grade.ai.state())

  app.put('/api/grade/ai', { ...local, schema: { body: { type: 'object', required: ['provider', 'key'], properties: { provider: { enum: ['anthropic', 'nous'] }, key: { type: 'string', maxLength: 400 } } } } }, async (req) => {
    const b = req.body as { provider: Provider; key: string }
    core.grade.ai.setKey(b.provider, b.key)
    return core.grade.ai.state()
  })
}
