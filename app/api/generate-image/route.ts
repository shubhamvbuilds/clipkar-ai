import { NextResponse } from "next/server";
import { uploadFile } from "@/config/storage";
import { fail, readJson } from "@/lib/http";

export const maxDuration = 60;

// Cloudflare Workers AI: 10,000 free neurons/day, then requests fail (no surprise bill).
// https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/
const MODEL = "@cf/black-forest-labs/flux-1-schnell";
const STEPS = 4; // 1–8; 4 is the model's default and the cheapest good result

export async function POST(req: Request) {
  const body = await readJson<{ prompt?: unknown }>(req);
  const prompt = body?.prompt;
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 2048) {
    return fail(400, "`prompt` must be a non-empty string under 2048 characters");
  }

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) {
    return fail(500, "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set");
  }

  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, steps: STEPS }),
      }
    );

    const data = (await res.json().catch(() => null)) as {
      result?: { image?: string };
      image?: string;
      errors?: { message?: string }[];
    } | null;

    if (!res.ok) {
      const message = data?.errors?.[0]?.message ?? `HTTP ${res.status}`;
      // 429 / quota errors mean today's free allowance is used up
      const status = res.status === 429 ? 429 : 502;
      return fail(
        status,
        status === 429 ? "Today's free image limit is used up. Try again tomorrow." : "Image generation failed",
        message
      );
    }

    const base64 = data?.result?.image ?? data?.image;
    if (!base64) return fail(502, "Cloudflare returned no image", data);

    const url = await uploadFile(Buffer.from(base64, "base64"), {
      extension: "jpg",
      contentType: "image/jpeg",
    });
    return NextResponse.json({ result: url });
  } catch (err) {
    return fail(502, "Image generation failed", err);
  }
}
