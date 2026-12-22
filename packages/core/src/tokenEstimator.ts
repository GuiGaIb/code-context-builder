function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57; // '0'..'9'
}

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90; // 'A'..'Z'
}

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122; // 'a'..'z'
}

function isAsciiAlphaNum(code: number): boolean {
  return isAsciiLower(code) || isAsciiUpper(code) || isAsciiDigit(code);
}

/**
 * Detects camelCase (`aB`) and letter<->digit (`a1`, `1a`) subword transitions
 * where BPE tokenizers split identifiers without punctuation.
 */
function isSubwordBoundary(prev: number, curr: number): boolean {
  if (isAsciiLower(prev) && isAsciiUpper(curr)) {
    return true;
  }
  if (isAsciiDigit(prev) !== isAsciiDigit(curr)) {
    return true;
  }
  return false;
}

/**
 * Fast, zero-dependency BPE-approximating token estimator (~0.5 ms per MB).
 * Models modern code/prose tokenizers (o200k_base / Claude) across source code,
 * unified diffs, XML tags, and prose without bundling multi-MB vocabulary tables.
 */
export function estimateTokens(text: string): number {
  const len = text.length;
  if (len === 0) {
    return 0;
  }

  let tokens = 0;
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    const code = text.charCodeAt(i);

    // LF newline
    if (code === 10) {
      tokens += 0.5;
      atLineStart = true;
      i += 1;
      continue;
    }
    // CR (ignore in CRLF so Windows & POSIX line endings produce identical estimates)
    if (code === 13) {
      i += 1;
      continue;
    }

    // Horizontal whitespace (spaces & tabs)
    if (code === 32 || code === 9) {
      let wsCols = 0;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 32) {
          wsCols += 1;
          i += 1;
        } else if (c === 9) {
          wsCols += 2;
          i += 1;
        } else {
          break;
        }
      }
      if (atLineStart) {
        // BPE merges 2-4 leading indent spaces into single indentation tokens
        tokens += Math.ceil(wsCols / 4) * 0.75;
      } else if (wsCols > 1) {
        // Single inter-word space merges as a prefix into the following token (' foo')
        tokens += Math.ceil((wsCols - 1) / 4);
      }
      continue;
    }

    atLineStart = false;

    // ASCII alphanumeric run (split on camelCase and digit boundaries)
    if (isAsciiAlphaNum(code)) {
      i += 1;
      let subLen = 1;
      while (i < len && isAsciiAlphaNum(text.charCodeAt(i))) {
        const prev = text.charCodeAt(i - 1);
        const curr = text.charCodeAt(i);
        if (isSubwordBoundary(prev, curr)) {
          tokens += subLen <= 4 ? 1 : Math.ceil(subLen / 4.2);
          subLen = 1;
        } else {
          subLen += 1;
        }
        i += 1;
      }
      tokens += subLen <= 4 ? 1 : Math.ceil(subLen / 4.2);
      continue;
    }

    // Non-ASCII codepoints (UTF-16 surrogate pairs & multi-byte UTF-8)
    if (code >= 0x80) {
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        tokens += 2;
        i += 2;
      } else {
        tokens += code >= 0x800 ? 1.5 : 1;
        i += 1;
      }
      continue;
    }

    // ASCII punctuation / operators (group runs up to 3 chars like ===, !==, =>, </, />)
    const startPunct = i;
    i += 1;
    while (i < len && i - startPunct < 3) {
      const c = text.charCodeAt(i);
      if (c <= 32 || c >= 0x80 || isAsciiAlphaNum(c)) {
        break;
      }
      i += 1;
    }
    const run = i - startPunct;
    tokens += run === 1 ? 0.75 : run === 2 ? 1.15 : 1.5;
  }

  return Math.max(1, Math.ceil(tokens));
}
