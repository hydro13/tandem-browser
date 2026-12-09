import type { Request, Response, NextFunction } from 'express';

/**
 * Restores the Express 4 contract that `req.body` is always an object.
 *
 * Express 5 (body-parser 2) leaves `req.body` undefined when a request has no
 * body or a non-JSON content type. Route handlers destructure `req.body`
 * directly, so without this they throw and answer 500 instead of their own
 * 400 validation error. Mount it right after `express.json()`.
 */
export function defaultBody(req: Request, _res: Response, next: NextFunction): void {
  if (req.body === undefined) {
    req.body = {};
  }
  next();
}
