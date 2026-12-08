/**
 * GraphQL Yoga setup — admin complex reads only (Hono migration, Phase 2).
 *
 * This file owns ONLY the Yoga server: schema + error masking + the
 * request handler. The route mount lives in `../routes/graphql.ts`
 * (`registerGraphQLRoutes`), per the routes/ convention — this file
 * never touches the Hono app.
 *
 * Queries only in v1; mutations stay REST. Resolvers call the SAME
 * service helpers and store reads as the REST handlers in `../app.ts`.
 */
import { GraphQLError, Kind, parse, visit } from "graphql";
import { createErrorEnvelope } from "../../../../packages/contracts/src/index.ts";
import { createSchema, createYoga } from "graphql-yoga";
import { typeDefs } from "./schema.ts";
import { resolvers, type GraphQLContext } from "./resolvers.ts";

/** Shared schema (built once; a Yoga server is created per request so its
 *  context can close over that request's Hono vars). */
export const graphqlSchema = createSchema({ typeDefs, resolvers });

/**
 * Error masking with an extensions-based pass-through.
 *
 * Yoga's default masker hides every error whose class identity is not
 * yoga's own `GraphQLError` — and under vitest (and any bundler that
 * duplicates the `graphql` package) the `GraphQLError` the resolvers
 * throw is a DIFFERENT module instance, so `instanceof` is false and
 * even intentional errors (NOT_FOUND / FORBIDDEN / VALIDATION_ERROR)
 * were masked to "Unexpected error." (proven by probe 2026-11-25).
 * The contract is therefore the extensions, not the class: an error
 * carrying a known `code` + numeric `statusCode` passes through
 * untouched; anything else is masked to the generic message with no
 * internals leaked.
 */
function maskGraphQLError(error: unknown, message: string): GraphQLError {
  const extensions = (error as { extensions?: Record<string, unknown> } | null)?.extensions;
  if (
    extensions &&
    typeof extensions.code === "string" &&
    extensions.code !== "INTERNAL_SERVER_ERROR" &&
    typeof extensions.statusCode === "number"
  ) {
    return error as GraphQLError;
  }
  return new GraphQLError(message, {
    extensions: { code: "INTERNAL_SERVER_ERROR" },
  });
}

/** One Yoga server for one request (context closes over the Hono vars). */
export function createGraphQLYogaServer(context: GraphQLContext) {
  return createYoga({
    schema: graphqlSchema,
    graphqlEndpoint: "/api/v1/graphql",
    // The admin SPA does not need GraphiQL; CORS is the Hono app's job.
    graphiql: false,
    cors: false,
    maskedErrors: { maskError: maskGraphQLError },
    context: (): GraphQLContext => context,
  });
}

/**
 * Execute one GraphQL request and return the HTTP response.
 * Preserves REST-like status codes for auth/validation failures:
 * resolvers throw with extensions.statusCode; yoga answers 200 by
 * default, so the first error's status is lifted onto the response.
 * A successful query (or a partial-data response) keeps 200.
 */
export const GRAPHQL_MAX_BODY_BYTES = 128 * 1024;
export const GRAPHQL_MAX_ALIASES = 10;
export const GRAPHQL_MAX_FIELDS = 200;
export const GRAPHQL_MAX_DEPTH = 12;

function envelopeError(status: number, code: "PAYLOAD_TOO_LARGE" | "VALIDATION_ERROR", message: string, requestId: string): Response {
  return new Response(JSON.stringify(createErrorEnvelope(code, message, requestId)), {
    status, headers: { "Content-Type": "application/json" },
  });
}

export async function handleGraphQLRequest(
  request: Request,
  context: GraphQLContext,
): Promise<Response> {
  // M2: body cap + alias/complexity limits BEFORE execution. A
  // dashboard query is a few KB; 128 KB / 10 aliases / 200 fields /
  // depth 12 is generous headroom, not a functional limit.
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > GRAPHQL_MAX_BODY_BYTES) {
    return envelopeError(413, "PAYLOAD_TOO_LARGE", "GraphQL request body exceeds limit.", context.requestId);
  }
  const requestBodyText = await request.clone().text().catch(() => "");
  if (new TextEncoder().encode(requestBodyText).byteLength > GRAPHQL_MAX_BODY_BYTES) {
    return envelopeError(413, "PAYLOAD_TOO_LARGE", "GraphQL request body exceeds limit.", context.requestId);
  }
  try {
    const payload: unknown = JSON.parse(requestBodyText);
    if (Array.isArray(payload)) {
      return envelopeError(400, "VALIDATION_ERROR", "Batched GraphQL requests are not supported.", context.requestId);
    }
    const query = (payload as { query?: unknown } | null)?.query;
    if (typeof query === "string") {
      const doc = parse(query);
      let aliases = 0; let fields = 0; let maxDepth = 0; let depth = 0;
      visit(doc, {
        [Kind.FIELD]: {
          enter(node) {
            fields += 1;
            if (node.alias) aliases += 1;
            depth += 1;
            maxDepth = Math.max(maxDepth, depth);
          },
          leave() { depth -= 1; },
        },
      });
      if (aliases > GRAPHQL_MAX_ALIASES || fields > GRAPHQL_MAX_FIELDS || maxDepth > GRAPHQL_MAX_DEPTH) {
        return envelopeError(400, "VALIDATION_ERROR",
          `GraphQL query exceeds complexity limits (aliases ${aliases}/${GRAPHQL_MAX_ALIASES}, fields ${fields}/${GRAPHQL_MAX_FIELDS}, depth ${maxDepth}/${GRAPHQL_MAX_DEPTH}).`,
          context.requestId);
      }
    }
  } catch {
    // Malformed JSON / unparseable query: Yoga answers its standard
    // GraphQL error; the caps above already bounded the work.
  }
  const yoga = createGraphQLYogaServer(context);
  const yogaResponse = await yoga.fetch(request);
  const bodyText = await yogaResponse.text();
  let status = yogaResponse.status;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    const errors = (
      parsed as { errors?: Array<{ extensions?: { statusCode?: unknown } }> }
    ).errors;
    if (Array.isArray(errors)) {
      for (const error of errors) {
        const code = error?.extensions?.statusCode;
        if (typeof code === "number") {
          status = code;
          break;
        }
      }
    }
  } catch {
    // Non-JSON body (should not happen for queries) — keep yoga's status.
  }
  return new Response(bodyText, { status, headers: yogaResponse.headers });
}
