/**
 * Smoke test for soniox_get_word_timings and soniox_export_subtitles (read-only apart from files in a temp folder).
 * Usage: npm run build && node --env-file=.env --import tsx scripts/test-timings.ts [transcript-id]
 * Without an id it uses the newest transcript.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSonioxServer } from "../src/mcp-server.js";
import { SonioxClient, tokenStoreFromEnv } from "../src/soniox-client.js";

type Result = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (r: Result) => (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
interface WordOut { text: string; start_ms: number; end_ms: number; speaker: string | null }

function check(ok: unknown, label: string): void {
  if (!ok) throw new Error(`FAILED: ${label}`);
  console.log(`ok   ${label}`);
}

async function connect(soniox: SonioxClient, allowSave: boolean): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createSonioxServer(soniox, { allowSave }).connect(a);
  const client = new Client({ name: "timings-smoke-test", version: "0.0.0" });
  await client.connect(b);
  return client;
}

const stamp = (s: string): number => {
  const [h, m, rest] = s.split(":");
  return (Number(h) * 3600 + Number(m) * 60) * 1000 + Math.round(Number(rest.replace(",", ".")) * 1000);
};

function parseCues(file: string): { start: number; end: number; lines: string[] }[] {
  return file
    .replace(/^WEBVTT\n\n/, "")
    .trim()
    .split("\n\n")
    .map((block) => {
      const [, times, ...lines] = block.split("\n");
      const [from, to] = times.split(" --> ");
      return { start: stamp(from), end: stamp(to), lines };
    });
}

async function main(): Promise<void> {
  const soniox = new SonioxClient(await tokenStoreFromEnv());
  const id = process.argv[2] ?? (await soniox.listTranscripts({ limit: 1 })).transcriptions[0].id;
  const local = await connect(soniox, true);
  const remote = await connect(soniox, false);

  const names = (await remote.listTools()).tools.map((t) => t.name);
  check(names.includes("soniox_get_word_timings") && names.includes("soniox_export_subtitles"), `tools registered (${names.length} tools)`);

  // ---- word timings
  const r = await local.callTool({ name: "soniox_get_word_timings", arguments: { id, limit: 5000 } });
  check(!r.isError, "word timings returned");
  type WordPage = { name: string; total_words: number; has_more: boolean; next_offset: number | null; words: WordOut[]; speakers: Record<string, string> };
  const sc = r.structuredContent as WordPage;
  const words = [...sc.words];
  for (let next = sc.next_offset; next !== null; ) {
    const more = (await local.callTool({ name: "soniox_get_word_timings", arguments: { id, limit: 5000, offset: next } })).structuredContent as WordPage;
    words.push(...more.words);
    next = more.next_offset;
  }
  console.log(`     "${sc.name}": ${sc.total_words} words, speakers ${JSON.stringify(sc.speakers)}`);
  console.log(`     first words: ${words.slice(0, 8).map((w) => `${w.text}[${w.start_ms}-${w.end_ms}]`).join(" ")}`);
  check(words.length > 0 && words.length === sc.total_words, "paging returns every word once");
  check(words.every((w) => Number.isInteger(w.start_ms) && w.end_ms >= w.start_ms), "every word has start_ms <= end_ms");
  check(words.every((w, i) => i === 0 || w.start_ms >= words[i - 1].start_ms), "words are in time order");
  check(words.every((w) => w.text === w.text.trim() && w.text.length > 0 && /[\p{L}\p{N}]/u.test(w.text)), "every word has spoken text, no stray spaces");

  /** Reads every page of a tool whose structuredContent is { text, next_offset }. */
  const allPages = async (name: string, args: Record<string, unknown>): Promise<{ text: string; last: Result }> => {
    let text = "";
    for (let offset: number | null = 0, last: Result; ; ) {
      last = await local.callTool({ name, arguments: { ...args, offset, max_chars: 120000 } });
      if (last.isError) throw new Error(textOf(last));
      const page = last.structuredContent as { text: string; next_offset: number | null };
      text += (text ? "\n\n" : "") + page.text;
      offset = page.next_offset;
      if (offset === null) return { text, last };
    }
  };
  const squash = (s: string) => s.replace(/\s+/g, "");
  const transcriptText = (await allPages("soniox_get_transcript", { id, include_timestamps: false })).text.replace(/^[^:\n]+: /gm, "");
  check(squash(words.map((w) => w.text).join(" ")) === squash(transcriptText), "words join back into the transcript text");

  const page = await local.callTool({ name: "soniox_get_word_timings", arguments: { id, offset: 3, limit: 4, response_format: "compact", include_confidence: true } });
  const pc = page.structuredContent as { rows: string; next_offset: number | null; count: number };
  const firstRow = pc.rows.split("\n")[0].split("\t");
  check(pc.count === 4 && pc.next_offset === 7 && Number(firstRow[0]) === words[3].start_ms && firstRow[3] === words[3].text && firstRow.length === 5, "compact page matches (offset, limit, confidence column)");

  const mid = words[Math.floor(words.length / 2)].start_ms;
  const win = await local.callTool({ name: "soniox_get_word_timings", arguments: { id, start_ms: mid, limit: 5000 } });
  const ww = (win.structuredContent as { words: WordOut[] }).words;
  check(ww.length > 0 && ww[0].start_ms === mid && ww.every((w) => w.start_ms >= mid), "start_ms window keeps whole words");

  // ---- subtitles
  for (const [format, maxChars, maxLines] of [["srt", 42, 2], ["vtt", 18, 2], ["srt", 16, 1]] as const) {
    const all = await allPages("soniox_export_subtitles", { id, format, max_chars_per_line: maxChars, max_lines: maxLines });
    const ss = { text: all.text, cue_count: (all.last.structuredContent as { cue_count: number }).cue_count };
    const cues = parseCues(ss.text);
    const label = `${format} ${maxChars}x${maxLines}`;
    check(cues.length === ss.cue_count, `${label}: ${cues.length} cues parse`);
    check(format === "srt" ? /^1\n\d\d:\d\d:\d\d,\d{3} --> /.test(ss.text) : ss.text.startsWith("WEBVTT\n\n1\n"), `${label}: file header and time format`);
    check(cues.every((c) => c.end > c.start), `${label}: every cue has a duration`);
    check(cues.every((c, i) => i === 0 || c.start >= cues[i - 1].end), `${label}: cues do not overlap`);
    check(cues.every((c) => c.lines.length <= maxLines), `${label}: at most ${maxLines} line(s) per cue`);
    const longest = Math.max(...words.map((w) => w.text.length));
    check(cues.every((c) => c.lines.every((l) => l.length <= Math.max(maxChars, longest))), `${label}: lines fit ${maxChars} characters`);
    const starts = new Set(words.map((w) => w.start_ms));
    const ends = new Set(words.map((w) => w.end_ms));
    check(cues.every((c) => starts.has(c.start)), `${label}: every cue starts on a word`);
    const onWordEnd = cues.filter((c) => ends.has(c.end)).length;
    console.log(`     ${onWordEnd}/${cues.length} cues end exactly on a word end (the rest are held to min_cue_ms)`);
    check(squash(cues.flatMap((c) => c.lines).join(" ")) === squash(transcriptText), `${label}: cue text equals the transcript text`);
    if (format === "srt" && maxChars === 42) console.log(ss.text.split("\n\n").slice(0, 3).join("\n\n").replace(/^/gm, "     | "));
  }
  const labelled = await local.callTool({ name: "soniox_export_subtitles", arguments: { id, format: "vtt", speaker_labels: true, max_chars: 2000 } });
  check((labelled.structuredContent as { text: string }).text.includes("<v "), "vtt speaker labels");
  const paged = await local.callTool({ name: "soniox_export_subtitles", arguments: { id, max_chars: 1000 } });
  const pg = paged.structuredContent as { has_more: boolean; next_offset: number | null; text: string };
  check(!pg.has_more || (pg.next_offset !== null && /\d --> \d/.test(pg.text.split("\n\n").at(-1) ?? "")), "paging cuts on a cue boundary");

  // ---- save_to (local only)
  const dir = await mkdtemp(join(tmpdir(), "soniox-timings-"));
  try {
    const srt = join(dir, "clip.srt");
    const saved = await local.callTool({ name: "soniox_export_subtitles", arguments: { id, save_to: srt } });
    check(!saved.isError && parseCues(await readFile(srt, "utf8")).length > 0, "subtitles saved to a file");
    check((await local.callTool({ name: "soniox_export_subtitles", arguments: { id, save_to: srt } })).isError, "existing file is not replaced without overwrite");
    check(!(await local.callTool({ name: "soniox_export_subtitles", arguments: { id, save_to: srt, overwrite: true } })).isError, "overwrite=true replaces it");
    check((await local.callTool({ name: "soniox_export_subtitles", arguments: { id, save_to: join(dir, "clip.txt") } })).isError, "wrong file type refused");
    check((await local.callTool({ name: "soniox_get_word_timings", arguments: { id, save_to: "words.json" } })).isError, "relative path refused");
    const json = join(dir, "words.json");
    const sw = await local.callTool({ name: "soniox_get_word_timings", arguments: { id, save_to: json } });
    const file = JSON.parse(await readFile(json, "utf8")) as { words: WordOut[] };
    check(!sw.isError && file.words.length === words.length && !textOf(sw).includes(words[0].text + "\t"), "word timings saved as JSON, summary only in the reply");
    const tsv = join(dir, "words.tsv");
    await local.callTool({ name: "soniox_get_word_timings", arguments: { id, save_to: tsv } });
    check((await readFile(tsv, "utf8")).trim().split("\n").length === words.length, "word timings saved as tab-separated rows");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const refused = await remote.callTool({ name: "soniox_export_subtitles", arguments: { id, save_to: join(tmpdir(), "x.srt") } }).catch((e: Error) => ({ isError: true, content: [{ text: e.message }] }));
  check(refused.isError, "remote server does not accept save_to");

  await local.close();
  await remote.close();
  console.log("\nAll checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
