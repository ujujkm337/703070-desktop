import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, safeStorage } from 'electron';

export interface LocalSettings {
  preferredBase: string | null;
  lastProjectPath: string | null;
}

export interface StoredSecrets {
  token: string;
  gatewayKey: string | null;
  encrypted: boolean;
}

interface SecretsFile {
  enc: boolean;
  token?: string;
  gatewayKey?: string | null;
}

function settingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

function secretsPath(): string {
  return path.join(app.getPath('userData'), 'secrets.json');
}

function ensureDir(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function writeJson600(file: string, value: unknown): void {
  ensureDir(file);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows: ключ не применим
  }
}

export function loadLocalSettings(): LocalSettings {
  try {
    const raw = fs.readFileSync(settingsPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalSettings>;
    return {
      preferredBase: typeof parsed.preferredBase === 'string' ? parsed.preferredBase : null,
      lastProjectPath: typeof parsed.lastProjectPath === 'string' ? parsed.lastProjectPath : null,
    };
  } catch {
    return { preferredBase: null, lastProjectPath: null };
  }
}

export function saveLocalSettings(value: LocalSettings): void {
  writeJson600(settingsPath(), value);
}

/**
 * Токен и gateway-ключ: safeStorage (DPAPI/Keychain/libsecret — хранилище ОС),
 * если недоступно — файл с правами 0600 (на Windows ACL текущего пользователя
 * у профиля). Поле enc=false честно показывается UI.
 */
export function loadSecrets(): StoredSecrets | null {
  let rawText: string;
  try {
    rawText = fs.readFileSync(secretsPath(), 'utf8');
  } catch {
    return null;
  }
  let parsed: SecretsFile;
  try {
    parsed = JSON.parse(rawText) as SecretsFile;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.token !== 'string' || !parsed.token) return null;
  if (parsed.enc) {
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
      const token = safeStorage.decryptString(Buffer.from(parsed.token, 'base64'));
      const gatewayKey = parsed.gatewayKey
        ? safeStorage.decryptString(Buffer.from(parsed.gatewayKey, 'base64'))
        : null;
      return { token, gatewayKey, encrypted: true };
    } catch {
      return null;
    }
  }
  return {
    token: parsed.token,
    gatewayKey: typeof parsed.gatewayKey === 'string' ? parsed.gatewayKey : null,
    encrypted: false,
  };
}

export function saveSecrets(token: string, gatewayKey: string | null): StoredSecrets {
  const canEncrypt = safeStorage.isEncryptionAvailable();
  let file: SecretsFile;
  if (canEncrypt) {
    file = {
      enc: true,
      token: safeStorage.encryptString(token).toString('base64'),
      gatewayKey: gatewayKey ? safeStorage.encryptString(gatewayKey).toString('base64') : null,
    };
  } else {
    file = { enc: false, token, gatewayKey };
  }
  writeJson600(secretsPath(), file);
  return { token, gatewayKey, encrypted: canEncrypt };
}

export function clearSecrets(): void {
  try {
    fs.unlinkSync(secretsPath());
  } catch {
    // уже нет
  }
}

export function encryptionAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}
