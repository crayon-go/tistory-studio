// 티스토리(카카오) 로그인 자격증명 저장 — 비밀번호는 AES-256-GCM으로 암호화.
//
// 저장 위치: {TISTORY_DATA_DIR | ~/.tistory-studio}/
//   - tistory-credential.enc : 암호문 JSON (id는 평문, password만 암호화)
//   - tistory-credential.key : 32바이트 랜덤 키 (env로 안 주면 자동 생성)
//
// ⚠️ 비밀번호 평문은 절대 API로 반환하지 않는다. getCredentials()는 자동 로그인
//    엔진에서만 호출한다. UI/상태 조회는 getCredentialStatus()(id만)를 쓴다.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./db";

const ALGO = "aes-256-gcm";

function encPath(): string {
  return path.join(dataDir(), "tistory-credential.enc");
}
function keyPath(): string {
  return path.join(dataDir(), "tistory-credential.key");
}

interface StoredCredential {
  id: string; // 카카오 계정 아이디/이메일 (평문 — "저장됨: ..." 표시용)
  iv: string; // base64
  authTag: string; // base64
  ciphertext: string; // base64 (암호화된 비밀번호)
}

export interface TistoryCredential {
  id: string;
  password: string;
}

export interface CredentialStatus {
  saved: boolean;
  id: string | null;
}

// 32바이트 대칭키: env(TISTORY_CREDENTIAL_KEY) → 키파일 → 새로 생성 순.
function loadOrCreateKey(): Buffer {
  const fromEnv = process.env.TISTORY_CREDENTIAL_KEY;
  if (fromEnv) {
    const decoded = decodeKey(fromEnv);
    if (decoded.length !== 32) {
      throw new Error("TISTORY_CREDENTIAL_KEY는 32바이트(base64 또는 64자리 hex)여야 합니다.");
    }
    return decoded;
  }
  const file = keyPath();
  try {
    const existing = fs.readFileSync(file);
    const decoded = decodeKey(existing.toString("utf8").trim());
    if (decoded.length === 32) return decoded;
  } catch {
    // 파일 없음 → 아래에서 생성
  }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, key.toString("base64"), { mode: 0o600 });
  return key;
}

function decodeKey(value: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  return Buffer.from(value, "base64");
}

export function setCredentials(id: string, password: string): void {
  const trimmedId = id.trim();
  if (!trimmedId) throw new Error("아이디가 필요합니다.");
  if (!password) throw new Error("비밀번호가 필요합니다.");
  const key = loadOrCreateKey();
  const iv = crypto.randomBytes(12); // GCM 권장 12바이트
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const stored: StoredCredential = {
    id: trimmedId,
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  fs.mkdirSync(path.dirname(encPath()), { recursive: true });
  fs.writeFileSync(encPath(), JSON.stringify(stored), { mode: 0o600 });
}

// 복호화된 자격증명. 자동 로그인 엔진 전용. 실패 시 null(평문 유출 방지).
export function getCredentials(): TistoryCredential | null {
  let stored: StoredCredential;
  try {
    stored = JSON.parse(fs.readFileSync(encPath(), "utf8")) as StoredCredential;
  } catch {
    return null;
  }
  try {
    const key = loadOrCreateKey();
    const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(stored.iv, "base64"));
    decipher.setAuthTag(Buffer.from(stored.authTag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(stored.ciphertext, "base64")),
      decipher.final(),
    ]);
    return { id: stored.id, password: plain.toString("utf8") };
  } catch {
    return null;
  }
}

// id만 노출 (UI/상태 조회용). 비밀번호는 절대 반환 안 함.
export function getCredentialStatus(): CredentialStatus {
  try {
    const stored = JSON.parse(fs.readFileSync(encPath(), "utf8")) as StoredCredential;
    return { saved: Boolean(stored.id), id: stored.id ?? null };
  } catch {
    return { saved: false, id: null };
  }
}

export function clearCredentials(): void {
  try {
    fs.rmSync(encPath(), { force: true });
  } catch {
    // 이미 없음 — 무시
  }
}
