import { FastifyReply, FastifyRequest } from "fastify";

/**
 * Shared error handler for errors that reach Fastify itself, such as the
 * rate-limit plugin rejecting a request (429), invalid JSON bodies (400),
 * bodies that are too large (413), or validation errors marked with a 4xx
 * statusCode (see failValidation in lib/utils.ts).
 *
 * The previous version imported modules that are not part of this repo, so
 * every error that reached it crashed the handler and became HTTP 500.
 * This version keeps the error's own 4xx status, and never leaks internal
 * error details for 5xx responses.
 */

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  409: "Conflict",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  422: "Invalid Input",
  429: "Too Many Requests",
};

export async function errorHandler(
  error: any,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const raw = Number(error?.statusCode ?? error?.status);
  const statusCode =
    Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500;

  if (statusCode >= 500) {
    request.log?.error?.(
      { err: error, url: request.url, method: request.method },
      "request failed",
    );
    reply.status(statusCode).send({
      statusCode,
      error: "Internal Server Error",
      message: "Something went wrong. Please try again.",
    });
    return;
  }

  // Client errors: keep the message the plugin or validator set (for
  // example the rate-limit message with its retry time).
  const body: Record<string, unknown> = {
    statusCode,
    error: STATUS_TEXT[statusCode] || error?.error || "Bad Request",
    message:
      typeof error?.message === "string" && error.message
        ? error.message
        : STATUS_TEXT[statusCode] || "Bad Request",
  };
  if (error?.retryAfter !== undefined) body.retryAfter = error.retryAfter;
  reply.status(statusCode).send(body);
}
