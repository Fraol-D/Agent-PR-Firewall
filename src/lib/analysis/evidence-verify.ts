/**
 * Deterministic evidence verification for findings against persisted diff excerpts.
 * Pure, synchronous, read-time computation — never mutates findings, risk, or decisions.
 */

import type {
  ChangedFileEvidence,
  StructuredFinding,
} from "@/lib/analysis/types";

export type EvidenceVerificationStatus =
  | "verified"
  | "partial"
  | "unverified"
  | "unavailable";

export interface EvidenceVerification {
  status: EvidenceVerificationStatus;
  file: string | null;
  lines: string | null;
  snippet: string | null;
  matchedTokens: string[];
  missingTokens: string[];
  reason: string;
}

const MAX_TOKENS = 12;
const MAX_SNIPPET_LINES = 6;
const MAX_SNIPPET_CHARS = 400;

const HUNK_HEADER_RE = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/;
const BACKTICK_SPAN_RE = /`([^`\r\n]+)`/g;
const DOUBLE_QUOTED_RE = /"([^"\r\n]+)"/g;
const SINGLE_QUOTED_RE = /(?<![\w])'([^'\r\n]+)'(?![\w])/g;
const IDENTIFIER_WORD_RE =
  /[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\(?/g;
const IDENTIFIER_SIGNAL_RE = /[_.(]|[a-z][A-Z]/;

function normalizePath(raw: string): string {
  return raw.trim().replace(/^(?:\.\/|\/)+/, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isChangeLine(line: string): boolean {
  if (line.startsWith("+") && !line.startsWith("+++")) return true;
  if (line.startsWith("-") && !line.startsWith("---")) return true;
  return false;
}

function isHunkHeader(line: string): boolean {
  return HUNK_HEADER_RE.test(line);
}

function buildIgnoredPathSet(
  affectedFiles: string[],
  candidates: ChangedFileEvidence[],
): { exact: Set<string>; fullPaths: string[] } {
  const exact = new Set<string>();
  const fullPathSet = new Set<string>();

  const addPath = (raw: string | null | undefined) => {
    if (typeof raw !== "string") return;
    const norm = normalizePath(raw);
    if (!norm) return;
    exact.add(norm);
    fullPathSet.add(norm);
    const base = norm.split("/").pop();
    if (base && base.includes(".")) {
      exact.add(base);
    }
  };

  for (const p of affectedFiles) addPath(p);
  for (const c of candidates) {
    addPath(c.path);
    addPath(c.previousPath);
  }

  // Sort longest first so masking replaces full paths before shorter substrings.
  const fullPaths = Array.from(fullPathSet).sort((a, b) => b.length - a.length);
  return { exact, fullPaths };
}

function isIgnoredFilePathToken(token: string, exactPaths: Set<string>): boolean {
  const cleaned = normalizePath(token).replace(
    /(?::\d+(?:[-–—]\d+)?|#L\d+(?:-L?\d+)?)$/i,
    "",
  );
  return exactPaths.has(cleaned);
}

function maskCitedPaths(text: string, fullPaths: string[]): string {
  let masked = text;
  for (const path of fullPaths) {
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_/-])(?:\\./|/)*${escapeRegExp(path)}(?::\\d+(?:[-–—]\\d+)?|#L\\d+(?:-L?\\d+)?)?(?![A-Za-z0-9_/-])`,
      "g",
    );
    masked = masked.replace(pattern, " ");
  }
  return masked;
}

