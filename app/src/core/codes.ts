import { randomInt } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const CODE_LENGTH = 7;
const CODE_PATTERN = new RegExp(`^[0-9A-Za-z]{${CODE_LENGTH}}$`);

// 62^7 is about 3.5 trillion codes. store.create() handles the odd collision.
// randomInt has no modulo bias, `byte % 62` does.
export function newCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** Keeps /favicon.ico and friends from costing a DynamoDB read. */
export const isCode = (value: string | undefined): value is string => !!value && CODE_PATTERN.test(value);
