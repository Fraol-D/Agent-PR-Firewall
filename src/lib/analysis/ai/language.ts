const UNICODE_LETTER_RE = new RegExp("\\p{L}", "gu");
const LATIN_LETTER_RE = new RegExp("\\p{Script=Latin}", "gu");

const MIN_LETTERS_FOR_DETECTION = 20;
const MIN_LATIN_RATIO = 0.85;

function stripNonProse(text: string): string {
  return text
    // Remove fenced code blocks before inline code spans
    .replace(/```[\s\S]*?```/g, " ")
    // Remove inline code spans
    .replace(/`[^`]*`/g, " ")
    // Remove URLs
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
    // Remove whitespace-delimited path tokens that may include non-ASCII segments (e.g. src/中文/路径.ts)
    .replace(
      /(^|\s)(?:(?:\.{1,2}\/|\/)?[^\s,.;:!?()[\]{}"'，。！？；：]+\/[^\s,.;:!?()[\]{}"'，。！？；：]*\.[A-Za-z0-9]{1,12}|(?:[A-Za-z0-9_@~.-]+\/)+[^\s,.;:!?()[\]{}"'，。！？；：]+)(?=$|[\s,.;:!?()[\]{}"'，。！？；：])/g,
      "$1 ",
    )
    // Remove ASCII path-like and dotted tokens (containing / or internal .) without stripping sentence-ending periods
    .replace(
      /(?:\.{1,2})?\/[A-Za-z0-9_.@~+-]*(?:\/[A-Za-z0-9_.@~+-]*)*|[A-Za-z0-9_.@~+-]+\/[A-Za-z0-9_.@~+-]*|(?:[A-Za-z0-9_@~+-]+\.|\.)[A-Za-z0-9_@~+-]+(?:\.[A-Za-z0-9_@~+-]+)*/g,
      " ",
    );
}

/**
 * Heuristic check for whether prose text is likely written in English.
 * Ignores fenced code blocks, inline code spans, URLs, and path-like tokens.
 */
export function isLikelyEnglish(text: string): boolean {
  const cleaned = stripNonProse(text);
  const letters = cleaned.match(UNICODE_LETTER_RE)?.length ?? 0;
  if (letters < MIN_LETTERS_FOR_DETECTION) {
    return true;
  }

  const latinLetters = cleaned.match(LATIN_LETTER_RE)?.length ?? 0;
  return latinLetters / letters >= MIN_LATIN_RATIO;
}

/**
 * Verifies that an AI analysis result's prose fields are written in English.
 */
export function aiResultIsEnglish(r: {
  summary: string;
  findings: { title: string; summary: string; explanation: string }[];
}): boolean {
  const segments: string[] = [r.summary];
  for (const finding of r.findings) {
    segments.push(finding.title, finding.summary, finding.explanation);
  }

  for (const segment of segments) {
    if (!isLikelyEnglish(segment)) {
      return false;
    }
  }

  return isLikelyEnglish(segments.join(" "));
}