function extractEvidenceTokens(
  evidence: string,
  ignored: { exact: Set<string>; fullPaths: string[] },
): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();

  const pushToken = (raw: string) => {
    if (tokens.length >= MAX_TOKENS) return;
    const token = raw.trim();
    if (token.length < 2) return;
    if (isIgnoredFilePathToken(token, ignored.exact)) return;
    if (seen.has(token)) return;
    seen.add(token);
    tokens.push(token);
  };

  // 1. Backtick-quoted spans (highest signal), then mask so subparts aren't duplicated
  let remainder = evidence.replace(BACKTICK_SPAN_RE, (_full, inner: string) => {
    pushToken(inner);
    return " ";
  });

  // Mask cited file paths before extracting quoted strings / identifiers
  remainder = maskCitedPaths(remainder, ignored.fullPaths);

  // 2. Quoted strings (double-quoted, then single-quoted avoiding English apostrophes)
  remainder = remainder.replace(DOUBLE_QUOTED_RE, (_full, inner: string) => {
    pushToken(inner);
    return " ";
  });
  remainder = remainder.replace(SINGLE_QUOTED_RE, (_full, inner: string) => {
    pushToken(inner);
    return " ";
  });

  // 3. Identifier-like words of length >= 4 containing '_', '.', '(', or camelCase transition
  for (const match of remainder.matchAll(IDENTIFIER_WORD_RE)) {
    if (tokens.length >= MAX_TOKENS) break;
    const word = match[0];
    if (word.length < 4) continue;
    if (!IDENTIFIER_SIGNAL_RE.test(word)) continue;
    pushToken(word);
  }

  return tokens;
}

function findAnchorLine(diffLines: string[], token: string): number {
  let contextIdx = -1;
  let headerIdx = -1;

  for (let i = 0; i < diffLines.length; i++) {
    const line = diffLines[i];
    if (!line.includes(token)) continue;
    if (isChangeLine(line)) {
      return i;
    }
    if (isHunkHeader(line)) {
      if (headerIdx === -1) headerIdx = i;
    } else if (contextIdx === -1) {
      contextIdx = i;
    }
  }

  if (contextIdx !== -1) return contextIdx;
  if (headerIdx !== -1) return headerIdx;
  return 0;
}

function computeSnippetLineRange(
  diffLines: string[],
  hunkHeaderIdx: number,
  winStart: number,
  winEnd: number,
): string | null {
  if (hunkHeaderIdx < 0 || hunkHeaderIdx >= diffLines.length) {
    return null;
  }
  const match = diffLines[hunkHeaderIdx].match(HUNK_HEADER_RE);
  if (!match) return null;

  const newStart = Number(match[1]);
  const newCount = match[2] !== undefined ? Number(match[2]) : 1;
  if (!Number.isFinite(newStart) || newStart <= 0) return null;
  if (!Number.isFinite(newCount) || newCount <= 0) return null;

  // If the snippet is just the hunk header itself
  if (winStart === hunkHeaderIdx && winEnd === hunkHeaderIdx) {
    return newCount > 1 ? `${newStart}-${newStart + newCount - 1}` : String(newStart);
  }

  let currentNew = newStart;
  let firstNew: number | null = null;
  let lastNew: number | null = null;

  for (let i = hunkHeaderIdx + 1; i <= winEnd && i < diffLines.length; i++) {
    const line = diffLines[i];
    if (isHunkHeader(line)) break;
    if (line.startsWith("\\")) continue;
    if (line.startsWith("-") && !line.startsWith("---")) continue;

    if (i >= winStart) {
      if (firstNew === null) firstNew = currentNew;
      lastNew = currentNew;
    }
    currentNew += 1;
  }

  if (firstNew === null || lastNew === null) {
    return null;
  }
  return firstNew === lastNew ? String(firstNew) : `${firstNew}-${lastNew}`;
}

