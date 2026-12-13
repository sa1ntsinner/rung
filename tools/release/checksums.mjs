// SPDX-License-Identifier: MIT

export function parseChecksums(text) {
  return new Map(
    text.split(/\r?\n/)
      .map((line) => /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim()))
      .filter(Boolean)
      .map((match) => [match[2], match[1].toLowerCase()]),
  );
}
