import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { createReadStream, statSync } from 'node:fs'
import type { Core } from '../core'
import type { Provider } from '../core/ai-grade'

/** Edit mode. Everything here is local-only: it decodes RAWs, calls paid AI APIs with the photo, or writes files. */
export function registerGrade(app: FastifyInstance, core: Core, local: { preHandler: preHandlerHookHandler }): void {
  const id = (req: FastifyRequest): number => Number((req.params as { id: string }).id)
  const fail = (reply: FastifyReply, e: unknown) => reply.code(500).send({ error: (e as Error).message })
  const exists = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (core.lib.get(id(req))) return true
    void reply.code(404).send({ error: 'Not found' })
    return false
  }

  app.get('/api/grade/edited', local, async () => core.grade.edited())

  app.get('/api/shots/:id/grade', local, async (req, reply) => (exists(req, reply) ? core.grade.get(id(req)) : reply))

  app.put('/api/shots/:id/grade', { ...local, schema: { body: { type: 'object', required: ['recipe'], properties: { recipe: { type: 'object' } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    return core.grade.set(id(req), (req.body as { recipe: unknown }).recipe, { by: 'user' })
  })

  /** The linear working image (binary, see GradeService.working). Cached after the first decode. */
  app.get('/api/shots/:id/grade/working', local, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      const path = await core.grade.working(id(req))
      reply.header('content-type', 'application/octet-stream').header('content-length', statSync(path).size).header('cache-control', 'no-store')
      return reply.send(createReadStream(path))
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.get('/api/shots/:id/grade/stats', local, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.analyse(id(req))
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.post('/api/shots/:id/grade/auto', local, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.auto(id(req))
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.post('/api/shots/:id/grade/ai', { ...local, schema: { body: { type: 'object', properties: { model: { type: 'string' }, look: { type: 'string', maxLength: 600 } } } } }, async (req, reply) => {
    if (!exists(req, reply)) return reply
    try {
      return await core.grade.aiGrade(id(req), (req.body ?? {}) as { model?: string; look?: string })
    } catch (e) {
      return fail(reply, e)
    }
  })

  app.post(
    '/api/shots/:id/grade/export',
    {
      ...local,
      schema: {
        body: {
          type: 'object',
          properties: { format: { enum: ['jpeg', 'tiff'] }, quality: { type: 'integer', minimum: 1, maximum: 100 }, dir: { type: 'string' } }
        }
      }
    },
    async (req, reply) => {
      if (!exists(req, reply)) return reply
      const b = (req.body ?? {}) as { format?: 'jpeg' | 'tiff'; quality?: number; dir?: string }
      try {
        return { path: await core.grade.export(id(req), { format: b.format ?? 'jpeg', quality: b.quality ?? 90, dir: b.dir }) }
      } catch (e) {
        return fail(reply, e)
      }
    }
  )

  app.get('/api/grade/ai', local, async () => core.grade.ai.state())

  app.put('/api/grade/ai', { ...local, schema: { body: { type: 'object', required: ['provider', 'key'], properties: { provider: { enum: ['anthropic', 'nous'] }, key: { type: 'string', maxLength: 400 } } } } }, async (req) => {
    const b = req.body as { provider: Provider; key: string }
    core.grade.ai.setKey(b.provider, b.key)
    return core.grade.ai.state()
  })
}
