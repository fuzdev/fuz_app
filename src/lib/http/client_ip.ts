/**
 * Reads the client IP off the Hono context. It is split from `http/proxy.ts`, which
 * sets the IP, so a module that only reads it doesn't import `hono/utils/ipaddr`.
 *
 * @module
 */

import type { Context } from 'hono';

/** Client IP resolved by the trusted-proxy middleware, or `'unknown'` if unset. */
export const get_client_ip = (c: Context): string => c.get('client_ip') || 'unknown';
