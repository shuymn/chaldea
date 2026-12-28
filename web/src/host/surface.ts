import { isMobile } from "./posture";

export function surfaceKey(key: string, mobile = isMobile()): string {
  return mobile ? `mobile:${key}` : key;
}