function capSingleLine(line: string, token: string): string {
  if (line.length <= MAX_SNIPPET_CHARS) return line;

  const tokenIdx = line.indexOf(token);
  if (tokenIdx >= 0 && token.length <= MAX_SNIPPET_CHARS - 2) {
    const half = Math.floor((MAX_SNIPPET_CHARS - token.length) / 2);
    let start = Math.max(0, tokenIdx - half);
    let end = start + MAX_SNIPPET_CHARS;
    if (end > line.length) {
      end = line.length;
      start = Math.max(0, end - MAX_SNIPPET_CHARS);
    }
    const prefix = start > 0 ? "…" : "";
    const suffix = end < line.length ? "…" : "";
    const budget = MAX_SNIPPET_CHARS - prefix.length - suffix.length;
    let sliceStart =
      end === line.length ? Math.max(0, line.length - budget) : start;
    sliceStart = Math.min(sliceStart, tokenIdx);
    const sliceEnd = Math.min(line.length, sliceStart + budget);
    return `${prefix}${line.slice(sliceStart, sliceEnd)}${suffix}`;
  }

  return `${line.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
}

function extractSnippetAndLines(
  patchExcerpt: string,
  firstToken: string,
): { snippet: string; lines: string | null } {
  const diffLines = patchExcerpt.split(/\r?\n/);
  while (diffLines.length > 1 && diffLines[diffLines.length - 1] === "") {
    diffLines.pop();
  }

  const anchorIdx = findAnchorLine(diffLines, firstToken);

  // Locate nearest preceding hunk header (or anchor itself if it is a hunk header)
  let hunkHeaderIdx = -1;
  for (let i = anchorIdx; i >= 0; i--) {
    if (isHunkHeader(diffLines[i])) {
      hunkHeaderIdx = i;
      break;
    }
  }

  let winStart: number;
  let winEnd: number;

  if (isHunkHeader(diffLines[anchorIdx])) {
    winStart = anchorIdx;
    winEnd = anchorIdx;
  } else {
    const hunkStart = hunkHeaderIdx >= 0 ? hunkHeaderIdx + 1 : 0;
    let hunkEnd = diffLines.length - 1;
    for (let i = anchorIdx + 1; i < diffLines.length; i++) {
      if (isHunkHeader(diffLines[i])) {
        hunkEnd = i - 1;
        break;
      }
    }

    const hunkLen = hunkEnd - hunkStart + 1;
    if (hunkLen <= MAX_SNIPPET_LINES) {
      winStart = hunkStart;
      winEnd = hunkEnd;
    } else {
      winStart = Math.max(hunkStart, anchorIdx - 2);
      winEnd = winStart + MAX_SNIPPET_LINES - 1;
      if (winEnd > hunkEnd) {
        winEnd = hunkEnd;
        winStart = Math.max(hunkStart, winEnd - MAX_SNIPPET_LINES + 1);
      }
    }
  }

  // Shrink window if joined text exceeds MAX_SNIPPET_CHARS, always preserving anchorIdx
  let selected = diffLines.slice(winStart, winEnd + 1);
  let joined = selected.join("\n");

  while (joined.length > MAX_SNIPPET_CHARS && winEnd > winStart) {
    const distStart = anchorIdx - winStart;
    const distEnd = winEnd - anchorIdx;
    if (distEnd >= distStart && winEnd > anchorIdx) {
      winEnd -= 1;
    } else if (winStart < anchorIdx) {
      winStart += 1;
    } else {
      winEnd -= 1;
    }
    selected = diffLines.slice(winStart, winEnd + 1);
    joined = selected.join("\n");
  }

  const snippet =
    joined.length > MAX_SNIPPET_CHARS
      ? capSingleLine(diffLines[anchorIdx], firstToken)
      : joined;

  const lines = computeSnippetLineRange(diffLines, hunkHeaderIdx, winStart, winEnd);
  return { snippet, lines };
}

function unavailableReason(file: ChangedFileEvidence): string {
  if (file.isBinary) {
    return "diff excerpt unavailable (binary file)";
  }
  if (typeof file.excludeReason === "string" && file.excludeReason.trim()) {
    return `diff excerpt unavailable (${file.excludeReason.trim()})`;
  }
  if (file.excludedFromAi) {
    return "diff excerpt unavailable (excluded from AI context)";
  }
  return "diff excerpt unavailable for cited file";
}

function statusRank(status: EvidenceVerificationStatus): number {
  switch (status) {
    case "verified":
      return 3;
    case "partial":
      return 2;
    case "unverified":
      return 1;
    case "unavailable":
      return 0;
  }
}

export function verifyFindingEvidence(
  finding: Pick<StructuredFinding, "evidence" | "affectedFiles" | "title">,
  changedFiles: ChangedFileEvidence[],
): EvidenceVerification {
  try {
    const safeChanged = Array.isArray(changedFiles) ? changedFiles : [];
    const safeAffected = Array.isArray(finding?.affectedFiles)
      ? finding.affectedFiles.filter((p): p is string => typeof p === "string")
      : [];
    const evidenceText =
      typeof finding?.evidence === "string" ? finding.evidence : "";

    const changedByNorm = new Map<string, ChangedFileEvidence>();
    for (const file of safeChanged) {
      if (!file || typeof file.path !== "string") continue;
      const norm = normalizePath(file.path);
      if (norm && !changedByNorm.has(norm)) {
        changedByNorm.set(norm, file);
      }
    }

    const candidates: ChangedFileEvidence[] = [];
    const seenCandidates = new Set<string>();
    for (const rawPath of safeAffected) {
      const norm = normalizePath(rawPath);
      if (!norm || seenCandidates.has(norm)) continue;
      const match = changedByNorm.get(norm);
      if (match) {
        seenCandidates.add(norm);
        candidates.push(match);
      }
    }

    if (candidates.length === 0) {
      return {
        status: "unverified",
        file: null,
        lines: null,
        snippet: null,
        matchedTokens: [],
        missingTokens: [],
        reason: "cited file is not part of this change",
      };
    }

    const withPatch = candidates.filter(
      (c) => typeof c.patchExcerpt === "string" && c.patchExcerpt.trim().length > 0,
    );
    const withoutPatch = candidates.filter(
      (c) => typeof c.patchExcerpt !== "string" || c.patchExcerpt.trim().length === 0,
    );

    if (withPatch.length === 0) {
      const firstMissing = withoutPatch[0];
      return {
        status: "unavailable",
        file: firstMissing.path,
        lines: null,
        snippet: null,
        matchedTokens: [],
        missingTokens: [],
        reason: unavailableReason(firstMissing),
      };
    }

    const ignored = buildIgnoredPathSet(safeAffected, candidates);
    const tokens = extractEvidenceTokens(evidenceText, ignored);

    if (tokens.length === 0) {
      return {
        status: "unverified",
        file: withPatch[0].path,
        lines: null,
        snippet: null,
        matchedTokens: [],
        missingTokens: [],
        reason: "no verifiable code tokens could be extracted from evidence",
      };
    }

    let best: EvidenceVerification | null = null;

    for (const candidate of withPatch) {
      const patch = candidate.patchExcerpt as string;
      const matchedTokens: string[] = [];
      const missingTokens: string[] = [];

      for (const token of tokens) {
        if (patch.includes(token)) {
          matchedTokens.push(token);
        } else {
          missingTokens.push(token);
        }
      }

      let current: EvidenceVerification;
      if (matchedTokens.length === tokens.length) {
        const { snippet, lines } = extractSnippetAndLines(patch, matchedTokens[0]);
        current = {
          status: "verified",
          file: candidate.path,
          lines,
          snippet,
          matchedTokens,
          missingTokens,
          reason: `all ${matchedTokens.length} evidence ${matchedTokens.length === 1 ? "token" : "tokens"} matched in diff`,
        };
      } else if (matchedTokens.length > 0) {
        const { snippet, lines } = extractSnippetAndLines(patch, matchedTokens[0]);
        current = {
          status: "partial",
          file: candidate.path,
          lines,
          snippet,
          matchedTokens,
          missingTokens,
          reason: `${matchedTokens.length} of ${tokens.length} evidence tokens matched in diff`,
        };
      } else {
        current = {
          status: "unverified",
          file: candidate.path,
          lines: null,
          snippet: null,
          matchedTokens: [],
          missingTokens,
          reason: "none of the cited evidence tokens were found in diff excerpt",
        };
      }

      if (
        !best ||
        statusRank(current.status) > statusRank(best.status) ||
        (statusRank(current.status) === statusRank(best.status) &&
          current.matchedTokens.length > best.matchedTokens.length)
      ) {
        best = current;
      }

      if (best.status === "verified") {
        break;
      }
    }

    if (best && best.status === "unverified" && withoutPatch.length > 0) {
      const firstMissing = withoutPatch[0];
      return {
        status: "unavailable",
        file: firstMissing.path,
        lines: null,
        snippet: null,
        matchedTokens: [],
        missingTokens: [],
        reason: unavailableReason(firstMissing),
      };
    }

    return (
      best ?? {
        status: "unverified",
        file: withPatch[0].path,
        lines: null,
        snippet: null,
        matchedTokens: [],
        missingTokens: tokens,
        reason: "none of the cited evidence tokens were found in diff excerpt",
      }
    );
  } catch {
    return {
      status: "unverified",
      file: null,
      lines: null,
      snippet: null,
      matchedTokens: [],
      missingTokens: [],
      reason: "unable to verify evidence",
    };
  }
}
