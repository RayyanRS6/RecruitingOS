import { honoHandler } from "../../lib/hono";

/** Our LinkedIn job list, which LinkedIn reads (docs/PRODUCT.md, D5), built by Hono (apps/api/src/pages/linkedin-jobs.ts). */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Seconds a request may run on Vercel; kept in step with the other mounted routes. */
export const maxDuration = 60;

export const GET = honoHandler;
export const POST = honoHandler;
export const PUT = honoHandler;
export const PATCH = honoHandler;
export const DELETE = honoHandler;
export const OPTIONS = honoHandler;
export const HEAD = honoHandler;
