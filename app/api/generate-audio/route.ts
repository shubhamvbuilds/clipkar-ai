import textToSpeech, { protos } from "@google-cloud/text-to-speech";
import { NextResponse } from "next/server";
import { uploadFile } from "@/config/storage";
import { fail, readJson } from "@/lib/http";
import type { Caption } from "@/types";

export const maxDuration = 60;

// Google Text-to-Speech accepts at most 5000 bytes of input (SSML tags included)
const MAX_BYTES = 5000;
const END_MARK = "end";

type SynthRequest = protos.google.cloud.texttospeech.v1beta1.ISynthesizeSpeechRequest;
const { TimepointType } = protos.google.cloud.texttospeech.v1beta1.SynthesizeSpeechRequest;

// v1beta1 is the API version that returns timepoints for <mark> tags
let client: InstanceType<typeof textToSpeech.v1beta1.TextToSpeechClient> | undefined;
const getClient = () =>
  (client ??= new textToSpeech.v1beta1.TextToSpeechClient({ apiKey: process.env.TTS_API_KEY }));

const escapeXml = (s: string) =>
  s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

/**
 * One <mark> before every word plus one after the last word. The response's
 * timepoints then give each word's exact start and end, so captions need no
 * separate transcription service.
 */
function toSsml(words: string[]) {
  const body = words.map((w, i) => `<mark name="${i}"/>${escapeXml(w)}`).join(" ");
  return `<speak>${body}<mark name="${END_MARK}"/></speak>`;
}

function toCaptions(
  words: string[],
  timepoints: protos.google.cloud.texttospeech.v1beta1.ITimepoint[]
): Caption[] | null {
  const times = new Map(timepoints.map((t) => [t.markName ?? "", (t.timeSeconds ?? 0) * 1000]));
  const end = times.get(END_MARK);
  if (end === undefined) return null;

  const captions: Caption[] = [];
  for (let i = 0; i < words.length; i++) {
    const start = times.get(String(i));
    if (start === undefined) return null;
    const next = times.get(String(i + 1)) ?? end;
    captions.push({ text: words[i], start: Math.round(start), end: Math.round(next), confidence: 1 });
  }
  return captions;
}

export async function POST(req: Request) {
  const body = await readJson<{ text?: unknown }>(req);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return fail(400, "`text` cannot be empty");
  if (!process.env.TTS_API_KEY) return fail(500, "TTS_API_KEY is not set");

  const words = text.split(/\s+/);
  const ssml = toSsml(words);
  if (Buffer.byteLength(ssml, "utf8") > MAX_BYTES) {
    return fail(400, "The script is too long for one voiceover. Try a shorter length.");
  }

  const request: SynthRequest = {
    input: { ssml },
    voice: { languageCode: "en-US", ssmlGender: "NEUTRAL" },
    audioConfig: { audioEncoding: "MP3" },
    enableTimePointing: [TimepointType.SSML_MARK],
  };

  try {
    const [response] = await getClient().synthesizeSpeech(request);
    if (!response.audioContent) return fail(502, "Text-to-Speech returned no audio");

    const captions = toCaptions(words, response.timepoints ?? []);
    if (!captions) return fail(502, "Text-to-Speech returned no word timings");

    const url = await uploadFile(Buffer.from(response.audioContent as Uint8Array), {
      extension: "mp3",
      contentType: "audio/mpeg",
    });
    return NextResponse.json({ result: url, captions });
  } catch (err) {
    return fail(502, "Voiceover generation failed", err);
  }
}
