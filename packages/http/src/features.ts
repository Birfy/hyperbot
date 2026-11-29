import type { FastifyInstance, FastifyReply } from "fastify";

import type { OptionalFeature } from "@hyperbot/persistence/features";

export function featureUnavailable(reply: FastifyReply, feature: OptionalFeature) {
  return reply.code(503).send({ error: "capability_unavailable", feature });
}

export function registerUnavailable(app: FastifyInstance, feature: OptionalFeature, ...prefixes: string[]): void {
  const unavailable = async (_request: unknown, reply: FastifyReply) => featureUnavailable(reply, feature);
  for (const prefix of prefixes) {
    app.all(prefix, unavailable);
    app.all(`${prefix}/*`, unavailable);
  }
}
