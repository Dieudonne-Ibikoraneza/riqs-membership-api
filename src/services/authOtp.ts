import { randomInt } from 'crypto';

export function developmentOtpEnabled(): boolean {
  return process.env.NODE_ENV === 'development';
}

export function generateAuthOtp(): string {
  return developmentOtpEnabled() ? '123456' : randomInt(100000, 1000000).toString();
}
