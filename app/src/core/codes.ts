import { randomInt } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const CODE_LENGTH = 7;
const CODE_PATTERN = new RegExp(`^[0-9A-Za-z]{${CODE_LENGTH}}$`);

/**
 * A random 7-character base62 code: 62^7 is about 3.5 trillion, so collisions are rare and are
 * handled by a conditional write and a retry. randomInt is unbiased, unlike `byte % 62`.
 */
export function newCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** Cheap check before touching the database, so junk paths never cost a read. */
export const isCode = (value: string | undefined): value is string => !!value && CODE_PATTERN.test(value);
