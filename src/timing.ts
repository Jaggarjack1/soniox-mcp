/**
 * Word-level timing and subtitle export. Soniox stores sub-word tokens ("sp", "ro", "ž", "il,"), each stamped
 * with the 60 ms slot it was recognised in; this joins them into words and cuts words into subtitle cues.
 */
import type { SonioxToken } from "./soniox-client.js";

export interface Word {
  text: string; // with attached punctuation, e.g. "sprožil,"
  start_ms: number; // start of the first spoken piece
  end_ms: number; // end of the last spoken piece (punctuation does not stretch it)
  speaker: string | null;
  confidence: number; // lowest confidence among the word's pieces, 0-1
}

const CONTROL_TOKEN = /^<[a-z_]+>$/i; // e.g. <end>, <fin>
const SPOKEN = /[\p{L}\p{N}]/u;
// Scripts written without spaces: every token is its own unit.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

export function buildWords(tokens: SonioxToken[], opts: { startMs?: number; endMs?: number } = {}): Word[] {
  const words: Word[] = [];
  let cur: Word | null = null;
  let curSpoken = false;
  let prevEndedWithSpace = false;

  const push = (): void => {
    if (!cur) return;
    cur.text = cur.text.trim();
    if (!cur.text) return;
    const prev = words[words.length - 1];
    // A free-standing dash or similar carries no speech: keep it in the text of the word before it.
    if (!curSpoken && prev && prev.speaker === cur.speaker) prev.text += ` ${cur.text}`;
    else words.push(cur);
  };

  for (const tok of tokens) {
    if (!tok.text || CONTROL_TOKEN.test(tok.text.trim())) continue;
    const spoken = SPOKEN.test(tok.text);
    const startsNew =
      !cur || prevEndedWithSpace || /^\s/.test(tok.text) || (tok.speaker ?? null) !== cur.speaker || UNSPACED.test(tok.text);
    if (startsNew) {
      push();
      cur = { text: "", start_ms: tok.start_ms, end_ms: Math.max(tok.end_ms, tok.start_ms), speaker: tok.speaker ?? null, confidence: 1 };
      curSpoken = false;
    }
    const w = cur!;
    w.text += tok.text;
    if (spoken) {
      if (!curSpoken) w.start_ms = tok.start_ms;
      w.end_ms = Math.max(tok.end_ms, tok.start_ms, curSpoken ? w.end_ms : 0);
      curSpoken = true;
    }
    if (typeof tok.confidence === "number") w.confidence = Math.min(w.confidence, tok.confidence);
    prevEndedWithSpace = /\s$/.test(tok.text);
  }
  push();

  for (const w of words) w.confidence = Math.round(w.confidence * 100) / 100;
  const { startMs, endMs } = opts;
  if (startMs === undefined && endMs === undefined) return words;
  return words.filter((w) => (startMs === undefined || w.start_ms >= startMs) && (endMs === undefined || w.start_ms < endMs));
}

// ---------------------------------------------------------------- subtitles

export interface CueOptions {
  maxCharsPerLine: number;
  maxLines: number;
  maxCueMs: number;
  pauseMs: number; // a silence this long always starts a new cue
  minCueMs: number; // short cues are held this long, but never into the next cue
  endPaddingMs: number; // extra time on screen after the last word, but never into the next cue
}

export const DEFAULT_CUE_OPTIONS: CueOptions = {
  maxCharsPerLine: 42,
  maxLines: 2,
  maxCueMs: 6000,
  pauseMs: 600,
  minCueMs: 400,
  endPaddingMs: 0,
};

export interface Cue {
  start_ms: number;
  end_ms: number;
  speaker: string | null;
  lines: string[];
  words: Word[];
}

const SENTENCE_END = /[.!?…]["'”’»)\]]*$/;

function greedyWrap(texts: string[], width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const t of texts) {
    if (line && line.length + 1 + t.length > width) {
      lines.push(line);
      line = t;
    } else line = line ? `${line} ${t}` : t;
  }
  if (line) lines.push(line);
  return lines;
}

/** Wraps to as few lines as the width allows, then evens the lines out. */
export function wrapLines(texts: string[], maxChars: number): string[] {
  const lines = greedyWrap(texts, maxChars);
  if (lines.length < 2) return lines;
  let best = lines;
  for (let width = maxChars - 1; width >= Math.ceil(texts.join(" ").length / lines.length); width--) {
    const tighter = greedyWrap(texts, width);
    if (tighter.length > lines.length) break;
    best = tighter;
  }
  return best;
}

export function buildCues(words: Word[], options: Partial<CueOptions> = {}): Cue[] {
  const o = { ...DEFAULT_CUE_OPTIONS, ...options };
  const groups: Word[][] = [];
  let cur: Word[] = [];

  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev) {
      const gap = w.start_ms - prev.end_ms;
      const chars = cur.reduce((n, x) => n + x.text.length + 1, -1);
      const startsNew =
        w.speaker !== prev.speaker ||
        gap >= o.pauseMs ||
        w.end_ms - cur[0].start_ms > o.maxCueMs ||
        (SENTENCE_END.test(prev.text) && (chars >= 12 || gap >= 300)) ||
        greedyWrap([...cur.map((x) => x.text), w.text], o.maxCharsPerLine).length > o.maxLines;
      if (startsNew) {
        groups.push(cur);
        cur = [];
      }
    }
    cur.push(w);
  }
  if (cur.length) groups.push(cur);

  return groups.map((g, i) => {
    const start = g[0].start_ms;
    const lastEnd = Math.max(...g.map((w) => w.end_ms));
    let end = Math.max(lastEnd + o.endPaddingMs, start + o.minCueMs);
    const nextStart = groups[i + 1]?.[0].start_ms;
    if (nextStart !== undefined && nextStart < end) end = Math.max(nextStart, lastEnd);
    return { start_ms: start, end_ms: end, speaker: g[0].speaker, lines: wrapLines(g.map((w) => w.text), o.maxCharsPerLine), words: g };
  });
}

export function subtitleTime(ms: number, separator: "," | "."): string {
  const t = Math.max(0, Math.round(ms));
  const pad = (n: number, len = 2): string => String(n).padStart(len, "0");
  return `${pad(Math.floor(t / 3_600_000))}:${pad(Math.floor(t / 60_000) % 60)}:${pad(Math.floor(t / 1000) % 60)}${separator}${pad(t % 1000, 3)}`;
}

/** Renders cues as SubRip or WebVTT. `speakerName`, when given, labels the cues where the speaker changes. */
export function renderSubtitles(cues: Cue[], format: "srt" | "vtt", speakerName?: (id: string | null) => string): string {
  const sep = format === "srt" ? "," : ".";
  let lastSpeaker: string | null | undefined;
  const blocks = cues.map((c, i) => {
    const lines = [...c.lines];
    if (speakerName && c.speaker !== lastSpeaker) {
      const name = speakerName(c.speaker);
      lines[0] = format === "vtt" ? `<v ${name.replace(/[<>]/g, "")}>${lines[0]}` : `${name}: ${lines[0]}`;
    }
    lastSpeaker = c.speaker;
    const body = format === "vtt" ? lines.map((l) => l.replace(/&/g, "&amp;").replace(/<(?!v )/g, "&lt;")) : lines;
    return `${i + 1}\n${subtitleTime(c.start_ms, sep)} --> ${subtitleTime(c.end_ms, sep)}\n${body.join("\n")}`;
  });
  return (format === "vtt" ? "WEBVTT\n\n" : "") + blocks.join("\n\n") + (blocks.length ? "\n" : "");
}
